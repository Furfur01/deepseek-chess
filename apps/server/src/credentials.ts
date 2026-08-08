import { randomUUID } from "node:crypto";
import {
  chmod,
  mkdir,
  readFile,
  rename,
  unlink,
  writeFile,
} from "node:fs/promises";
import { dirname } from "node:path";
import { parseEnv } from "node:util";

import { normalizeProviderBaseUrl } from "./provider.ts";
import type {
  ProviderCredentialStatus,
  ProviderCredentialStorePort,
} from "./types.ts";

interface BoundCredential {
  apiKey: string;
  baseUrl: string;
}

export interface CredentialStoreOptions {
  externalApiKey?: string;
  externalBaseUrl?: string;
  fallbackBaseUrl: string;
}

const MANAGED_ENV_LINE =
  /^\s*(?:export\s+)?(?:OPENAI_API_KEY|DS_COMPANION_API_KEY_BASE_URL)\s*=/u;

function closesQuotedValue(value: string, quote: "\"" | "'"): boolean {
  for (let index = 1; index < value.length; index += 1) {
    if (value[index] !== quote) continue;
    let backslashes = 0;
    for (let cursor = index - 1; cursor >= 0 && value[cursor] === "\\"; cursor -= 1) {
      backslashes += 1;
    }
    if (backslashes % 2 === 0) return true;
  }
  return false;
}

function withoutManagedEnvLines(lines: readonly string[]): string[] {
  const retained: string[] = [];
  let managedQuote: "\"" | "'" | undefined;
  for (const line of lines) {
    if (managedQuote) {
      if (closesQuotedValue(` ${line}`, managedQuote)) managedQuote = undefined;
      continue;
    }
    if (!MANAGED_ENV_LINE.test(line)) {
      retained.push(line);
      continue;
    }
    const rawValue = line.slice(line.indexOf("=") + 1).trimStart();
    const first = rawValue[0];
    if (
      (first === "\"" || first === "'") &&
      !closesQuotedValue(rawValue, first)
    ) {
      managedQuote = first;
    }
  }
  return retained;
}

export function validateProviderApiKey(value: unknown): string {
  if (typeof value !== "string") {
    throw new Error("INVALID_PROVIDER_API_KEY");
  }
  const apiKey = value.trim();
  if (!apiKey || apiKey.length > 8_192 || /[\r\n\0]/u.test(apiKey)) {
    throw new Error("INVALID_PROVIDER_API_KEY");
  }
  return apiKey;
}

function optionalCredential(
  apiKey: string | undefined,
  baseUrl: string | undefined,
): BoundCredential | undefined {
  if (!apiKey || !baseUrl) return undefined;
  try {
    return {
      apiKey: validateProviderApiKey(apiKey),
      baseUrl: normalizeProviderBaseUrl(baseUrl),
    };
  } catch {
    return undefined;
  }
}

function statusFor(
  requestedBaseUrl: string,
  local: BoundCredential | undefined,
  environment: BoundCredential | undefined,
): ProviderCredentialStatus {
  let normalized: string;
  try {
    normalized = normalizeProviderBaseUrl(requestedBaseUrl);
  } catch {
    normalized = "";
  }
  if (local?.baseUrl === normalized) {
    return {
      configured: true,
      usableForCurrentBaseUrl: true,
      source: "local-file",
    };
  }
  if (environment?.baseUrl === normalized) {
    return {
      configured: true,
      usableForCurrentBaseUrl: true,
      source: "environment",
    };
  }
  if (local) {
    return {
      configured: true,
      usableForCurrentBaseUrl: false,
      source: "local-file",
    };
  }
  if (environment) {
    return {
      configured: true,
      usableForCurrentBaseUrl: false,
      source: "environment",
    };
  }
  return {
    configured: false,
    usableForCurrentBaseUrl: false,
    source: "none",
  };
}

abstract class BoundCredentialStore implements ProviderCredentialStorePort {
  protected local: BoundCredential | undefined;
  protected readonly environment: BoundCredential | undefined;

  constructor(options: CredentialStoreOptions, local?: BoundCredential) {
    const externalBaseUrl = options.externalBaseUrl ?? options.fallbackBaseUrl;
    this.environment = optionalCredential(
      options.externalApiKey,
      externalBaseUrl,
    );
    this.local = local;
  }

  getApiKey(baseUrl: string): string | undefined {
    let normalized: string;
    try {
      normalized = normalizeProviderBaseUrl(baseUrl);
    } catch {
      return undefined;
    }
    if (this.local?.baseUrl === normalized) return this.local.apiKey;
    if (this.environment?.baseUrl === normalized) return this.environment.apiKey;
    return undefined;
  }

  status(baseUrl: string): ProviderCredentialStatus {
    return statusFor(baseUrl, this.local, this.environment);
  }

  abstract set(baseUrl: string, apiKey: string): Promise<void>;
  abstract clear(): Promise<void>;
}

/** In-memory implementation used by injected/test applications. */
export class MemoryProviderCredentialStore extends BoundCredentialStore {
  constructor(options: CredentialStoreOptions) {
    super(options);
  }

  async set(baseUrl: string, apiKey: string): Promise<void> {
    this.local = {
      baseUrl: normalizeProviderBaseUrl(baseUrl),
      apiKey: validateProviderApiKey(apiKey),
    };
  }

  async clear(): Promise<void> {
    this.local = undefined;
  }
}

/**
 * Root `.env.local` credential store. Only the two managed variables are
 * replaced; comments and every unrelated line are retained.
 */
export class LocalEnvCredentialStore extends BoundCredentialStore {
  readonly #filePath: string;
  #writeTail: Promise<void> = Promise.resolve();

  private constructor(
    filePath: string,
    options: CredentialStoreOptions,
    local?: BoundCredential,
  ) {
    super(options, local);
    this.#filePath = filePath;
  }

  static async open(
    filePath: string,
    options: CredentialStoreOptions,
  ): Promise<LocalEnvCredentialStore> {
    let content = "";
    try {
      content = await readFile(filePath, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }

    let local: BoundCredential | undefined;
    let hadExplicitBinding = false;
    if (content) {
      let values: Record<string, string | undefined>;
      try {
        values = parseEnv(content.replace(/^\uFEFF/u, ""));
      } catch {
        // Never include parser diagnostics because they may embed a secret
        // line from the credential file.
        throw new Error("LOCAL_CREDENTIAL_FILE_INVALID");
      }
      const baseUrl =
        values.DS_COMPANION_API_KEY_BASE_URL ?? options.fallbackBaseUrl;
      hadExplicitBinding = Boolean(values.DS_COMPANION_API_KEY_BASE_URL);
      local = optionalCredential(values.OPENAI_API_KEY, baseUrl);
    }
    const store = new LocalEnvCredentialStore(filePath, options, local);
    // Migrate the original one-line setup immediately. Without this durable
    // binding, changing the public provider config and then restarting could
    // accidentally reinterpret an old key as belonging to the new endpoint.
    if (local && !hadExplicitBinding) await store.#rewrite(local);
    return store;
  }

  set(baseUrl: string, apiKey: string): Promise<void> {
    const credential = {
      baseUrl: normalizeProviderBaseUrl(baseUrl),
      apiKey: validateProviderApiKey(apiKey),
    };
    return this.#serialize(async () => {
      await this.#rewrite(credential);
      this.local = credential;
    });
  }

  clear(): Promise<void> {
    return this.#serialize(async () => {
      await this.#rewrite(undefined);
      this.local = undefined;
    });
  }

  #serialize(operation: () => Promise<void>): Promise<void> {
    const result = this.#writeTail.then(operation, operation);
    this.#writeTail = result.catch(() => {});
    return result;
  }

  async #rewrite(credential: BoundCredential | undefined): Promise<void> {
    let existing = "";
    try {
      existing = await readFile(this.#filePath, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }

    const eol = existing.includes("\r\n") ? "\r\n" : "\n";
    const hadBom = existing.startsWith("\uFEFF");
    const retained = withoutManagedEnvLines(
      existing.replace(/^\uFEFF/u, "").split(/\r?\n/u),
    );
    while (retained.at(-1) === "") retained.pop();
    if (credential) {
      if (retained.length > 0) retained.push("");
      retained.push(`OPENAI_API_KEY=${JSON.stringify(credential.apiKey)}`);
      retained.push(
        `DS_COMPANION_API_KEY_BASE_URL=${JSON.stringify(credential.baseUrl)}`,
      );
    }
    const next = `${hadBom ? "\uFEFF" : ""}${retained.join(eol)}${
      retained.length > 0 ? eol : ""
    }`;

    await mkdir(dirname(this.#filePath), { recursive: true });
    const temporary = `${this.#filePath}.${process.pid}.${randomUUID()}.tmp`;
    try {
      await writeFile(temporary, next, { encoding: "utf8", mode: 0o600 });
      await rename(temporary, this.#filePath);
      // chmod is meaningful on POSIX and harmless best effort on Windows.
      await chmod(this.#filePath, 0o600).catch(() => {});
    } finally {
      await unlink(temporary).catch(() => {});
    }
  }
}
