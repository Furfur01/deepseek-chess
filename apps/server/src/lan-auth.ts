import { createHash, timingSafeEqual } from "node:crypto";

const SESSION_COOKIE = "ds_lan_session";
const SESSION_MAX_AGE_SECONDS = 7 * 24 * 60 * 60;
const FAILURE_WINDOW_MS = 60_000;
const MAX_FAILURES_PER_WINDOW = 5;

interface FailureWindow {
  failures: number;
  resetAt: number;
}

export type PairingResult = "paired" | "failed" | "rate-limited";

function digest(value: string): Buffer {
  return createHash("sha256").update(value, "utf8").digest();
}

function cookieValue(cookieHeader: string | undefined, name: string): string | null {
  if (!cookieHeader) return null;
  for (const segment of cookieHeader.split(";")) {
    const separator = segment.indexOf("=");
    if (separator < 0) continue;
    if (segment.slice(0, separator).trim() === name) {
      return segment.slice(separator + 1).trim();
    }
  }
  return null;
}

export class LanAccessController {
  readonly #tokenDigest: Buffer;
  readonly #sessionValue: string;
  readonly #failures = new Map<string, FailureWindow>();

  constructor(token: string) {
    this.#tokenDigest = digest(token);
    this.#sessionValue = createHash("sha256")
      .update("ds-companion-lan-session\0", "utf8")
      .update(token, "utf8")
      .digest("base64url");
  }

  isPaired(cookieHeader: string | undefined): boolean {
    const supplied = cookieValue(cookieHeader, SESSION_COOKIE);
    if (!supplied) return false;
    const expected = Buffer.from(this.#sessionValue, "utf8");
    const actual = Buffer.from(supplied, "utf8");
    return actual.length === expected.length && timingSafeEqual(actual, expected);
  }

  pair(token: unknown, clientAddress: string, now = Date.now()): PairingResult {
    const window = this.#failures.get(clientAddress);
    if (window && window.resetAt > now && window.failures >= MAX_FAILURES_PER_WINDOW) {
      return "rate-limited";
    }
    if (window && window.resetAt <= now) this.#failures.delete(clientAddress);

    const suppliedDigest = digest(typeof token === "string" ? token : "");
    if (timingSafeEqual(suppliedDigest, this.#tokenDigest)) {
      this.#failures.delete(clientAddress);
      return "paired";
    }

    const active = this.#failures.get(clientAddress);
    this.#failures.set(clientAddress, {
      failures: (active?.failures ?? 0) + 1,
      resetAt: active?.resetAt ?? now + FAILURE_WINDOW_MS,
    });
    return "failed";
  }

  sessionCookie(secure: boolean): string {
    return [
      `${SESSION_COOKIE}=${this.#sessionValue}`,
      "Path=/",
      "HttpOnly",
      "SameSite=Strict",
      `Max-Age=${SESSION_MAX_AGE_SECONDS}`,
      ...(secure ? ["Secure"] : []),
    ].join("; ");
  }

  clearCookie(secure: boolean): string {
    return [
      `${SESSION_COOKIE}=`,
      "Path=/",
      "HttpOnly",
      "SameSite=Strict",
      "Max-Age=0",
      ...(secure ? ["Secure"] : []),
    ].join("; ");
  }
}
