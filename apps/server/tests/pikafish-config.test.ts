import assert from "node:assert/strict";
import test from "node:test";

import { createApp } from "../src/app.ts";
import { CompanionDatabase } from "../src/database.ts";
import { validatePikafishConfig } from "../src/pikafish-config.ts";
import {
  DEFAULT_PIKAFISH_CONFIG,
  type EventEnvelope,
  type PikafishConfig,
} from "../src/types.ts";
import { FakeCore, FakeProvider } from "./helpers.ts";

const CUSTOM_CONFIG: PikafishConfig = {
  enabled: false,
  threads: 4,
  hashMb: 256,
  moveTimeMs: 900,
  multiPv: 6,
  guidePlies: 10,
};

test("Pikafish config validates the complete bounded allowlist", () => {
  assert.deepEqual(validatePikafishConfig(CUSTOM_CONFIG), CUSTOM_CONFIG);

  for (const invalid of [
    { ...CUSTOM_CONFIG, threads: 0 },
    { ...CUSTOM_CONFIG, threads: 1.5 },
    { ...CUSTOM_CONFIG, hashMb: 4096 },
    { ...CUSTOM_CONFIG, moveTimeMs: 49 },
    { ...CUSTOM_CONFIG, multiPv: 1 },
    { ...CUSTOM_CONFIG, multiPv: 9 },
    { ...CUSTOM_CONFIG, guidePlies: 17 },
    { ...CUSTOM_CONFIG, enabled: "yes" },
  ]) {
    assert.throws(() => validatePikafishConfig(invalid), /INVALID_PIKAFISH/u);
  }
  assert.throws(
    () => validatePikafishConfig({ ...CUSTOM_CONFIG, binaryPath: "C:/unsafe.exe" }),
    /INVALID_PIKAFISH_CONFIG_FIELD/u,
  );
  const { guidePlies: _omitted, ...incomplete } = CUSTOM_CONFIG;
  assert.throws(
    () => validatePikafishConfig(incomplete),
    /INCOMPLETE_PIKAFISH_CONFIG/u,
  );
});

test("SQLite persists Pikafish config and clear restores defaults", () => {
  const database = new CompanionDatabase(":memory:");
  try {
    assert.deepEqual(database.getPikafishConfig(), DEFAULT_PIKAFISH_CONFIG);
    assert.deepEqual(database.setPikafishConfig(CUSTOM_CONFIG), CUSTOM_CONFIG);
    assert.deepEqual(database.getPikafishConfig(), CUSTOM_CONFIG);
    database.clearAllData();
    assert.deepEqual(database.getPikafishConfig(), DEFAULT_PIKAFISH_CONFIG);
  } finally {
    database.close();
  }
});

test("Pikafish settings API persists config, rejects paths, and publishes changes", async () => {
  const database = new CompanionDatabase(":memory:");
  const { app, events } = await createApp({
    database,
    core: new FakeCore(),
    provider: new FakeProvider(),
  });
  const observed: EventEnvelope[] = [];
  const unsubscribe = events.subscribe((event) => observed.push(event));
  try {
    const initial = await app.inject({
      method: "GET",
      url: "/api/settings/pikafish",
    });
    assert.equal(initial.statusCode, 200);
    assert.deepEqual(initial.json(), DEFAULT_PIKAFISH_CONFIG);

    const updated = await app.inject({
      method: "PUT",
      url: "/api/settings/pikafish",
      payload: CUSTOM_CONFIG,
    });
    assert.equal(updated.statusCode, 200);
    assert.deepEqual(updated.json(), CUSTOM_CONFIG);
    assert.deepEqual(database.getPikafishConfig(), CUSTOM_CONFIG);
    assert.deepEqual(observed.at(-1)?.payload, { pikafish: CUSTOM_CONFIG });

    const rejectedPath = await app.inject({
      method: "PUT",
      url: "/api/settings/pikafish",
      payload: { ...CUSTOM_CONFIG, executablePath: "C:/Pikafish/pikafish.exe" },
    });
    assert.equal(rejectedPath.statusCode, 400);
    assert.equal(
      rejectedPath.json().error.code,
      "INVALID_PIKAFISH_CONFIG_FIELD",
    );
    assert.deepEqual(database.getPikafishConfig(), CUSTOM_CONFIG);

    const cleared = await app.inject({
      method: "DELETE",
      url: "/api/data",
      payload: { confirm: "CLEAR_ALL_LOCAL_DATA" },
    });
    assert.equal(cleared.statusCode, 204);
    assert.deepEqual(database.getPikafishConfig(), DEFAULT_PIKAFISH_CONFIG);
    assert.deepEqual(
      (observed.at(-1)?.payload as { pikafish?: PikafishConfig }).pikafish,
      DEFAULT_PIKAFISH_CONFIG,
    );
  } finally {
    unsubscribe();
    await app.close();
    database.close();
  }
});
