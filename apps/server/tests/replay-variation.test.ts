import assert from "node:assert/strict";
import { availableParallelism } from "node:os";
import test from "node:test";
import { setTimeout as sleep } from "node:timers/promises";

import { createApp } from "../src/app.ts";
import { CompanionDatabase } from "../src/database.ts";
import { GameEventBus } from "../src/event-bus.ts";
import { resolveReplayPower } from "../src/replay-power.ts";
import { CompanionService, ServiceError } from "../src/service.ts";
import type {
  CompanionMoveContext,
  CoreMoveResult,
  CorePosition,
  CoreSelection,
  GameCorePort,
  PikafishConfig,
  PikafishExactLine,
  PikafishGuidePort,
  PikafishReplayAnalysisRequest,
  PikafishReplayAnalysisSnapshot,
  ReplayAnalysisReport,
} from "../src/types.ts";
import { DEFAULT_PIKAFISH_CONFIG } from "../src/types.ts";
import { FakeProvider } from "./helpers.ts";

function parseFen(fen: string): { ply: number; turn: "red" | "black" } {
  const match = /^variation:(\d+):(red|black)$/u.exec(fen);
  if (!match) throw new Error("INVALID_VARIATION_FEN");
  return {
    ply: Number.parseInt(match[1]!, 10),
    turn: match[2] as "red" | "black",
  };
}

class VariationCore implements GameCorePort {
  private readonly terminalAt: number;

  constructor(terminalAt = Number.POSITIVE_INFINITY) {
    this.terminalAt = terminalAt;
  }

  create(initialFen = "variation:0:red"): CorePosition {
    return this.inspect(initialFen);
  }

  inspect(fen: string): CorePosition {
    const state = parseFen(fen);
    const terminal = state.ply >= this.terminalAt;
    return {
      fen,
      turn: state.turn,
      phase: state.ply < 12 ? "opening" : "middle",
      status: terminal
        ? { state: "checkmate", check: true, winner: "red" }
        : { state: "active", check: false },
      legalMoves: terminal
        ? []
        : state.turn === "red"
          ? ["h2e2", "b0c2", "c0c1"]
          : ["a0a1", "b0b1", "c9c8"],
    };
  }

  applyMove(fen: string, iccs: string): CoreMoveResult {
    const before = this.inspect(fen);
    if (!before.legalMoves.includes(iccs)) throw new Error("ILLEGAL_MOVE");
    const state = parseFen(fen);
    const turn = state.turn === "red" ? "black" : "red";
    const afterFen = `variation:${state.ply + 1}:${turn}`;
    const after = this.inspect(afterFen);
    return {
      ...after,
      beforeFen: fen,
      afterFen,
      iccs,
      notation: `N(${iccs})`,
      tags: iccs === "h2e2" ? ["central"] : [],
      givesCheck: after.status.check === true,
      captured: false,
    };
  }

  async selectCompanionMove(
    _fen: string,
    _context: CompanionMoveContext,
  ): Promise<CoreSelection> {
    return { iccs: "a0a1", reason: "test", tags: [] };
  }
}

function exactLine(input: {
  move: string;
  rank: number;
  scoreCp: number;
  wdl: [number, number, number];
  pv?: string[];
  depth?: number;
}): PikafishExactLine {
  return {
    move: input.move,
    rank: input.rank,
    depth: input.depth ?? 10,
    seldepth: 14,
    nodes: 25_000,
    timeMs: 60,
    scoreCp: input.scoreCp,
    wdl: { win: input.wdl[0], draw: input.wdl[1], loss: input.wdl[2] },
    pv: input.pv ?? [input.move],
  };
}

class ExactVariationGuide implements PikafishGuidePort {
  readonly calls: Array<{
    input: PikafishReplayAnalysisRequest;
    config: PikafishConfig;
  }> = [];

  async analyze(): Promise<null> {
    return null;
  }

  async analyzeReplayFrame(
    input: PikafishReplayAnalysisRequest,
    config: PikafishConfig,
  ): Promise<PikafishReplayAnalysisSnapshot> {
    this.calls.push({ input: structuredClone(input), config: { ...config } });
    const black = input.moves.length % 2 === 1;
    const lines = black
      ? [
          exactLine({
            move: "b0b1",
            rank: 1,
            scoreCp: 40,
            wdl: [500, 400, 100],
            pv: ["b0b1", "h2e2"],
          }),
          exactLine({
            move: "a0a1",
            rank: 2,
            scoreCp: 10,
            wdl: [300, 500, 200],
            pv: ["a0a1", "b0c2"],
          }),
          exactLine({
            move: "z9z8",
            rank: 3,
            scoreCp: 999,
            wdl: [999, 1, 0],
          }),
          exactLine({
            move: "c9c8",
            rank: 4,
            scoreCp: 5,
            wdl: [250, 500, 250],
            pv: ["c9c8", "z9z8"],
          }),
        ]
      : [
          exactLine({
            move: "b0c2",
            rank: 1,
            scoreCp: 50,
            wdl: [600, 300, 100],
            pv: ["b0c2", "b0b1"],
          }),
          exactLine({
            move: "h2e2",
            rank: 2,
            scoreCp: 20,
            wdl: [450, 400, 150],
            pv: ["h2e2", "a0a1"],
          }),
        ];
    return {
      depth: 10,
      seldepth: 14,
      nodes: 25_000,
      timeMs: 60,
      lines,
    };
  }
}

function serviceFixture(input: {
  core?: GameCorePort;
  playGuide?: PikafishGuidePort;
  replayGuide?: PikafishGuidePort;
} = {}): {
  database: CompanionDatabase;
  events: GameEventBus;
  service: CompanionService;
} {
  const database = new CompanionDatabase(":memory:");
  const events = new GameEventBus();
  return {
    database,
    events,
    service: new CompanionService({
      database,
      events,
      core: input.core ?? new VariationCore(),
      provider: new FakeProvider(),
      pikafishGuide: input.playGuide,
      replayPikafishGuide: input.replayGuide,
    }),
  };
}

async function gameWithRound(service: CompanionService) {
  const created = await service.createGame({ initialFen: "variation:0:red" });
  const moved = await service.submitMove({
    gameId: created.game.id,
    move: "h2e2",
    expectedBoardVersion: 0,
  });
  await service.waitForIdle();
  return service.resumeGame(moved.game.id);
}

async function terminalReport(
  service: CompanionService,
  gameId: string,
): Promise<ReplayAnalysisReport> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const report = service.replayAnalysisReport(gameId);
    if (["complete", "degraded", "failed", "stale"].includes(report.state)) {
      return report;
    }
    await sleep(5);
  }
  assert.fail("analysis did not finish");
}

test("variation position replays an arbitrary root authoritatively without persistence or events", async () => {
  const guide = new ExactVariationGuide();
  const { database, events, service } = serviceFixture({ replayGuide: guide });
  try {
    const view = await gameWithRound(service);
    const before = {
      game: database.getGame(view.game.id),
      moves: database.listMoves(view.game.id),
      messages: database.listMessages(view.game.id),
      memories: database.listMemories(),
      config: database.getPikafishConfig(),
    };
    const observed: unknown[] = [];
    const unsubscribe = events.subscribe((event) => observed.push(event));
    const variation = service.replayVariationPosition({
      gameId: view.game.id,
      rootFrameIndex: 1,
      expectedBoardVersion: view.game.boardVersion,
      moves: ["B0B1", "h2e2"],
    });
    unsubscribe();

    assert.equal(variation.rootFen, "variation:1:black");
    assert.equal(variation.fen, "variation:3:black");
    assert.equal(variation.turn, "black");
    assert.equal(variation.positionKey.length, 64);
    assert.deepEqual(
      variation.moves.map((move) => ({
        branchPly: move.branchPly,
        side: move.side,
        iccs: move.iccs,
        notation: move.notation,
      })),
      [
        { branchPly: 1, side: "black", iccs: "b0b1", notation: "N(b0b1)" },
        { branchPly: 2, side: "red", iccs: "h2e2", notation: "N(h2e2)" },
      ],
    );
    assert.deepEqual(database.getGame(view.game.id), before.game);
    assert.deepEqual(database.listMoves(view.game.id), before.moves);
    assert.deepEqual(database.listMessages(view.game.id), before.messages);
    assert.deepEqual(database.listMemories(), before.memories);
    assert.deepEqual(database.getPikafishConfig(), before.config);
    assert.deepEqual(observed, []);
  } finally {
    await service.closeReplayAnalyses();
    database.close();
  }
});

test("variation REST bodies are strict and illegal branches never reach the engine", async () => {
  const database = new CompanionDatabase(":memory:");
  const guide = new ExactVariationGuide();
  const { app, service } = await createApp({
    database,
    core: new VariationCore(),
    provider: new FakeProvider(),
    replayPikafishGuide: guide,
  });
  try {
    const created = await app.inject({
      method: "POST",
      url: "/api/games",
      payload: { initialFen: "variation:0:red" },
    });
    const gameId = created.json().game.id as string;
    const moved = await app.inject({
      method: "POST",
      url: `/api/games/${gameId}/moves`,
      payload: { move: "h2e2", expectedBoardVersion: 0 },
    });
    const boardVersion = moved.json().game.boardVersion as number;
    await service.waitForIdle();

    const authoredFen = await app.inject({
      method: "POST",
      url: `/api/games/${gameId}/replay/variation/position`,
      payload: {
        rootFrameIndex: 1,
        expectedBoardVersion: boardVersion,
        moves: [],
        fen: "forged",
      },
    });
    assert.equal(authoredFen.statusCode, 400);
    assert.equal(authoredFen.json().error.code, "REPLAY_FEN_NOT_ACCEPTED");

    const extra = await app.inject({
      method: "POST",
      url: `/api/games/${gameId}/replay/variation/position`,
      payload: {
        rootFrameIndex: 1,
        expectedBoardVersion: boardVersion,
        moves: [],
        surprise: true,
      },
    });
    assert.equal(extra.statusCode, 400);
    assert.equal(extra.json().error.code, "INVALID_REPLAY_VARIATION_FIELD");

    const malformed = await app.inject({
      method: "POST",
      url: `/api/games/${gameId}/replay/variation/position`,
      payload: {
        rootFrameIndex: 1,
        expectedBoardVersion: boardVersion,
        moves: ["not-iccs"],
      },
    });
    assert.equal(malformed.statusCode, 400);
    assert.equal(malformed.json().error.code, "INVALID_REPLAY_VARIATION_MOVE");

    const illegal = await app.inject({
      method: "POST",
      url: `/api/games/${gameId}/replay/variation/position`,
      payload: {
        rootFrameIndex: 1,
        expectedBoardVersion: boardVersion,
        moves: ["a9a8"],
      },
    });
    assert.equal(illegal.statusCode, 422);
    assert.equal(illegal.json().error.code, "ILLEGAL_VARIATION_MOVE");

    const stale = await app.inject({
      method: "POST",
      url: `/api/games/${gameId}/replay/variation/position`,
      payload: {
        rootFrameIndex: 1,
        expectedBoardVersion: boardVersion - 1,
        moves: [],
      },
    });
    assert.equal(stale.statusCode, 409);
    assert.equal(stale.json().error.code, "BOARD_VERSION_CONFLICT");

    const outOfRange = await app.inject({
      method: "POST",
      url: `/api/games/${gameId}/replay/variation/position`,
      payload: {
        rootFrameIndex: 999,
        expectedBoardVersion: boardVersion,
        moves: [],
      },
    });
    assert.equal(outOfRange.statusCode, 422);
    assert.equal(outOfRange.json().error.code, "REPLAY_FRAME_OUT_OF_RANGE");

    const tooLong = await app.inject({
      method: "POST",
      url: `/api/games/${gameId}/replay/variation/position`,
      payload: {
        rootFrameIndex: 1,
        expectedBoardVersion: boardVersion,
        moves: Array.from({ length: 129 }, () => "b0b1"),
      },
    });
    assert.equal(tooLong.statusCode, 400);
    assert.equal(tooLong.json().error.code, "REPLAY_VARIATION_TOO_LONG");
    assert.equal(guide.calls.length, 0);

    const hinted = await app.inject({
      method: "POST",
      url: `/api/games/${gameId}/replay/variation/hint`,
      payload: {
        rootFrameIndex: 1,
        expectedBoardVersion: boardVersion,
        moves: [],
        powerProfile: "normal",
      },
    });
    assert.equal(hinted.statusCode, 200);
    assert.equal(hinted.json().state, "complete");
    assert.equal(hinted.json().lines[0].move, "b0b1");
    assert.equal(hinted.json().powerProfile, "normal");

    const invalidPower = await app.inject({
      method: "POST",
      url: `/api/games/${gameId}/replay/variation/hint`,
      payload: {
        rootFrameIndex: 1,
        expectedBoardVersion: boardVersion,
        moves: [],
        powerProfile: "turbo",
      },
    });
    assert.equal(invalidPower.statusCode, 400);
    assert.equal(invalidPower.json().error.code, "INVALID_REPLAY_POWER_PROFILE");
    assert.equal(guide.calls.length, 1);
  } finally {
    await app.close();
    database.close();
  }
});

test("variation hints use full history, max or normal power, verified MultiPV/WDL/PV, and cache", async () => {
  const guide = new ExactVariationGuide();
  const { database, service } = serviceFixture({ replayGuide: guide });
  try {
    database.setPikafishConfig({ ...DEFAULT_PIKAFISH_CONFIG, threads: 3 });
    const view = await gameWithRound(service);
    const maxHint = await service.replayVariationHint({
      gameId: view.game.id,
      rootFrameIndex: 1,
      expectedBoardVersion: view.game.boardVersion,
      moves: [],
      powerProfile: "max",
    });

    assert.equal(maxHint.state, "complete");
    assert.equal(maxHint.threadsAvailable, availableParallelism());
    assert.equal(maxHint.threadsUsed, Math.min(128, availableParallelism()));
    assert.deepEqual(maxHint.score, { cp: -40 });
    assert.deepEqual(maxHint.wdl, { win: 100, draw: 400, loss: 500 });
    assert.deepEqual(
      maxHint.lines.map((line) => ({ rank: line.rank, move: line.move, pv: line.pv })),
      [
        {
          rank: 1,
          move: "b0b1",
          pv: [
            { iccs: "b0b1", notation: "N(b0b1)" },
            { iccs: "h2e2", notation: "N(h2e2)" },
          ],
        },
        {
          rank: 2,
          move: "a0a1",
          pv: [
            { iccs: "a0a1", notation: "N(a0a1)" },
            { iccs: "b0c2", notation: "N(b0c2)" },
          ],
        },
        {
          rank: 4,
          move: "c9c8",
          pv: [{ iccs: "c9c8", notation: "N(c9c8)" }],
        },
      ],
    );
    assert.deepEqual(guide.calls[0]?.input.moves, ["h2e2"]);
    assert.equal(guide.calls[0]?.input.initialFen, "variation:0:red");
    assert.equal(guide.calls[0]?.config.threads, Math.min(128, availableParallelism()));

    const cached = await service.replayVariationHint({
      gameId: view.game.id,
      rootFrameIndex: 1,
      expectedBoardVersion: view.game.boardVersion,
      moves: [],
      powerProfile: "max",
    });
    assert.deepEqual(cached, maxHint);
    assert.equal(guide.calls.length, 1);

    const normal = await service.replayVariationHint({
      gameId: view.game.id,
      rootFrameIndex: 1,
      expectedBoardVersion: view.game.boardVersion,
      moves: [],
      powerProfile: "normal",
    });
    assert.equal(normal.threadsUsed, Math.min(3, availableParallelism()));
    assert.equal(guide.calls.length, 2);
    assert.equal(guide.calls[1]?.config.threads, Math.min(3, availableParallelism()));
    assert.equal(database.getPikafishConfig().threads, 3);
  } finally {
    await service.closeReplayAnalyses();
    database.close();
  }
});

test("terminal variation hints do not invoke Pikafish", async () => {
  const guide = new ExactVariationGuide();
  const { database, service } = serviceFixture({
    core: new VariationCore(3),
    replayGuide: guide,
  });
  try {
    const view = await gameWithRound(service);
    const hint = await service.replayVariationHint({
      gameId: view.game.id,
      rootFrameIndex: 1,
      expectedBoardVersion: view.game.boardVersion,
      moves: ["b0b1", "h2e2"],
      powerProfile: "max",
    });
    assert.equal(hint.state, "terminal");
    assert.deepEqual(hint.score, { mate: 1 });
    assert.deepEqual(hint.wdl, { win: 1_000, draw: 0, loss: 0 });
    assert.equal(guide.calls.length, 0);
  } finally {
    await service.closeReplayAnalyses();
    database.close();
  }
});

test("throwing or rank-1-less replay engines degrade without inventing a best move", async (t) => {
  for (const mode of ["throw", "rank2"] as const) {
    await t.test(mode, async () => {
      const guide: PikafishGuidePort = {
        async analyze() {
          return null;
        },
        async analyzeReplayFrame() {
          if (mode === "throw") throw new Error("unsafe engine detail");
          return {
            depth: 10,
            lines: [
              exactLine({
                move: "h2e2",
                rank: 2,
                scoreCp: 10,
                wdl: [400, 400, 200],
              }),
            ],
          };
        },
      };
      const { database, service } = serviceFixture({ replayGuide: guide });
      try {
        const view = await service.createGame({ initialFen: "variation:0:red" });
        const hint = await service.replayVariationHint({
          gameId: view.game.id,
          rootFrameIndex: 0,
          expectedBoardVersion: 0,
          moves: [],
          powerProfile: "max",
        });
        assert.equal(hint.state, "degraded");
        assert.equal(hint.reason, "PIKAFISH_UNAVAILABLE");
        assert.deepEqual(hint.lines, []);
      } finally {
        await service.closeReplayAnalyses();
        database.close();
      }
    });
  }
});

test("variation hint aborts and rejects an engine result after the mainline changes", async () => {
  let started = false;
  let release: ((snapshot: PikafishReplayAnalysisSnapshot) => void) | undefined;
  class BlockingGuide extends ExactVariationGuide {
    override analyzeReplayFrame(
      input: PikafishReplayAnalysisRequest,
      config: PikafishConfig,
      signal?: AbortSignal,
    ): Promise<PikafishReplayAnalysisSnapshot> {
      this.calls.push({ input: structuredClone(input), config: { ...config } });
      started = true;
      return new Promise((resolve) => {
        release = resolve;
        signal?.addEventListener(
          "abort",
          () => resolve({ depth: 10, lines: [] }),
          { once: true },
        );
      });
    }
  }

  const guide = new BlockingGuide();
  const { database, service } = serviceFixture({ replayGuide: guide });
  try {
    const view = await gameWithRound(service);
    const pending = service.replayVariationHint({
      gameId: view.game.id,
      rootFrameIndex: 1,
      expectedBoardVersion: view.game.boardVersion,
      moves: [],
      powerProfile: "max",
    });
    for (let attempt = 0; attempt < 50 && !started; attempt += 1) await sleep(2);
    assert.equal(started, true);
    await service.undo({
      gameId: view.game.id,
      expectedBoardVersion: view.game.boardVersion,
    });
    release?.({
      depth: 10,
      lines: [
        exactLine({
          move: "b0b1",
          rank: 1,
          scoreCp: 40,
          wdl: [500, 400, 100],
        }),
      ],
    });
    await assert.rejects(
      pending,
      (error: unknown) =>
        error instanceof ServiceError && error.code === "REPLAY_VARIATION_CHANGED",
    );

    const controller = new AbortController();
    const current = service.resumeGame(view.game.id);
    const aborted = service.replayVariationHint({
      gameId: view.game.id,
      rootFrameIndex: 0,
      expectedBoardVersion: current.game.boardVersion,
      moves: [],
      powerProfile: "max",
      signal: controller.signal,
    });
    for (let attempt = 0; attempt < 50 && guide.calls.length < 2; attempt += 1) {
      await sleep(2);
    }
    controller.abort();
    await assert.rejects(
      aborted,
      (error: unknown) => error instanceof DOMException && error.name === "AbortError",
    );
  } finally {
    await service.closeReplayAnalyses();
    database.close();
  }
});

test("formal reports use max replay power on the independent guide without changing live settings", async () => {
  class PlayGuide implements PikafishGuidePort {
    readonly configs: PikafishConfig[] = [];

    async analyze(
      _fen: string,
      config: PikafishConfig,
    ): Promise<Array<{ move: string; rank: number; scoreCp: number; pv: string[] }>> {
      this.configs.push({ ...config });
      return [{ move: "a0a1", rank: 1, scoreCp: 20, pv: ["a0a1"] }];
    }
  }

  const playGuide = new PlayGuide();
  const replayGuide = new ExactVariationGuide();
  const { database, service } = serviceFixture({ playGuide, replayGuide });
  try {
    database.setPikafishConfig({ ...DEFAULT_PIKAFISH_CONFIG, threads: 3 });
    const view = await gameWithRound(service);
    assert.equal(playGuide.configs[0]?.threads, 3);

    const started = service.startReplayAnalysis(view.game.id);
    assert.equal(started.powerProfile, "max");
    assert.equal(started.threadsUsed, Math.min(128, availableParallelism()));
    assert.equal(started.threadsAvailable, availableParallelism());
    const report = await terminalReport(service, view.game.id);
    assert.equal(report.state, "complete");
    assert.ok(replayGuide.calls.length > 0);
    assert.equal(
      replayGuide.calls[0]?.config.threads,
      Math.min(128, availableParallelism()),
    );
    assert.equal(database.getPikafishConfig().threads, 3);
    assert.equal(playGuide.configs.length, 1);
  } finally {
    await service.closeReplayAnalyses();
    database.close();
  }
});

test("replay max power is bounded without mutating its input config", () => {
  const source = { ...DEFAULT_PIKAFISH_CONFIG, threads: 7 };
  assert.deepEqual(resolveReplayPower(source, "max", 32), {
    config: { ...source, threads: 32 },
    powerProfile: "max",
    threadsUsed: 32,
    threadsAvailable: 32,
  });
  assert.equal(resolveReplayPower(source, "max", 256).threadsUsed, 128);
  assert.equal(resolveReplayPower(source, "normal", 4).threadsUsed, 4);
  assert.equal(source.threads, 7);
});
