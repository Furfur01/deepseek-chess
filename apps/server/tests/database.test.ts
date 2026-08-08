import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { CompanionDatabase } from "../src/database.ts";
import { FakeCore } from "./helpers.ts";

test("SQLite schema persists games, moves, memories, and provider settings", () => {
  const database = new CompanionDatabase(":memory:");
  try {
    const core = new FakeCore();
    const game = database.createGame({
      position: core.create(),
      userColor: "red",
    });
    const moved = core.applyMove(game.fen, "h2e2");
    const stored = database.recordMove({
      gameId: game.id,
      expectedBoardVersion: 0,
      actor: "user",
      move: moved,
      affect: game.affect,
      challengeState: "normal",
      recoveryProgress: 0,
      companionPlan: "试探中路",
      triggers: [],
    });
    assert.equal(stored.game.boardVersion, 1);
    assert.equal(database.listMoves(game.id).length, 1);
    assert.equal(database.listMoves(game.id)[0].iccs, "h2e2");

    const memory = database.addMemory({
      kind: "nickname",
      content: "用户喜欢被叫作小棋手",
      sourceGameId: game.id,
      importance: 0.8,
    });
    assert.equal(database.getMemory(memory.id)?.content, memory.content);
    assert.equal(
      database.updateMemory(memory.id, { importance: 0.9 })?.importance,
      0.9,
    );

    const config = database.setProviderConfig({
      baseUrl: "http://127.0.0.1:11434/v1",
      model: "local-model",
      timeoutMs: 900,
    });
    assert.deepEqual(database.getProviderConfig(), config);

    const tables = database.sqlite
      .prepare(`
        SELECT name FROM sqlite_master
        WHERE type = 'table'
        ORDER BY name
      `)
      .all()
      .map((row) => String((row as { name: string }).name));
    for (const required of [
      "games",
      "moves",
      "messages",
      "emotion_snapshots",
      "memories",
      "settings",
    ]) {
      assert.ok(tables.includes(required), `missing ${required}`);
    }
  } finally {
    database.close();
  }
});

test("undo keeps boardVersion monotonic and marks old moves as undone", () => {
  const database = new CompanionDatabase(":memory:");
  try {
    const core = new FakeCore();
    let game = database.createGame({ position: core.create(), userColor: "red" });
    for (const [actor, move] of [
      ["user", "h2e2"],
      ["companion", "a0a1"],
    ] as const) {
      const result = core.applyMove(game.fen, move);
      game = database.recordMove({
        gameId: game.id,
        expectedBoardVersion: game.boardVersion,
        actor,
        move: result,
        affect: game.affect,
        challengeState: "normal",
        recoveryProgress: 0,
        companionPlan: game.companionPlan,
        triggers: [],
      }).game;
    }
    const undone = database.undoRound(game.id, 2);
    assert.equal(undone.game.boardVersion, 3);
    assert.equal(undone.game.fen, "fake:0:red");
    assert.equal(database.listMoves(game.id).length, 0);
    assert.equal(database.listMoves(game.id, true).length, 2);
  } finally {
    database.close();
  }
});

test("message history hides undone move versions but keeps later chat and resignation", () => {
  const database = new CompanionDatabase(":memory:");
  try {
    const core = new FakeCore();
    let game = database.createGame({ position: core.create(), userColor: "red" });
    for (const [actor, move] of [
      ["user", "h2e2"],
      ["companion", "a0a1"],
    ] as const) {
      game = database.recordMove({
        gameId: game.id,
        expectedBoardVersion: game.boardVersion,
        actor,
        move: core.applyMove(game.fen, move),
        affect: game.affect,
        challengeState: game.challengeState,
        recoveryProgress: game.recoveryProgress,
        companionPlan: game.companionPlan,
        triggers: [],
      }).game;
    }
    database.addMessage({
      gameId: game.id,
      role: "companion",
      kind: "move-reaction",
      content: "旧分支第一手反应",
      boardVersion: 1,
      expression: "thinking",
    });
    database.addMessage({
      gameId: game.id,
      role: "companion",
      kind: "move-line",
      content: "旧分支第二手台词",
      boardVersion: 2,
      expression: "smug",
    });

    game = database.undoRound(game.id, game.boardVersion).game;
    database.addMessage({
      gameId: game.id,
      role: "user",
      kind: "chat",
      content: "撤销以后继续聊",
      boardVersion: game.boardVersion,
    });
    game = database.resignGame(game.id, game.boardVersion);
    database.addMessage({
      gameId: game.id,
      role: "companion",
      kind: "system",
      content: "认输后的安慰",
      boardVersion: game.boardVersion,
      expression: "comfort",
    });

    assert.deepEqual(
      database
        .listMessages(game.id)
        .map((message) => message.content)
        .sort(),
      ["撤销以后继续聊", "认输后的安慰"].sort(),
    );
    assert.deepEqual(
      database
        .listMessagesThroughVersion(game.id, 3)
        .map((message) => message.content),
      ["撤销以后继续聊"],
    );
    const storedCount = database.sqlite
      .prepare("SELECT COUNT(*) AS count FROM messages WHERE game_id = ?")
      .get(game.id) as { count: number };
    assert.equal(Number(storedCount.count), 4);
  } finally {
    database.close();
  }
});

test("frame-scoped message lookup filters the version before applying its limit", () => {
  const database = new CompanionDatabase(":memory:");
  try {
    const game = database.createGame({
      position: new FakeCore().create(),
      userColor: "red",
    });
    database.addMessage({
      gameId: game.id,
      role: "companion",
      kind: "chat",
      content: "初始帧可见",
      boardVersion: 0,
    });
    for (let index = 0; index < 205; index += 1) {
      database.addMessage({
        gameId: game.id,
        role: "user",
        kind: "chat",
        content: `未来消息 ${index}`,
        boardVersion: 9,
      });
    }
    assert.deepEqual(
      database
        .listMessagesThroughVersion(game.id, 0, 12)
        .map((message) => message.content),
      ["初始帧可见"],
    );
  } finally {
    database.close();
  }
});

test("game archives are sorted newest-first and ignore undone branches", () => {
  const database = new CompanionDatabase(":memory:");
  try {
    const core = new FakeCore();
    let older = database.createGame({
      id: "older-game",
      position: core.create(),
      userColor: "red",
    });
    for (const [actor, move] of [
      ["user", "h2e2"],
      ["companion", "a0a1"],
    ] as const) {
      older = database.recordMove({
        gameId: older.id,
        expectedBoardVersion: older.boardVersion,
        actor,
        move: core.applyMove(older.fen, move),
        affect: older.affect,
        challengeState: older.challengeState,
        recoveryProgress: older.recoveryProgress,
        companionPlan: older.companionPlan,
        triggers: [],
      }).game;
    }

    older = database.undoRound(older.id, older.boardVersion).game;
    const activeBranchMove = {
      ...core.applyMove(older.fen, "h2e2"),
      notation: "新分支着法",
    };
    database.recordMove({
      gameId: older.id,
      expectedBoardVersion: older.boardVersion,
      actor: "user",
      move: activeBranchMove,
      affect: older.affect,
      challengeState: older.challengeState,
      recoveryProgress: older.recoveryProgress,
      companionPlan: older.companionPlan,
      triggers: [],
    });

    database.createGame({
      id: "newer-game",
      position: core.create(),
      userColor: "black",
    });
    database.sqlite
      .prepare("UPDATE games SET created_at = ? WHERE id = ?")
      .run("2026-08-07T00:00:00.000Z", "older-game");
    database.sqlite
      .prepare("UPDATE games SET created_at = ? WHERE id = ?")
      .run("2026-08-08T00:00:00.000Z", "newer-game");

    const archives = database.listGames(50);
    assert.deepEqual(
      archives.map((game) => game.id),
      ["newer-game", "older-game"],
    );
    assert.equal(archives[0].moveCount, 0);
    assert.equal(archives[0].lastMoveNotation, null);
    assert.equal(archives[0].userColor, "black");
    assert.equal(archives[1].moveCount, 1);
    assert.equal(archives[1].lastMoveNotation, "新分支着法");
  } finally {
    database.close();
  }
});

test("file-backed SQLite restores the authoritative game, chat, memory, and settings", () => {
  const directory = mkdtempSync(join(tmpdir(), "ds-companion-restart-"));
  const filename = join(directory, "companion.sqlite");
  const core = new FakeCore();
  let database: CompanionDatabase | undefined;
  try {
    database = new CompanionDatabase(filename);
    const game = database.createGame({ position: core.create(), userColor: "red" });
    const moved = core.applyMove(game.fen, "h2e2");
    database.recordMove({
      gameId: game.id,
      expectedBoardVersion: 0,
      actor: "user",
      move: moved,
      affect: game.affect,
      challengeState: "normal",
      recoveryProgress: 0,
      companionPlan: "记住中路",
      triggers: ["test-restart"],
    });
    database.addMessage({
      gameId: game.id,
      role: "companion",
      kind: "chat",
      content: "重启以后也要记得这一句。",
      boardVersion: 1,
      expression: "happy",
    });
    database.addMemory({
      kind: "promise",
      content: "共同约定：下完这一盘。",
      sourceGameId: game.id,
      importance: 0.9,
    });
    database.setProviderConfig({
      baseUrl: "http://127.0.0.1:11434/v1",
      model: "restart-model",
      timeoutMs: 1200,
    });
    database.close();
    database = undefined;

    const reopened = new CompanionDatabase(filename);
    database = reopened;
    assert.equal(reopened.getLatestGame()?.id, game.id);
    assert.equal(reopened.getLatestGame()?.boardVersion, 1);
    assert.equal(reopened.listMoves(game.id)[0]?.iccs, "h2e2");
    assert.equal(reopened.listMessages(game.id)[0]?.content, "重启以后也要记得这一句。");
    assert.equal(reopened.listMemories()[0]?.kind, "promise");
    assert.equal(reopened.getProviderConfig().model, "restart-model");
  } finally {
    database?.close();
    rmSync(directory, { recursive: true, force: true });
  }
});
