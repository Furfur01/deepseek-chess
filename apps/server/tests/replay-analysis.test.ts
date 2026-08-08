import assert from "node:assert/strict";
import test from "node:test";
import { setTimeout as sleep } from "node:timers/promises";

import { createApp } from "../src/app.ts";
import { CompanionDatabase } from "../src/database.ts";
import { GameEventBus } from "../src/event-bus.ts";
import {
  classifyReplayCentipawnLoss,
  classifyReplayExpectedLoss,
} from "../src/replay-analysis.ts";
import { CompanionService, ServiceError } from "../src/service.ts";
import type {
  CompanionMoveContext,
  CompanionProviderPort,
  CoreMoveResult,
  CorePosition,
  CoreSelection,
  GameCorePort,
  PikafishConfig,
  PikafishExactLine,
  PikafishGuidePort,
  PikafishReplayAnalysisRequest,
  PikafishReplayAnalysisSnapshot,
  ProviderConfig,
  ReplayAnalysisReport,
  ReplayChatReplyInput,
} from "../src/types.ts";
import { FakeProvider } from "./helpers.ts";

function parsed(fen: string): { ply: number; turn: "red" | "black" } {
  const match = /^review:(\d+):(red|black)$/u.exec(fen);
  if (!match) throw new Error("INVALID_REVIEW_FEN");
  return {
    ply: Number.parseInt(match[1] ?? "", 10),
    turn: match[2] as "red" | "black",
  };
}

class ReviewCore implements GameCorePort {
  create(initialFen = "review:0:red"): CorePosition {
    return this.inspect(initialFen);
  }

  inspect(fen: string): CorePosition {
    const state = parsed(fen);
    return {
      fen,
      turn: state.turn,
      phase: "opening",
      status: { state: "active", check: false },
      legalMoves:
        state.turn === "red"
          ? ["h2e2", "b0c2", "c0c1"]
          : ["a0a1", "b0b1", "c9c8"],
    };
  }

  applyMove(fen: string, iccs: string): CoreMoveResult {
    const before = this.inspect(fen);
    if (!before.legalMoves.includes(iccs)) throw new Error("ILLEGAL_MOVE");
    const state = parsed(fen);
    const turn = state.turn === "red" ? "black" : "red";
    const afterFen = `review:${state.ply + 1}:${turn}`;
    const after = this.inspect(afterFen);
    return {
      beforeFen: fen,
      afterFen,
      fen: afterFen,
      iccs,
      notation: `N(${iccs})`,
      turn,
      phase: "opening",
      status: after.status,
      legalMoves: after.legalMoves,
      tags: [],
      givesCheck: false,
      captured: false,
    };
  }

  async selectCompanionMove(
    _fen: string,
    _context: CompanionMoveContext,
  ): Promise<CoreSelection> {
    return { iccs: "a0a1", reason: "fallback", tags: [] };
  }
}

function line(input: {
  move: string;
  rank: number;
  scoreCp?: number;
  mate?: number;
  wdl: [number, number, number];
  pv?: string[];
}): PikafishExactLine {
  return {
    move: input.move,
    rank: input.rank,
    depth: 8,
    seldepth: 11,
    nodes: 12_000,
    timeMs: 40,
    wdl: { win: input.wdl[0], draw: input.wdl[1], loss: input.wdl[2] },
    pv: input.pv ?? [input.move],
    ...(input.mate === undefined ? { scoreCp: input.scoreCp ?? 0 } : { mate: input.mate }),
  };
}

class ExactReviewGuide implements PikafishGuidePort {
  readonly exactCalls: PikafishReplayAnalysisRequest[] = [];
  readonly status = { state: "ready", available: true };
  readonly mateMode: boolean;

  constructor(mateMode = false) {
    this.mateMode = mateMode;
  }

  async analyze(): Promise<null> {
    return null;
  }

  async analyzeReplayFrame(
    input: PikafishReplayAnalysisRequest,
    _config: PikafishConfig,
  ): Promise<PikafishReplayAnalysisSnapshot> {
    this.exactCalls.push(structuredClone(input));
    const ply = input.moves.length;
    let lines: PikafishExactLine[];
    if (ply === 0) {
      lines = [
        line({
          move: "b0c2",
          rank: 1,
          ...(this.mateMode ? { mate: 3 } : { scoreCp: 50 }),
          wdl: this.mateMode ? [1000, 0, 0] : [600, 300, 100],
          pv: ["b0c2", "b0b1"],
        }),
        line({
          move: "h2e2",
          rank: 2,
          ...(this.mateMode ? { mate: -2 } : { scoreCp: 20 }),
          wdl: this.mateMode ? [0, 0, 1000] : [450, 400, 150],
          pv: ["h2e2", "a0a1"],
        }),
        line({
          move: "c0c1",
          rank: 3,
          scoreCp: 5,
          wdl: [400, 400, 200],
          pv: ["c0c1", "i9i8"],
        }),
        line({ move: "z9z8", rank: 4, scoreCp: 999, wdl: [999, 1, 0] }),
      ];
    } else if (ply === 1) {
      lines = [
        line({
          move: "b0b1",
          rank: 1,
          scoreCp: 40,
          wdl: [500, 400, 100],
          pv: ["b0b1", "h2e2"],
        }),
        line({
          move: "a0a1",
          rank: 2,
          scoreCp: 10,
          wdl: [300, 500, 200],
          pv: ["a0a1", "b0c2"],
        }),
      ];
    } else {
      lines = [
        line({
          move: "h2e2",
          rank: 1,
          scoreCp: 12,
          wdl: [400, 500, 100],
          pv: ["h2e2", "a0a1"],
        }),
        line({ move: "b0c2", rank: 2, scoreCp: 8, wdl: [380, 510, 110] }),
      ];
    }
    const playedLine = lines.find((candidate) => candidate.move === input.playedMove);
    return {
      depth: 8,
      seldepth: 11,
      nodes: 12_000,
      timeMs: 40,
      lines,
      ...(playedLine ? { playedLine } : {}),
    };
  }
}

class NullReplayGuide implements PikafishGuidePort {
  calls = 0;
  readonly status = { state: "unavailable", available: false };

  async analyze(): Promise<null> {
    return null;
  }

  async analyzeReplayFrame(
    _input: PikafishReplayAnalysisRequest,
    _config: PikafishConfig,
    _signal?: AbortSignal,
  ): Promise<null> {
    this.calls += 1;
    return null;
  }
}

function fixture(
  guide?: PikafishGuidePort,
  provider: CompanionProviderPort = new FakeProvider(),
): {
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
      core: new ReviewCore(),
      provider,
      pikafishGuide: guide,
    }),
  };
}

async function gameWithRound(service: CompanionService) {
  const created = await service.createGame();
  await service.submitMove({
    gameId: created.game.id,
    move: "h2e2",
    expectedBoardVersion: 0,
  });
  await service.waitForIdle();
  return service.resumeGame(created.game.id);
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
  assert.fail("replay analysis did not reach a terminal state");
}

test("loss thresholds retain exact rank-1 best and stable 50/100/300 boundaries", () => {
  assert.equal(classifyReplayCentipawnLoss(0), "excellent");
  assert.equal(classifyReplayCentipawnLoss(15), "excellent");
  assert.equal(classifyReplayCentipawnLoss(16), "good");
  assert.equal(classifyReplayCentipawnLoss(49), "good");
  assert.equal(classifyReplayCentipawnLoss(50), "inaccuracy");
  assert.equal(classifyReplayCentipawnLoss(100), "mistake");
  assert.equal(classifyReplayCentipawnLoss(300), "blunder");
  assert.equal(classifyReplayExpectedLoss(0.02), "excellent");
  assert.equal(classifyReplayExpectedLoss(0.05), "inaccuracy");
  assert.equal(classifyReplayExpectedLoss(0.12), "mistake");
  assert.equal(classifyReplayExpectedLoss(0.25), "blunder");
});

test("whole-game report normalizes red/black WDL and compares played moves at the same root", async () => {
  const guide = new ExactReviewGuide();
  const { database, events, service } = fixture(guide);
  try {
    const view = await gameWithRound(service);
    const before = {
      game: database.getGame(view.game.id),
      moves: database.listMoves(view.game.id),
      messages: database.listMessages(view.game.id),
      memories: database.listMemories(),
    };
    const observed: unknown[] = [];
    const unsubscribe = events.subscribe((event) => observed.push(event));
    const started = service.startReplayAnalysis(view.game.id);
    assert.equal(started.state, "queued");
    assert.equal(started.totalFrames, 3);
    const report = await terminalReport(service, view.game.id);
    unsubscribe();

    assert.equal(report.state, "complete");
    assert.equal(report.analyzedFrames, 3);
    assert.ok(report.revision >= 5);
    assert.deepEqual(
      guide.exactCalls.map((call) => call.moves),
      [[], ["h2e2"], ["h2e2", "a0a1"]],
    );
    assert.deepEqual(report.positions[0]?.wdl, { win: 600, draw: 300, loss: 100 });
    assert.deepEqual(report.positions[1]?.wdl, { win: 100, draw: 400, loss: 500 });
    assert.deepEqual(report.positions[1]?.score, { cp: -40 });
    assert.equal(report.positions[0]?.depth, 8);
    assert.deepEqual(report.positions[0]?.lines[2]?.pv, [
      { iccs: "c0c1", notation: "N(c0c1)" },
    ]);
    assert.equal(report.positions[0]?.lines.some((candidate) => candidate.move === "z9z8"), false);

    assert.deepEqual(report.moves.slice(0, 2), [
      {
        frameIndex: 1,
        iccs: "h2e2",
        notation: "N(h2e2)",
        side: "red",
        lossCp: 30,
        lossExpectedPoints: 0.1,
        classification: "inaccuracy",
        bestMove: "b0c2",
        bestMoveNotation: "N(b0c2)",
      },
      {
        frameIndex: 2,
        iccs: "a0a1",
        notation: "N(a0a1)",
        side: "black",
        lossCp: 30,
        lossExpectedPoints: 0.15,
        classification: "mistake",
        bestMove: "b0b1",
        bestMoveNotation: "N(b0b1)",
      },
    ]);
    assert.equal(report.summary.red.inaccuracy, 1);
    assert.equal(report.summary.black.mistake, 1);
    const frame = service.verifiedReplayAnalysisFrame(view.game.id, 1);
    assert.equal(frame?.analysisId, report.analysisId);
    assert.equal(frame?.analysisRevision, report.revision);

    assert.deepEqual(database.getGame(view.game.id), before.game);
    assert.deepEqual(database.listMoves(view.game.id), before.moves);
    assert.deepEqual(database.listMessages(view.game.id), before.messages);
    assert.deepEqual(database.listMemories(), before.memories);
    assert.deepEqual(observed, []);
  } finally {
    await service.closeReplayAnalyses();
    database.close();
  }
});

test("replay chat receives only verified engine facts and remains read-only", async () => {
  class CapturingReplayProvider extends FakeProvider {
    replayInput: ReplayChatReplyInput | undefined;

    override generateReplayChatReply(
      input: ReplayChatReplyInput,
      config: ProviderConfig,
    ) {
      this.replayInput = structuredClone(input);
      return super.generateReplayChatReply(input, config);
    }
  }

  const provider = new CapturingReplayProvider();
  const { database, events, service } = fixture(
    new ExactReviewGuide(),
    provider,
  );
  try {
    const view = await gameWithRound(service);
    service.startReplayAnalysis(view.game.id);
    const report = await terminalReport(service, view.game.id);
    const trusted = service.verifiedReplayAnalysisFrame(view.game.id, 1);
    assert.ok(trusted);

    const before = {
      game: database.getGame(view.game.id),
      moves: database.listMoves(view.game.id),
      messages: database.listMessages(view.game.id),
      memories: database.listMemories(),
      relationshipRow: database.sqlite
        .prepare("SELECT value_json, updated_at FROM settings WHERE key = 'relationship'")
        .get(),
      sequence: events.currentSequence(),
    };
    const reply = await service.replayChat({
      gameId: view.game.id,
      message: "皮卡鱼怎么看这一手？",
      frameIndex: 1,
    });

    assert.equal(reply.frameIndex, 1);
    assert.equal(provider.replayInput?.analysis?.analysisId, report.analysisId);
    assert.deepEqual(provider.replayInput?.analysis, trusted);
    assert.equal(provider.replayInput?.analysis?.currentPosition?.frameIndex, 1);
    assert.equal(provider.replayInput?.analysis?.decisionPosition.frameIndex, 0);
    assert.equal(provider.replayInput?.analysis?.move?.frameIndex, 1);
    assert.deepEqual(database.getGame(view.game.id), before.game);
    assert.deepEqual(database.listMoves(view.game.id), before.moves);
    assert.deepEqual(database.listMessages(view.game.id), before.messages);
    assert.deepEqual(database.listMemories(), before.memories);
    assert.deepEqual(
      database.sqlite
        .prepare("SELECT value_json, updated_at FROM settings WHERE key = 'relationship'")
        .get(),
      before.relationshipRow,
    );
    assert.equal(events.currentSequence(), before.sequence);
  } finally {
    await service.closeReplayAnalyses();
    database.close();
  }
});

test("replay chat rejects verified analysis replaced while the model is replying", async () => {
  class DeferredReplayProvider extends FakeProvider {
    replayInput: ReplayChatReplyInput | undefined;
    private resolvePending:
      | ((value: {
          content: string;
          expression: "thinking";
          usedFallback: boolean;
        }) => void)
      | undefined;

    override generateReplayChatReply(
      input: ReplayChatReplyInput,
    ): Promise<{
      content: string;
      expression: "thinking";
      usedFallback: boolean;
    }> {
      this.replayInput = structuredClone(input);
      return new Promise((resolve) => {
        this.resolvePending = resolve;
      });
    }

    resolve(): void {
      if (!this.resolvePending) throw new Error("No pending replay reply");
      this.resolvePending({
        content: "这是旧分析生成的回复。",
        expression: "thinking",
        usedFallback: false,
      });
    }
  }

  const provider = new DeferredReplayProvider();
  const { database, service } = fixture(new ExactReviewGuide(), provider);
  try {
    const view = await gameWithRound(service);
    service.startReplayAnalysis(view.game.id);
    const first = await terminalReport(service, view.game.id);
    const pending = service.replayChat({
      gameId: view.game.id,
      message: "这一手的评分是什么？",
      frameIndex: 1,
    });
    assert.equal(provider.replayInput?.analysis?.analysisId, first.analysisId);

    const replacement = service.startReplayAnalysis(view.game.id, true);
    assert.notEqual(replacement.analysisId, first.analysisId);
    provider.resolve();

    await assert.rejects(
      pending,
      (error: unknown) =>
        error instanceof Error &&
        "code" in error &&
        error.code === "REPLAY_ANALYSIS_CHANGED",
    );
  } finally {
    await service.closeReplayAnalyses();
    database.close();
  }
});

test("current-frame completion does not invalidate unchanged decision facts", async () => {
  let releaseCurrentFrame: (() => void) | undefined;
  let currentFrameStarted = false;
  const currentFrameGate = new Promise<void>((resolve) => {
    releaseCurrentFrame = resolve;
  });

  class ProgressingReviewGuide extends ExactReviewGuide {
    override async analyzeReplayFrame(
      input: PikafishReplayAnalysisRequest,
      config: PikafishConfig,
    ): Promise<PikafishReplayAnalysisSnapshot> {
      if (input.moves.length === 1) {
        currentFrameStarted = true;
        await currentFrameGate;
      }
      return super.analyzeReplayFrame(input, config);
    }
  }

  class DeferredReplayProvider extends FakeProvider {
    replayInput: ReplayChatReplyInput | undefined;
    private resolvePending:
      | ((value: {
          content: string;
          expression: "thinking";
          usedFallback: boolean;
        }) => void)
      | undefined;

    override generateReplayChatReply(
      input: ReplayChatReplyInput,
    ): Promise<{
      content: string;
      expression: "thinking";
      usedFallback: boolean;
    }> {
      this.replayInput = structuredClone(input);
      return new Promise((resolve) => {
        this.resolvePending = resolve;
      });
    }

    resolve(): void {
      if (!this.resolvePending) throw new Error("No pending replay reply");
      this.resolvePending({
        content: "后续帧算完了，但这一帧的事实没有改变。",
        expression: "thinking",
        usedFallback: false,
      });
    }
  }

  const provider = new DeferredReplayProvider();
  const { database, service } = fixture(
    new ProgressingReviewGuide(),
    provider,
  );
  try {
    const view = await gameWithRound(service);
    service.startReplayAnalysis(view.game.id);
    let trusted = service.verifiedReplayAnalysisFrame(view.game.id, 1);
    for (
      let attempt = 0;
      attempt < 100 && (!trusted || !currentFrameStarted);
      attempt += 1
    ) {
      await sleep(5);
      trusted = service.verifiedReplayAnalysisFrame(view.game.id, 1);
    }
    assert.ok(trusted);
    assert.equal(currentFrameStarted, true);
    assert.equal(trusted.currentPosition, null);
    assert.equal(trusted.decisionPosition.frameIndex, 0);
    assert.equal(trusted.move?.frameIndex, 1);

    const pending = service.replayChat({
      gameId: view.game.id,
      message: "先解释这一手，后面的分析可以继续跑。",
      frameIndex: 1,
    });
    const capturedRevision = provider.replayInput?.analysis?.analysisRevision;
    assert.equal(capturedRevision, trusted.analysisRevision);

    releaseCurrentFrame?.();
    const completed = await terminalReport(service, view.game.id);
    assert.ok(completed.revision > trusted.analysisRevision);
    provider.resolve();

    const reply = await pending;
    assert.match(reply.content, /这一帧的事实没有改变/u);
  } finally {
    releaseCurrentFrame?.();
    await service.closeReplayAnalyses();
    database.close();
  }
});

test("mate choices are classified without manufacturing a centipawn loss", async () => {
  const { database, service } = fixture(new ExactReviewGuide(true));
  try {
    const view = await gameWithRound(service);
    service.startReplayAnalysis(view.game.id);
    const report = await terminalReport(service, view.game.id);
    const first = report.moves.find((move) => move.frameIndex === 1);
    assert.equal(first?.classification, "blunder");
    assert.equal(first?.lossExpectedPoints, 1);
    assert.equal(first?.lossCp, undefined);
  } finally {
    await service.closeReplayAnalyses();
    database.close();
  }
});

test("cache reuses reports, force replaces them, and API rejects client board context", async () => {
  const guide = new ExactReviewGuide();
  const database = new CompanionDatabase(":memory:");
  const { app, service } = await createApp({
    database,
    core: new ReviewCore(),
    provider: new FakeProvider(),
    pikafishGuide: guide,
  });
  try {
    const view = await gameWithRound(service);
    const missing = await app.inject({
      method: "GET",
      url: `/api/games/${view.game.id}/replay/analysis`,
    });
    assert.equal(missing.statusCode, 404);

    const rejected = await app.inject({
      method: "POST",
      url: `/api/games/${view.game.id}/replay/analysis`,
      payload: { fen: "client-authored" },
    });
    assert.equal(rejected.statusCode, 400);
    assert.equal(rejected.json().error.code, "INVALID_REPLAY_ANALYSIS_REQUEST");

    const first = await app.inject({
      method: "POST",
      url: `/api/games/${view.game.id}/replay/analysis`,
      payload: {},
    });
    assert.equal(first.statusCode, 202);
    const firstId = first.json().analysisId as string;
    const duplicate = await app.inject({
      method: "POST",
      url: `/api/games/${view.game.id}/replay/analysis`,
      payload: {},
    });
    assert.equal(duplicate.json().analysisId, firstId);

    const forced = await app.inject({
      method: "POST",
      url: `/api/games/${view.game.id}/replay/analysis`,
      payload: { force: true },
    });
    assert.notEqual(forced.json().analysisId, firstId);
    const final = await terminalReport(service, view.game.id);
    const polled = await app.inject({
      method: "GET",
      url: `/api/games/${view.game.id}/replay/analysis`,
    });
    assert.equal(polled.statusCode, 200);
    assert.equal(polled.json().analysisId, final.analysisId);
  } finally {
    await app.close();
    database.close();
  }
});

test("completed replay analysis cancellation is idempotent and empty JSON is a client error", async () => {
  const database = new CompanionDatabase(":memory:");
  const { app, service } = await createApp({
    database,
    core: new ReviewCore(),
    provider: new FakeProvider(),
    replayPikafishGuide: new ExactReviewGuide(),
  });
  try {
    const view = await gameWithRound(service);
    const started = await app.inject({
      method: "POST",
      url: `/api/games/${view.game.id}/replay/analysis`,
      payload: {},
    });
    const analysisId = (started.json() as ReplayAnalysisReport).analysisId;
    const completed = await terminalReport(service, view.game.id);
    assert.equal(completed.state, "complete");
    assert.equal(completed.analysisId, analysisId);

    const malformed = await app.inject({
      method: "DELETE",
      url: `/api/games/${view.game.id}/replay/analysis/${analysisId}`,
      headers: { "content-type": "application/json" },
    });
    assert.equal(malformed.statusCode, 400);
    assert.deepEqual(malformed.json(), {
      error: {
        code: "INVALID_BODY",
        message: "JSON request body cannot be empty",
      },
    });

    for (let attempt = 0; attempt < 2; attempt += 1) {
      const cancelled = await app.inject({
        method: "DELETE",
        url: `/api/games/${view.game.id}/replay/analysis/${analysisId}`,
      });
      assert.equal(cancelled.statusCode, 200);
      assert.deepEqual(cancelled.json(), {
        gameId: view.game.id,
        analysisId,
        cancelled: false,
      });
    }
  } finally {
    await app.close();
    database.close();
  }
});

test("missing engine degrades without presenting persisted labels as formal grades", async () => {
  const guide = new NullReplayGuide();
  const { database, service } = fixture(guide);
  try {
    const view = await gameWithRound(service);
    const first = database.listMoves(view.game.id)[0];
    assert.ok(first);
    database.annotateMove(first.id, -220, ["mistake"]);
    const before = structuredClone(database.getGame(view.game.id));
    service.startReplayAnalysis(view.game.id);
    const report = await terminalReport(service, view.game.id);

    assert.equal(report.state, "degraded");
    assert.equal(report.reason, "PIKAFISH_UNAVAILABLE");
    assert.equal(report.positions.length, 0);
    assert.deepEqual(report.moves, []);
    assert.deepEqual(database.getGame(view.game.id), before);
  } finally {
    await service.closeReplayAnalyses();
    database.close();
  }
});

test("mainline changes mark a running report stale and cancel its analysis", async () => {
  let started = false;
  class BlockingGuide extends NullReplayGuide {
    override analyzeReplayFrame(
      _input: PikafishReplayAnalysisRequest,
      _config: PikafishConfig,
      signal?: AbortSignal,
    ): Promise<null> {
      started = true;
      return new Promise((resolve) => {
        signal?.addEventListener("abort", () => resolve(null), { once: true });
      });
    }
  }
  const { database, service } = fixture(new BlockingGuide());
  try {
    const view = await gameWithRound(service);
    service.startReplayAnalysis(view.game.id);
    for (let attempt = 0; attempt < 50 && !started; attempt += 1) await sleep(2);
    assert.equal(started, true);
    await service.undo({
      gameId: view.game.id,
      expectedBoardVersion: view.game.boardVersion,
    });
    const report = service.replayAnalysisReport(view.game.id);
    assert.equal(report.state, "stale");
    assert.equal(report.reason, "MAINLINE_CHANGED");
  } finally {
    await service.closeReplayAnalyses();
    database.close();
  }
});

test("settings invalidation gates new replay starts until every old task is aborted", async () => {
  let started = false;
  let aborted = false;
  let releaseFirst: (() => void) | undefined;
  let calls = 0;
  class SlowInvalidationGuide extends NullReplayGuide {
    override analyzeReplayFrame(
      _input: PikafishReplayAnalysisRequest,
      _config: PikafishConfig,
      signal?: AbortSignal,
    ): Promise<null> {
      calls += 1;
      if (calls > 1) return Promise.resolve(null);
      started = true;
      return new Promise((resolve) => {
        releaseFirst = () => resolve(null);
        signal?.addEventListener(
          "abort",
          () => {
            aborted = true;
          },
          { once: true },
        );
      });
    }
  }

  const { database, service } = fixture(new SlowInvalidationGuide());
  try {
    const view = await gameWithRound(service);
    const old = service.startReplayAnalysis(view.game.id);
    for (let attempt = 0; attempt < 50 && !started; attempt += 1) await sleep(2);
    assert.equal(started, true);

    const changed = {
      ...database.getPikafishConfig(),
      moveTimeMs: database.getPikafishConfig().moveTimeMs + 1,
    };
    const saving = service.setPikafishConfig(changed);
    for (let attempt = 0; attempt < 50 && !aborted; attempt += 1) await sleep(2);
    assert.equal(aborted, true);
    assert.throws(
      () => service.startReplayAnalysis(view.game.id),
      (error: unknown) =>
        error instanceof ServiceError && error.code === "REPLAY_ANALYSIS_BUSY",
    );

    releaseFirst?.();
    assert.deepEqual(await saving, changed);
    const restarted = service.startReplayAnalysis(view.game.id);
    assert.notEqual(restarted.analysisId, old.analysisId);
    const terminal = await terminalReport(service, view.game.id);
    assert.equal(terminal.analysisId, restarted.analysisId);
    assert.equal(terminal.state, "degraded");
  } finally {
    releaseFirst?.();
    await service.closeReplayAnalyses();
    database.close();
  }
});

test("analysis cancellation is idempotent and an old analysis id cannot cancel its replacement", async () => {
  class CancellableGuide extends NullReplayGuide {
    readonly signals: AbortSignal[] = [];

    override analyzeReplayFrame(
      _input: PikafishReplayAnalysisRequest,
      _config: PikafishConfig,
      signal?: AbortSignal,
    ): Promise<null> {
      if (!signal) return Promise.resolve(null);
      this.signals.push(signal);
      return new Promise((resolve) => {
        signal.addEventListener("abort", () => resolve(null), { once: true });
      });
    }
  }

  const database = new CompanionDatabase(":memory:");
  const guide = new CancellableGuide();
  const { app, service } = await createApp({
    database,
    core: new ReviewCore(),
    provider: new FakeProvider(),
    replayPikafishGuide: guide,
  });
  try {
    const view = await gameWithRound(service);
    const firstResponse = await app.inject({
      method: "POST",
      url: `/api/games/${view.game.id}/replay/analysis`,
      payload: {},
    });
    const first = firstResponse.json() as ReplayAnalysisReport;
    for (let attempt = 0; attempt < 50 && guide.signals.length < 1; attempt += 1) {
      await sleep(2);
    }
    assert.equal(guide.signals.length, 1);

    const secondResponse = await app.inject({
      method: "POST",
      url: `/api/games/${view.game.id}/replay/analysis`,
      payload: { force: true },
    });
    const second = secondResponse.json() as ReplayAnalysisReport;
    assert.notEqual(second.analysisId, first.analysisId);
    for (let attempt = 0; attempt < 50 && guide.signals.length < 2; attempt += 1) {
      await sleep(2);
    }
    assert.equal(guide.signals.length, 2);

    const oldCancel = await app.inject({
      method: "DELETE",
      url: `/api/games/${view.game.id}/replay/analysis/${first.analysisId}`,
    });
    assert.equal(oldCancel.statusCode, 200);
    assert.deepEqual(oldCancel.json(), {
      gameId: view.game.id,
      analysisId: first.analysisId,
      cancelled: false,
    });
    assert.equal(guide.signals[1]?.aborted, false);

    const currentCancel = await app.inject({
      method: "DELETE",
      url: `/api/games/${view.game.id}/replay/analysis/${second.analysisId}`,
    });
    assert.equal(currentCancel.statusCode, 200);
    assert.equal(currentCancel.json().cancelled, true);
    assert.equal(guide.signals[1]?.aborted, true);

    const repeated = await app.inject({
      method: "DELETE",
      url: `/api/games/${view.game.id}/replay/analysis/${second.analysisId}`,
    });
    assert.equal(repeated.statusCode, 200);
    assert.equal(repeated.json().cancelled, true);
    const report = service.replayAnalysisReport(view.game.id);
    assert.equal(report.state, "stale");
    assert.equal(report.reason, "CANCELLED");
  } finally {
    await app.close();
    database.close();
  }
});
