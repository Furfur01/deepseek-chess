import test from "node:test";
import assert from "node:assert/strict";
import {
  BoundedRationalPlayer,
  XiangqiGame,
  type ChallengeContext,
} from "../src/index.ts";

function seededRandom(seed: number): () => number {
  let value = seed >>> 0;
  return () => {
    value = (Math.imul(value, 1_664_525) + 1_013_904_223) >>> 0;
    return value / 0x1_0000_0000;
  };
}

test("bounded player only returns currently legal moves", () => {
  const random = seededRandom(0x51a7);
  const player = new BoundedRationalPlayer({ random });
  let game = new XiangqiGame();
  let verified = 0;

  for (let attempt = 0; attempt < 180 && verified < 120; attempt += 1) {
    if (game.status().state !== "active") {
      game = new XiangqiGame();
    }
    const contexts: ChallengeContext[] = [
      { state: "normal" },
      { state: "encouraging" },
      { state: "recovery", recoveryProgress: 0.55 },
    ];
    const choice = player.selectMove(game, contexts[verified % contexts.length]);
    assert.ok(choice);
    assert.equal(game.isLegal(choice.move.iccs), true, choice.move.iccs);
    assert.ok(game.move(choice.move.iccs));
    verified += 1;
  }
  assert.equal(verified, 120);
});

test("opening book is filtered through legal moves", () => {
  const player = new BoundedRationalPlayer({ random: () => 0 });
  const game = new XiangqiGame();
  const selection = player.selectMove(game);
  assert.ok(selection);
  assert.equal(selection.source, "opening-book");
  assert.equal(game.isLegal(selection.move.iccs), true);
});

test("opening book survives stateless FEN restoration", () => {
  const first = new XiangqiGame();
  assert.ok(first.move("h2e2"));
  const restored = new XiangqiGame(first.fen());
  const player = new BoundedRationalPlayer({ random: () => 0 });
  const selection = player.selectMove(restored);
  assert.ok(selection);
  assert.equal(selection.source, "opening-book");
  assert.equal(selection.move.iccs, "h7e7");
});

test("selector does not mutate the supplied position", () => {
  const player = new BoundedRationalPlayer({ random: seededRandom(9) });
  const game = new XiangqiGame();
  game.move("h2e2");
  const before = game.fen();
  const historyLength = game.history().length;
  assert.ok(player.selectMove(game, { state: "encouraging" }));
  assert.equal(game.fen(), before);
  assert.equal(game.history().length, historyLength);
});
