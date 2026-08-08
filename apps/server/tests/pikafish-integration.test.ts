import assert from "node:assert/strict";
import test from "node:test";

import { CompanionDatabase } from "../src/database.ts";
import { GameEventBus } from "../src/event-bus.ts";
import { CompanionService } from "../src/service.ts";
import {
  DEFAULT_PIKAFISH_CONFIG,
  type CompanionMoveContext,
  type CoreMoveResult,
  type CorePosition,
  type CoreSelection,
  type EngineGuidanceLine,
  type GameCorePort,
  type PikafishConfig,
  type PikafishGuidePort,
} from "../src/types.ts";
import { FakeProvider } from "./helpers.ts";

const CUSTOM_CONFIG: PikafishConfig = {
  enabled: true,
  threads: 3,
  hashMb: 192,
  moveTimeMs: 321,
  multiPv: 3,
  guidePlies: 2,
};

function parseFen(fen: string): { ply: number; turn: "red" | "black" } {
  const match = /^guided:(\d+):(red|black)$/u.exec(fen);
  if (!match) throw new Error("INVALID_GUIDED_FAKE_FEN");
  return {
    ply: Number.parseInt(match[1] ?? "", 10),
    turn: match[2] as "red" | "black",
  };
}

class CapturingCore implements GameCorePort {
  readonly contexts: CompanionMoveContext[] = [];
  readonly order: string[];

  constructor(order: string[] = []) {
    this.order = order;
  }

  create(initialFen = "guided:0:red"): CorePosition {
    return this.inspect(initialFen);
  }

  inspect(fen: string): CorePosition {
    const { ply, turn } = parseFen(fen);
    return {
      fen,
      turn,
      phase: "opening",
      status: { state: "active", check: false },
      legalMoves:
        ply === 0
          ? ["h2e2"]
          : ply === 1
            ? ["a0a1", "b0b1", "c0c1"]
            : ["a1a2", "b1b2", "c1c2", "h2e2"],
    };
  }

  applyMove(fen: string, iccs: string): CoreMoveResult {
    const before = this.inspect(fen);
    if (!before.legalMoves.includes(iccs)) {
      throw new Error("ILLEGAL_MOVE");
    }
    const parsed = parseFen(fen);
    const turn = parsed.turn === "red" ? "black" : "red";
    const afterFen = `guided:${parsed.ply + 1}:${turn}`;
    const after = this.inspect(afterFen);
    return {
      beforeFen: fen,
      afterFen,
      fen: afterFen,
      iccs,
      notation: iccs,
      turn,
      phase: after.phase,
      status: after.status,
      legalMoves: after.legalMoves,
      tags: [],
      givesCheck: false,
      captured: false,
    };
  }

  async selectCompanionMove(
    fen: string,
    context: CompanionMoveContext,
  ): Promise<CoreSelection> {
    this.order.push("select");
    this.contexts.push(structuredClone(context));
    const legal = this.inspect(fen).legalMoves;
    const guided = context.engineGuidance?.find((line) =>
      legal.includes(line.move),
    );
    return {
      iccs: guided?.move ?? legal[0] ?? "",
      reason: guided ? "verified-engine-guidance" : "bounded-fallback",
      tags: guided ? ["engine-guided"] : ["bounded-search"],
    };
  }
}

class StubGuide implements PikafishGuidePort {
  readonly calls: Array<{ fen: string; config: PikafishConfig }> = [];
  readonly status = { state: "ready", available: true };
  private readonly response:
    | EngineGuidanceLine[]
    | null
    | ((fen: string, config: PikafishConfig) => EngineGuidanceLine[] | null);
  private readonly order: string[] | undefined;

  constructor(
    response:
      | EngineGuidanceLine[]
      | null
      | ((fen: string, config: PikafishConfig) => EngineGuidanceLine[] | null),
    order?: string[],
  ) {
    this.response = response;
    this.order = order;
  }

  async analyze(
    fen: string,
    config: PikafishConfig,
  ): Promise<EngineGuidanceLine[] | null> {
    this.order?.push("guide");
    this.calls.push({ fen, config: structuredClone(config) });
    return typeof this.response === "function"
      ? this.response(fen, config)
      : this.response;
  }
}

function fixture(guide: PikafishGuidePort, order: string[] = []): {
  database: CompanionDatabase;
  core: CapturingCore;
  service: CompanionService;
} {
  const database = new CompanionDatabase(":memory:");
  const core = new CapturingCore(order);
  return {
    database,
    core,
    service: new CompanionService({
      database,
      core,
      provider: new FakeProvider(),
      events: new GameEventBus(),
      pikafishGuide: guide,
    }),
  };
}

async function playOneRound(
  service: CompanionService,
): Promise<Awaited<ReturnType<CompanionService["submitMove"]>>> {
  const created = await service.createGame();
  return service.submitMove({
    gameId: created.game.id,
    move: "h2e2",
    expectedBoardVersion: 0,
  });
}

test("verified MultiPV guidance reaches core before companion selection with current config", async () => {
  const coreOrder: string[] = [];
  const guide = new StubGuide(
    [
      { move: "A0A1", rank: 1, scoreCp: 38, pv: ["A0A1", "A1A2", "a2a3"] },
      { move: "b0b1", rank: 2, scoreCp: 24, pv: ["b0b1", "b1b2"] },
    ],
    coreOrder,
  );
  const { database, core, service } = fixture(guide, coreOrder);
  database.setPikafishConfig(CUSTOM_CONFIG);

  try {
    const result = await playOneRound(service);
    await service.waitForIdle();

    assert.deepEqual(coreOrder, ["guide", "select"]);
    assert.deepEqual(guide.calls, [
      { fen: "guided:1:black", config: CUSTOM_CONFIG },
    ]);
    assert.deepEqual(core.contexts[0]?.engineGuidance, [
      { move: "a0a1", rank: 1, scoreCp: 38, pv: ["a0a1", "a1a2"] },
      { move: "b0b1", rank: 2, scoreCp: 24, pv: ["b0b1", "b1b2"] },
    ]);
    assert.equal(result.companionMove?.iccs, "a0a1");
    assert.equal(core.inspect("guided:1:black").legalMoves.includes("a0a1"), true);
  } finally {
    database.close();
  }
});

test("illegal roots and mismatched PVs are dropped while illegal PV tails are truncated", async () => {
  const guide = new StubGuide([
    { move: "z9z8", rank: 1, scoreCp: 999, pv: ["z9z8"] },
    { move: "i9i8", rank: 2, scoreCp: 900, pv: ["i9i8"] },
    { move: "a0a1", rank: 3, scoreCp: 800, pv: ["b0b1", "b1b2"] },
    { move: "b0b1", rank: 4, scoreCp: 25, pv: ["b0b1", "i9i8"] },
    { move: "B0B1", rank: 5, scoreCp: 20, pv: ["B0B1", "B1B2"] },
    { move: "c0c1", rank: 6, mate: 7, pv: ["c0c1", "c1c2"] },
  ]);
  const { database, core, service } = fixture(guide);

  try {
    const result = await playOneRound(service);
    await service.waitForIdle();

    assert.deepEqual(core.contexts[0]?.engineGuidance, [
      { move: "b0b1", rank: 4, scoreCp: 25, pv: ["b0b1"] },
      { move: "c0c1", rank: 6, mate: 7, pv: ["c0c1", "c1c2"] },
    ]);
    assert.equal(result.companionMove?.iccs, "b0b1");
    assert.equal(core.inspect("guided:1:black").legalMoves.includes("b0b1"), true);
  } finally {
    database.close();
  }
});

test("null or throwing guide degrades to an ordinary legal companion move", async (t) => {
  for (const scenario of ["null", "throw"] as const) {
    await t.test(scenario, async () => {
      const guide =
        scenario === "null"
          ? new StubGuide(null)
          : new StubGuide(() => {
              throw new Error("PIKAFISH_UNAVAILABLE");
            });
      const { database, core, service } = fixture(guide);
      try {
        const result = await playOneRound(service);
        await service.waitForIdle();

        assert.equal(guide.calls.length, 1);
        assert.equal(core.contexts[0]?.engineGuidance, undefined);
        assert.equal(result.companionMove?.iccs, "a0a1");
        assert.equal(
          core.inspect("guided:1:black").legalMoves.includes(
            result.companionMove?.iccs ?? "",
          ),
          true,
        );
      } finally {
        database.close();
      }
    });
  }
});

test("disabled runtime config bypasses guide and keeps normal legal play", async () => {
  const guide = new StubGuide(() => {
    throw new Error("disabled guide must not be called");
  });
  const { database, core, service } = fixture(guide);
  database.setPikafishConfig({
    ...DEFAULT_PIKAFISH_CONFIG,
    enabled: false,
  });

  try {
    const result = await playOneRound(service);
    await service.waitForIdle();

    assert.equal(guide.calls.length, 0);
    assert.equal(core.contexts[0]?.engineGuidance, undefined);
    assert.equal(result.companionMove?.iccs, "a0a1");
  } finally {
    database.close();
  }
});

test("each turn reads the latest persisted power configuration", async () => {
  const guide = new StubGuide(null);
  const { database, service } = fixture(guide);
  const firstConfig = { ...CUSTOM_CONFIG, threads: 2, moveTimeMs: 200 };
  const secondConfig = { ...CUSTOM_CONFIG, threads: 5, moveTimeMs: 900 };

  try {
    database.setPikafishConfig(firstConfig);
    await playOneRound(service);
    database.setPikafishConfig(secondConfig);
    await playOneRound(service);
    await service.waitForIdle();

    assert.deepEqual(
      guide.calls.map((call) => call.config),
      [firstConfig, secondConfig],
    );
  } finally {
    database.close();
  }
});
