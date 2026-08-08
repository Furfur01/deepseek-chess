import type { PikafishConfig } from "./types.ts";

const CONFIG_FIELDS = [
  "enabled",
  "threads",
  "hashMb",
  "moveTimeMs",
  "multiPv",
  "guidePlies",
] as const satisfies readonly (keyof PikafishConfig)[];

function requireInteger(
  value: unknown,
  field: keyof PikafishConfig,
  min: number,
  max: number,
): number {
  if (!Number.isInteger(value) || (value as number) < min || (value as number) > max) {
    throw new Error(`INVALID_PIKAFISH_${field.replace(/([A-Z])/gu, "_$1").toUpperCase()}`);
  }
  return value as number;
}

export function validatePikafishConfig(value: unknown): PikafishConfig {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("INVALID_PIKAFISH_CONFIG");
  }
  const body = value as Record<string, unknown>;
  const unexpected = Object.keys(body).filter(
    (field) => !CONFIG_FIELDS.includes(field as keyof PikafishConfig),
  );
  if (unexpected.length > 0) {
    throw new Error("INVALID_PIKAFISH_CONFIG_FIELD");
  }
  if (Object.keys(body).length !== CONFIG_FIELDS.length) {
    throw new Error("INCOMPLETE_PIKAFISH_CONFIG");
  }
  if (typeof body.enabled !== "boolean") {
    throw new Error("INVALID_PIKAFISH_ENABLED");
  }
  return {
    enabled: body.enabled,
    threads: requireInteger(body.threads, "threads", 1, 16),
    hashMb: requireInteger(body.hashMb, "hashMb", 16, 2048),
    moveTimeMs: requireInteger(body.moveTimeMs, "moveTimeMs", 50, 5000),
    multiPv: requireInteger(body.multiPv, "multiPv", 2, 8),
    guidePlies: requireInteger(body.guidePlies, "guidePlies", 1, 16),
  };
}
