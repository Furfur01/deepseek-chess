import test from "node:test";
import assert from "node:assert/strict";
import {
  INITIAL_FEN,
  XiangqiGame,
  iccsToMove,
  moveToIccs,
} from "../src/index.ts";

test("ICCS coordinates and initial FEN round-trip", () => {
  assert.equal(moveToIccs(iccsToMove("H2E2")), "h2e2");
  const game = new XiangqiGame(INITIAL_FEN);
  assert.equal(game.fen(), INITIAL_FEN);
  assert.equal(game.legalMoves().length, 44);
});

test("initial position matches the standard depth-2 perft count", () => {
  const game = new XiangqiGame();
  let nodes = 0;
  for (const first of game.legalMoves()) {
    assert.ok(game.move(first.iccs));
    nodes += game.legalMoves().length;
    assert.ok(game.undo());
  }
  assert.equal(nodes, 1920);
  assert.equal(game.fen(), INITIAL_FEN);
});

test("rook moves orthogonally and cannot jump", () => {
  const open = new XiangqiGame("4k4/9/9/9/9/9/9/9/9/R2K5 w - - 0 1");
  assert.equal(open.isLegal("a0a9"), true);
  assert.equal(open.isLegal("a0b1"), false);

  const blocked = new XiangqiGame("4k4/9/9/9/9/9/9/P8/9/R2K5 w - - 0 1");
  assert.equal(blocked.isLegal("a0a3"), false);
});

test("cannon needs exactly one screen to capture and none for a quiet move", () => {
  const game = new XiangqiGame("4k4/9/4r4/9/4P4/9/9/4C4/9/3K5 w - - 0 1");
  assert.equal(game.isLegal("e2e7"), true);
  assert.equal(game.isLegal("e2e4"), true);

  const noScreen = new XiangqiGame("4k4/9/4r4/9/9/9/9/4C4/9/3K5 w - - 0 1");
  assert.equal(noScreen.isLegal("e2e7"), false);

  const twoScreens = new XiangqiGame(
    "4k4/9/4r4/4p4/4P4/9/9/4C4/9/3K5 w - - 0 1",
  );
  assert.equal(twoScreens.isLegal("e2e7"), false);
});

test("horse leg blocking is enforced", () => {
  const free = new XiangqiGame("4k4/9/9/9/9/9/9/9/9/1H1K5 w - - 0 1");
  assert.equal(free.isLegal("b0c2"), true);
  assert.equal(free.isLegal("b0d1"), true);

  const blocked = new XiangqiGame("4k4/9/9/9/9/9/9/9/1P7/1H1K5 w - - 0 1");
  assert.equal(blocked.isLegal("b0c2"), false);
  assert.equal(blocked.isLegal("b0a2"), false);
  assert.equal(blocked.isLegal("b0d1"), true);
});

test("elephant eye and river boundary are enforced", () => {
  const free = new XiangqiGame("4k4/9/9/9/9/9/9/9/9/2E1K4 w - - 0 1");
  assert.equal(free.isLegal("c0e2"), true);

  const blocked = new XiangqiGame("4k4/9/9/9/9/9/9/9/3P5/2E1K4 w - - 0 1");
  assert.equal(blocked.isLegal("c0e2"), false);

  const atRiver = new XiangqiGame("4k4/9/9/9/9/2E6/9/9/9/3K5 w - - 0 1");
  assert.equal(atRiver.isLegal("c4e6"), false);
});

test("advisor stays inside its palace", () => {
  const game = new XiangqiGame("4k4/9/9/9/9/9/9/9/9/3AK4 w - - 0 1");
  assert.equal(game.isLegal("d0e1"), true);

  const edge = new XiangqiGame("4k4/9/9/9/9/9/9/9/3A5/4K4 w - - 0 1");
  assert.equal(edge.isLegal("d1c2"), false);
});

test("general stays in palace and flying generals are attacks", () => {
  const game = new XiangqiGame("4k4/9/9/9/9/9/9/9/9/4K4 w - - 0 1");
  assert.equal(game.isCheck("red"), true);
  assert.equal(game.isCheck("black"), true);
  assert.equal(game.isLegal("e0e9"), true);
  assert.equal(game.isLegal("e0e1"), false);
  assert.equal(game.isLegal("e0d0"), true);
  assert.equal(game.isLegal("e0f0"), true);
  assert.equal(game.isLegal("e0c0"), false);
});

test("pawn moves forward, gains sideways moves after river, never retreats", () => {
  const before = new XiangqiGame("4k4/9/9/9/9/9/4P4/9/9/3K5 w - - 0 1");
  assert.equal(before.isLegal("e3e4"), true);
  assert.equal(before.isLegal("e3d3"), false);
  assert.equal(before.isLegal("e3e2"), false);

  const after = new XiangqiGame("4k4/9/9/9/4P4/9/9/9/9/3K5 w - - 0 1");
  assert.equal(after.isLegal("e5e6"), true);
  assert.equal(after.isLegal("e5d5"), true);
  assert.equal(after.isLegal("e5f5"), true);
  assert.equal(after.isLegal("e5e4"), false);
});

test("a move exposing flying generals is illegal", () => {
  const game = new XiangqiGame("4k4/9/9/9/9/4R4/9/9/9/4K4 w - - 0 1");
  assert.equal(game.isLegal("e4d4"), false);
  assert.equal(game.isLegal("e4e5"), true);
});

test("checkmate and stalemate are losses for the side to move", () => {
  const mate = new XiangqiGame("4k4/3RRR3/9/9/9/9/9/9/9/3K5 b - - 0 1");
  assert.equal(mate.isCheck(), true);
  assert.equal(mate.isCheckmate(), true);
  assert.deepEqual(mate.status(), { state: "checkmate", winner: "red" });

  const stalemate = new XiangqiGame("4k4/3R1R3/9/9/9/9/9/9/9/3K5 b - - 0 1");
  assert.equal(stalemate.isCheck(), false);
  assert.equal(stalemate.legalMoves().length, 0);
  assert.deepEqual(stalemate.status(), { state: "stalemate", winner: "red" });
});

test("move returns Chinese notation and undo restores exact FEN", () => {
  const game = new XiangqiGame();
  const before = game.fen();
  const move = game.move("h2e2");
  assert.ok(move);
  assert.equal(move.notation, "炮二平五");
  assert.notEqual(game.fen(), before);
  const undone = game.undo();
  assert.equal(undone?.iccs, "h2e2");
  assert.equal(game.fen(), before);
  assert.equal(game.history().length, 0);
});

test("simplified threefold repetition ignores clocks and undo updates counts", () => {
  const game = new XiangqiGame();
  const cycle = ["a0a1", "a9a8", "a1a0", "a8a9"];
  for (let repetition = 0; repetition < 2; repetition += 1) {
    for (const move of cycle) {
      assert.ok(game.move(move), move);
    }
  }
  assert.equal(game.isThreefoldRepetition(), true);
  assert.deepEqual(game.status(), { state: "draw-repetition" });
  game.undo();
  assert.equal(game.isThreefoldRepetition(), false);
});

test("10,000 random half-moves never produce an illegal transition", () => {
  let game = new XiangqiGame();
  let seed = 0xdecafbad;
  const random = () => {
    seed = (Math.imul(seed, 1_664_525) + 1_013_904_223) >>> 0;
    return seed / 0x1_0000_0000;
  };

  for (let ply = 0; ply < 10_000; ply += 1) {
    if (game.status().state !== "active") {
      game = new XiangqiGame();
    }
    const legal = game.legalMoves();
    const selected = legal[Math.floor(random() * legal.length)];
    assert.ok(selected);
    assert.equal(game.isLegal(selected.iccs), true);
    assert.ok(game.move(selected.iccs));
  }
});
