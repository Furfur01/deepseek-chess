import { existsSync, mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { loadEnvFile } from "node:process";

import { createApp } from "./app.ts";
import { LocalEnvCredentialStore } from "./credentials.ts";
import { CompanionDatabase } from "./database.ts";
import {
  closeFairyStockfishEvaluator,
  getFairyStockfishEvaluator,
} from "./evaluator.ts";
import { loadGameCoreAdapter } from "./game-core-adapter.ts";
import { PikafishGuide } from "./pikafish.ts";
import { DEFAULT_PROVIDER_CONFIG } from "./types.ts";

const rootEnvPath = fileURLToPath(new URL("../../../.env.local", import.meta.url));
// Capture caller-supplied environment credentials before `.env.local` is
// loaded so their source and endpoint binding remain distinguishable.
const externalApiKey = process.env.OPENAI_API_KEY;
const externalApiKeyBaseUrl = process.env.DS_COMPANION_API_KEY_BASE_URL;
try {
  loadEnvFile(rootEnvPath);
} catch (error) {
  const code = (error as NodeJS.ErrnoException).code;
  if (code !== "ENOENT") throw error;
}

const defaultDatabasePath = fileURLToPath(
  new URL("../data/ds-companion.sqlite", import.meta.url),
);
const databasePath = process.env.DS_COMPANION_DB_PATH
  ? resolve(dirname(rootEnvPath), process.env.DS_COMPANION_DB_PATH)
  : defaultDatabasePath;
mkdirSync(dirname(databasePath), { recursive: true });
const webRoot = fileURLToPath(new URL("../../web/dist", import.meta.url));
const bundledPikafishRoot = fileURLToPath(
  new URL("../../../engines/pikafish/", import.meta.url),
);
const bundledPikafishExecutable = resolve(
  bundledPikafishRoot,
  "Windows/pikafish-avx2.exe",
);
const configuredPikafishPath = process.env.PIKAFISH_PATH?.trim();
const pikafishExecutable = configuredPikafishPath
  ? resolve(dirname(rootEnvPath), configuredPikafishPath)
  : bundledPikafishExecutable;
const pikafishWorkingDirectory = process.env.PIKAFISH_CWD?.trim()
  ? resolve(dirname(rootEnvPath), process.env.PIKAFISH_CWD)
  : configuredPikafishPath
    ? dirname(pikafishExecutable)
    : bundledPikafishRoot;

const database = new CompanionDatabase(databasePath);
const startupBaseUrl = database.getProviderConfig().baseUrl;
const credentialStore = await LocalEnvCredentialStore.open(rootEnvPath, {
  externalApiKey,
  // An inherited key without an explicit binding must never follow a later
  // SQLite provider change across restarts.
  externalBaseUrl:
    externalApiKeyBaseUrl ?? DEFAULT_PROVIDER_CONFIG.baseUrl,
  fallbackBaseUrl: startupBaseUrl,
});
const core = await loadGameCoreAdapter();
const pikafishGuide = new PikafishGuide({
  executablePath: pikafishExecutable,
  cwd: pikafishWorkingDirectory,
  searchTimeoutPaddingMs: 500,
});
const { app, service } = await createApp({
  database,
  core,
  credentialStore,
  logger: true,
  considerateMode: process.env.DS_CONSIDERATE_MODE !== "false",
  evaluator: getFairyStockfishEvaluator(),
  pikafishGuide,
  ...(existsSync(webRoot) ? { staticRoot: webRoot } : {}),
});

const port = Number.parseInt(process.env.PORT ?? "8787", 10);
const host = process.env.HOST ?? "127.0.0.1";

async function shutdown(signal: string): Promise<void> {
  app.log.info({ signal }, "shutting down");
  // Stop accepting requests and let in-flight game locks finish before waiting
  // for the dialogue jobs those requests may have scheduled.
  await app.close();
  await service.closeReplayAnalyses();
  await service.waitForIdle();
  await closeFairyStockfishEvaluator();
  await pikafishGuide.close();
  database.close();
  process.exit(0);
}

process.once("SIGINT", () => void shutdown("SIGINT"));
process.once("SIGTERM", () => void shutdown("SIGTERM"));

await app.listen({ port, host });
