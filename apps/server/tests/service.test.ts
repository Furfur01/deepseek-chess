import assert from "node:assert/strict";
import test from "node:test";

import { CompanionDatabase } from "../src/database.ts";
import { GameEventBus } from "../src/event-bus.ts";
import { CompanionService, ServiceError } from "../src/service.ts";
import type {
  EventEnvelope,
  PositionEvaluatorPort,
  ProviderConfig,
  ReplayChatReplyInput,
  RoundReplyInput,
} from "../src/types.ts";
import { DeferredRoundProvider, FakeCore, FakeProvider } from "./helpers.ts";

function fixture(provider = new FakeProvider()): {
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
      core: new FakeCore(),
      provider,
    }),
  };
}

test("a submitted turn persists two legal half-moves with ordered WS versions", async () => {
  const { database, events, service } = fixture();
  const seen: EventEnvelope[] = [];
  const unsubscribe = events.subscribe((event) => seen.push(event));
  try {
    const created = await service.createGame();
    const result = await service.submitMove({
      gameId: created.game.id,
      move: "h2e2",
      expectedBoardVersion: 0,
    });
    assert.equal(result.game.boardVersion, 2);
    assert.equal(result.userMove.boardVersion, 1);
    assert.equal(result.companionMove?.boardVersion, 2);
    assert.deepEqual(
      database.listMoves(created.game.id).map((move) => move.actor),
      ["user", "companion"],
    );

    await service.waitForIdle();
    assert.equal(database.listMessages(created.game.id).length, 3);
    assert.deepEqual(
      seen
        .filter((event) => event.type === "companion.reply")
        .map((event) => (event.payload as { stage?: string }).stage),
      ["reaction", "own-move"],
    );
    const moveEvents = seen.filter((event) => event.type === "move.accepted");
    assert.deepEqual(
      moveEvents.map((event) => event.boardVersion),
      [1, 2],
    );
    assert.ok(
      seen.every((event, index) => index === 0 || event.sequence > seen[index - 1].sequence),
    );
  } finally {
    unsubscribe();
    database.close();
  }
});

test("background engine annotations reach verified dialogue events without choosing moves", async () => {
  class FakeEvaluator implements PositionEvaluatorPort {
    readonly calls: string[] = [];

    async evaluateMove(_beforeFen: string, move: string) {
      this.calls.push(move);
      return move === "h2e2"
        ? { evaluationDelta: -240, tags: ["engine-evaluated", "mistake"] }
        : { evaluationDelta: -8, tags: ["engine-evaluated", "good-move"] };
    }
  }
  class CapturingProvider extends FakeProvider {
    input: RoundReplyInput | undefined;

    override generateRoundReply(input: RoundReplyInput, config: ProviderConfig) {
      this.input = input;
      return super.generateRoundReply(input, config);
    }
  }

  const database = new CompanionDatabase(":memory:");
  const provider = new CapturingProvider();
  const evaluator = new FakeEvaluator();
  const service = new CompanionService({
    database,
    events: new GameEventBus(),
    core: new FakeCore(),
    provider,
    evaluator,
  });
  try {
    const created = await service.createGame();
    await service.submitMove({
      gameId: created.game.id,
      move: "h2e2",
      expectedBoardVersion: 0,
    });
    await service.waitForIdle();

    assert.deepEqual(evaluator.calls, ["h2e2", "a0a1"]);
    const moves = database.listMoves(created.game.id);
    assert.deepEqual(
      moves.map((move) => move.evaluationDelta),
      [-240, -8],
    );
    assert.equal(provider.input?.userEvent.evaluationDelta, -240);
    assert.ok(provider.input?.userEvent.tags.includes("mistake"));
    assert.equal(provider.input?.companionEvent?.evaluationDelta, -8);
  } finally {
    database.close();
  }
});

test("stale boardVersion is rejected", async () => {
  const { database, service } = fixture();
  try {
    const created = await service.createGame();
    await service.submitMove({
      gameId: created.game.id,
      move: "h2e2",
      expectedBoardVersion: 0,
    });
    await assert.rejects(
      service.submitMove({
        gameId: created.game.id,
        move: "h2e2",
        expectedBoardVersion: 0,
      }),
      (error: unknown) =>
        error instanceof ServiceError &&
        error.code === "BOARD_VERSION_CONFLICT" &&
        error.statusCode === 409,
    );
  } finally {
    await service.waitForIdle();
    database.close();
  }
});

test("model reply that finishes after undo is stored stale and never broadcast", async () => {
  const provider = new DeferredRoundProvider();
  const { database, events, service } = fixture(provider);
  const seen: EventEnvelope[] = [];
  events.subscribe((event) => seen.push(event));
  try {
    const created = await service.createGame();
    const moved = await service.submitMove({
      gameId: created.game.id,
      move: "h2e2",
      expectedBoardVersion: 0,
    });
    await service.undo({
      gameId: created.game.id,
      expectedBoardVersion: moved.game.boardVersion,
    });
    provider.resolve();
    await service.waitForIdle();

    assert.equal(database.listMessages(created.game.id).length, 1);
    const rows = database.sqlite
      .prepare("SELECT stale FROM messages WHERE game_id = ? AND stale = 1")
      .all(created.game.id) as Array<{ stale: number }>;
    assert.equal(rows.length, 2);
    assert.ok(rows.every((row) => Number(row.stale) === 1));
    assert.equal(
      seen.filter((event) => event.type === "companion.reply").length,
      0,
    );
  } finally {
    database.close();
  }
});

test("undo hides prior branch dialogue while later chat and resignation remain visible", async () => {
  const { database, service } = fixture();
  try {
    const created = await service.createGame();
    const moved = await service.submitMove({
      gameId: created.game.id,
      move: "h2e2",
      expectedBoardVersion: 0,
    });
    await service.waitForIdle();
    assert.ok(
      database
        .listMessages(created.game.id)
        .some((message) => message.kind === "move-reaction"),
    );

    const undone = await service.undo({
      gameId: created.game.id,
      expectedBoardVersion: moved.game.boardVersion,
    });
    await service.chat({
      gameId: created.game.id,
      message: "这步撤销后，我们接着聊。",
    });
    await service.resign({
      gameId: created.game.id,
      expectedBoardVersion: undone.game.boardVersion,
    });

    const visible = database.listMessages(created.game.id);
    assert.ok(
      visible.every(
        (message) =>
          message.kind !== "move-reaction" && message.kind !== "move-line",
      ),
    );
    assert.ok(
      visible.some((message) => message.content === "这步撤销后，我们接着聊。"),
    );
    assert.ok(
      visible.some(
        (message) =>
          message.kind === "system" &&
          message.expression === "comfort" &&
          message.content === "这盘就到这里吧。输赢先放一边，我还在陪你。",
      ),
    );
    assert.equal(visible.length, 4);
    const storedCount = database.sqlite
      .prepare("SELECT COUNT(*) AS count FROM messages WHERE game_id = ?")
      .get(created.game.id) as { count: number };
    assert.equal(Number(storedCount.count), 6);
  } finally {
    await service.waitForIdle();
    database.close();
  }
});

test("considerate mode needs corroborated distress, not one negative phrase", async () => {
  const { database, service } = fixture();
  try {
    const created = await service.createGame();
    await service.chat({
      gameId: created.game.id,
      message: "我太菜了",
    });
    assert.equal(database.getGame(created.game.id)?.challengeState, "normal");
    await service.chat({
      gameId: created.game.id,
      message: "怎么总是输",
    });
    assert.equal(
      database.getGame(created.game.id)?.challengeState,
      "encouraging",
    );
  } finally {
    database.close();
  }
});

test("explicitly authorized chat facts become editable local memories", async () => {
  const { database, service } = fixture();
  try {
    const created = await service.createGame();
    await service.chat({
      gameId: created.game.id,
      message: "以后叫我小棋手",
    });
    await service.chat({
      gameId: created.game.id,
      message: "我喜欢慢慢下棋。",
    });
    assert.deepEqual(
      database.listMemories().map((memory) => memory.kind).sort(),
      ["nickname", "preference"],
    );
    assert.match(database.listMemories({ kind: "nickname" })[0]!.content, /小棋手/u);
  } finally {
    database.close();
  }
});

test("replay chat receives a server-built frame and never mutates or broadcasts", async () => {
  class CapturingReplayProvider extends FakeProvider {
    replayInput: ReplayChatReplyInput | undefined;
    replayTimeoutMs: number | undefined;

    override generateReplayChatReply(
      input: ReplayChatReplyInput,
      config: ProviderConfig,
    ) {
      this.replayInput = input;
      this.replayTimeoutMs = config.timeoutMs;
      return super.generateReplayChatReply(input, config);
    }
  }

  const provider = new CapturingReplayProvider();
  const { database, events, service } = fixture(provider);
  try {
    const created = await service.createGame();
    await service.submitMove({
      gameId: created.game.id,
      move: "h2e2",
      expectedBoardVersion: 0,
    });
    await service.waitForIdle();
    database.addMemory({
      kind: "nickname",
      content: "用户希望被称为“小棋手”。",
      sourceGameId: created.game.id,
    });

    const before = {
      game: database.getGame(created.game.id),
      messages: database.sqlite
        .prepare("SELECT COUNT(*) AS count FROM messages WHERE game_id = ?")
        .get(created.game.id),
      memories: database.sqlite.prepare("SELECT COUNT(*) AS count FROM memories").get(),
      emotions: database.sqlite
        .prepare("SELECT COUNT(*) AS count FROM emotion_snapshots WHERE game_id = ?")
        .get(created.game.id),
      sequence: events.currentSequence(),
      relationship: database.getRelationshipSummary(),
      relationshipRow: database.sqlite
        .prepare("SELECT value_json, updated_at FROM settings WHERE key = 'relationship'")
        .get(),
    };

    const result = await service.replayChat({
      gameId: created.game.id,
      message: "这一步当时发生了什么？",
      frameIndex: 1,
      recentDiscussion: [
        { role: "user", content: "先看第一手。", frameIndex: 1 },
        { role: "companion", content: "好呀。", frameIndex: 0 },
      ],
    });

    assert.equal(result.frameIndex, 1);
    assert.equal(result.totalFrames, 2);
    assert.equal(result.fen, "fake:1:black");
    assert.equal(result.turn, "black");
    assert.equal(provider.replayInput?.frame.fen, "fake:1:black");
    assert.equal(provider.replayInput?.frame.currentMove?.iccs, "h2e2");
    assert.equal(provider.replayInput?.frame.previousMove, null);
    assert.deepEqual(
      provider.replayInput?.recentDiscussion.map((message) => message.frameIndex),
      [1, 0],
    );
    assert.equal(provider.replayInput?.memories[0]?.kind, "nickname");
    assert.equal(provider.replayTimeoutMs, database.getProviderConfig().timeoutMs);
    assert.equal(
      provider.replayInput?.relationshipSummary,
      before.relationship.summary,
    );
    assert.ok(
      provider.replayInput?.frame.visibleMessages.every(
        (message) => (message.boardVersion ?? Infinity) <= 1,
      ),
    );

    assert.deepEqual(database.getGame(created.game.id), before.game);
    assert.deepEqual(
      database.sqlite
        .prepare("SELECT COUNT(*) AS count FROM messages WHERE game_id = ?")
        .get(created.game.id),
      before.messages,
    );
    assert.deepEqual(
      database.sqlite.prepare("SELECT COUNT(*) AS count FROM memories").get(),
      before.memories,
    );
    assert.deepEqual(
      database.sqlite
        .prepare("SELECT COUNT(*) AS count FROM emotion_snapshots WHERE game_id = ?")
        .get(created.game.id),
      before.emotions,
    );
    assert.equal(events.currentSequence(), before.sequence);
    assert.deepEqual(
      database.sqlite
        .prepare("SELECT value_json, updated_at FROM settings WHERE key = 'relationship'")
        .get(),
      before.relationshipRow,
    );
  } finally {
    database.close();
  }
});

test("replay chat excludes undone branch dialogue and keeps the active gap context", async () => {
  class CapturingReplayProvider extends FakeProvider {
    replayInput: ReplayChatReplyInput | undefined;

    override generateReplayChatReply(
      input: ReplayChatReplyInput,
      config: ProviderConfig,
    ) {
      this.replayInput = input;
      return super.generateReplayChatReply(input, config);
    }
  }

  const provider = new CapturingReplayProvider();
  const { database, service } = fixture(provider);
  try {
    const created = await service.createGame();
    const oldBranch = await service.submitMove({
      gameId: created.game.id,
      move: "h2e2",
      expectedBoardVersion: 0,
    });
    await service.waitForIdle();
    database.addMessage({
      gameId: created.game.id,
      role: "user",
      kind: "chat",
      content: "旧分支内容",
      boardVersion: 1,
    });
    const undone = await service.undo({
      gameId: created.game.id,
      expectedBoardVersion: oldBranch.game.boardVersion,
    });
    database.addMessage({
      gameId: created.game.id,
      role: "user",
      kind: "chat",
      content: "悔棋后保留的内容",
      boardVersion: undone.game.boardVersion,
    });
    await service.submitMove({
      gameId: created.game.id,
      move: "h2e2",
      expectedBoardVersion: undone.game.boardVersion,
    });

    await service.replayChat({
      gameId: created.game.id,
      message: "看现在这条主线。",
      frameIndex: 1,
    });
    const context = provider.replayInput?.frame.visibleMessages.map(
      (message) => message.content,
    );
    assert.ok(context?.includes("悔棋后保留的内容"));
    assert.ok(!context?.includes("旧分支内容"));
    assert.equal(provider.replayInput?.frame.currentMove?.boardVersion, 4);
  } finally {
    await service.waitForIdle();
    database.close();
  }
});

test("replay chat validates frame-bound discussion instead of clamping it", async () => {
  const { database, service } = fixture();
  try {
    const created = await service.createGame();
    await assert.rejects(
      service.replayChat({
        gameId: created.game.id,
        message: "越界了吗？",
        frameIndex: 1,
      }),
      (error: unknown) =>
        error instanceof ServiceError &&
        error.code === "REPLAY_FRAME_OUT_OF_RANGE" &&
        error.statusCode === 422,
    );
    await assert.rejects(
      service.replayChat({
        gameId: created.game.id,
        message: "历史消息也不能越界。",
        frameIndex: 0,
        recentDiscussion: [
          { role: "user", content: "伪造未来帧", frameIndex: 8 },
        ],
      }),
      (error: unknown) =>
        error instanceof ServiceError &&
        error.code === "INVALID_REPLAY_DISCUSSION",
    );
  } finally {
    database.close();
  }
});

test("replay chat rejects a reply when the authoritative mainline changes in flight", async () => {
  class DeferredReplayProvider extends FakeProvider {
    private resolver:
      | ((value: {
          content: string;
          expression: "thinking";
          usedFallback: boolean;
        }) => void)
      | undefined;

    override generateReplayChatReply(): Promise<{
      content: string;
      expression: "thinking";
      usedFallback: boolean;
    }> {
      return new Promise((resolve) => {
        this.resolver = resolve;
      });
    }

    resolveReplay(): void {
      if (!this.resolver) throw new Error("No pending replay reply");
      this.resolver({
        content: "这条回复绑定的是旧复盘帧。",
        expression: "thinking",
        usedFallback: false,
      });
    }
  }

  const provider = new DeferredReplayProvider();
  const { database, service } = fixture(provider);
  try {
    const created = await service.createGame();
    const pending = service.replayChat({
      gameId: created.game.id,
      message: "先看初始位置。",
      frameIndex: 0,
    });
    await service.submitMove({
      gameId: created.game.id,
      move: "h2e2",
      expectedBoardVersion: 0,
    });
    provider.resolveReplay();
    await assert.rejects(
      pending,
      (error: unknown) =>
        error instanceof ServiceError &&
        error.code === "REPLAY_FRAME_CHANGED" &&
        error.statusCode === 409,
    );
  } finally {
    await service.waitForIdle();
    database.close();
  }
});

test("restart preserves the old game and creates a relationship summary", async () => {
  const { database, service } = fixture();
  try {
    const created = await service.createGame();
    await service.submitMove({
      gameId: created.game.id,
      move: "h2e2",
      expectedBoardVersion: 0,
    });
    const restarted = await service.restart({ gameId: created.game.id });
    assert.notEqual(restarted.game.id, created.game.id);
    assert.equal(database.getGame(created.game.id)?.status, "finished");
    assert.equal(database.listMemories({ kind: "game-event" }).length, 1);
    assert.equal(database.getRelationshipSummary().sharedGames, 1);
    await service.waitForIdle();
  } finally {
    database.close();
  }
});
