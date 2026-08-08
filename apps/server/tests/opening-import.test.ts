import assert from "node:assert/strict";
import test from "node:test";

import { CompanionDatabase } from "../src/database.ts";
import { GameEventBus } from "../src/event-bus.ts";
import { loadGameCoreAdapter } from "../src/game-core-adapter.ts";
import { CompanionService } from "../src/service.ts";
import { FakeProvider } from "./helpers.ts";

async function fixture(): Promise<{
  database: CompanionDatabase;
  service: CompanionService;
}> {
  const database = new CompanionDatabase(":memory:");
  const core = await loadGameCoreAdapter();
  return {
    database,
    service: new CompanionService({
      database,
      core,
      provider: new FakeProvider(),
      events: new GameEventBus(),
    }),
  };
}

test("valid ICCS records are replayed before their opening frequencies are saved", async () => {
  const { database, service } = await fixture();
  try {
    const result = service.importOpenings({
      format: "iccs",
      sourceName: "测试棋谱",
      content: "h2e2 h7e7 b0c2 b9c7",
    });
    assert.deepEqual(
      { total: result.total, valid: result.valid, invalid: result.invalid },
      { total: 1, valid: 1, invalid: 0 },
    );

    const initial = (await loadGameCoreAdapter()).create();
    assert.ok(
      database
        .openingCandidates(initial.fen)
        .some((candidate) => candidate.move === "h2e2" && candidate.weight === 1),
    );
    assert.equal(service.listOpeningImports()[0]?.status, "valid");
  } finally {
    database.close();
  }
});

test("invalid opening records are quarantined without updating frequencies", async () => {
  const { database, service } = await fixture();
  try {
    const result = service.importOpenings({
      format: "iccs",
      sourceName: "损坏棋谱",
      content: "h2e2 z9z9",
    });
    assert.deepEqual(
      { total: result.total, valid: result.valid, invalid: result.invalid },
      { total: 1, valid: 0, invalid: 1 },
    );
    assert.match(result.records[0]?.error ?? "", /不支持的着法记号/u);

    const initial = (await loadGameCoreAdapter()).create();
    assert.deepEqual(database.openingCandidates(initial.fen), []);
    assert.equal(service.listOpeningImports()[0]?.status, "invalid");
  } finally {
    database.close();
  }
});

test("multi-record ICCS and PGN imports isolate failures per game", async () => {
  const { database, service } = await fixture();
  try {
    const mixed = service.importOpenings({
      format: "iccs",
      content: "h2e2 h7e7\nh2e2 z9z9",
    });
    assert.deepEqual(
      { total: mixed.total, valid: mixed.valid, invalid: mixed.invalid },
      { total: 2, valid: 1, invalid: 1 },
    );

    const pgn = service.importOpenings({
      format: "pgn",
      sourceName: "PGN 测试",
      content: '[Event "第一局"]\n\n1. h2e2 h7e7 2. b0c2 b9c7 *',
    });
    assert.equal(pgn.valid, 1);
    assert.equal(pgn.records[0]?.sourceName, "第一局");

    const initial = (await loadGameCoreAdapter()).create();
    assert.equal(
      database.openingCandidates(initial.fen).find((item) => item.move === "h2e2")
        ?.weight,
      2,
    );
  } finally {
    database.close();
  }
});
