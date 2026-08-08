import assert from "node:assert/strict";
import test from "node:test";

import { CompanionDatabase } from "../src/database.ts";
import { GameEventBus } from "../src/event-bus.ts";
import { CompanionService, ServiceError } from "../src/service.ts";
import type {
  EventEnvelope,
  PositionEvaluatorPort,
  ProviderConfig,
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
