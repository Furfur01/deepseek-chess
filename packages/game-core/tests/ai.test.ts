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

test("an unfamiliar first move falls back to varied sound development", () => {
  const replies = new Set<string>();
  for (let seed = 1; seed <= 80; seed += 1) {
    const game = new XiangqiGame();
    assert.ok(game.move("e3e4"));
    const player = new BoundedRationalPlayer({ random: seededRandom(seed) });
    const selection = player.selectMove(game);
    assert.ok(selection);
    assert.equal(selection.source, "opening-book");
    assert.ok(
      ["h7e7", "b7e7", "b9c7", "h9g7"].includes(selection.move.iccs),
      selection.move.iccs,
    );
    replies.add(selection.move.iccs);
  }
  assert.ok(replies.size >= 3, `expected opening variety, saw ${[...replies]}`);
});

test("bounded search rejects an obvious cannon-for-horse recapture", () => {
  const game = new XiangqiGame();
  assert.ok(game.move("e3e4"));
  const player = new BoundedRationalPlayer({ random: () => 0 });

  // Encouraging mode deliberately leaves memorized theory with this random
  // source, exercising the shallow selector rather than the opening fallback.
  const selection = player.selectMove(game, { state: "encouraging" });
  assert.ok(selection);
  assert.equal(selection.source, "bounded-search");
  assert.notEqual(selection.move.iccs, "b7b0");
  assert.notEqual(selection.move.iccs, "h7h0");
});

test("engine guidance defines a safe MultiPV pool without forcing bestmove", () => {
  const seen = new Set<string>();
  const guidance = [
    { move: "h2e2", rank: 1, scoreCp: 36, pv: ["h2e2", "h7e7"] },
    { move: "b0c2", rank: 2, scoreCp: 24, pv: ["b0c2", "b9c7"] },
    { move: "h0g2", rank: 3, scoreCp: 8, pv: ["h0g2", "h9g7"] },
    { move: "a0a1", rank: 4, scoreCp: -600, pv: ["a0a1"] },
  ] as const;

  for (let seed = 1; seed <= 160; seed += 1) {
    const game = new XiangqiGame();
    const player = new BoundedRationalPlayer({ random: seededRandom(seed) });
    const selection = player.selectMove(game, {
      state: "normal",
      engineGuidance: guidance,
    });
    assert.ok(selection);
    assert.equal(selection.source, "engine-guided");
    assert.ok(["h2e2", "b0c2", "h0g2"].includes(selection.move.iccs));
    assert.notEqual(selection.move.iccs, "a0a1");
    seen.add(selection.move.iccs);
  }

  assert.ok(seen.size >= 2, `expected personality variety, saw ${[...seen]}`);
});

test("invalid or single-line engine guidance cannot bypass the human selector", () => {
  const game = new XiangqiGame();
  const player = new BoundedRationalPlayer({ random: () => 0 });
  const selection = player.selectMove(game, {
    state: "normal",
    engineGuidance: [
      { move: "z9z8", rank: 1, scoreCp: 999 },
      { move: "h2e2", rank: 2, scoreCp: 20 },
    ],
  });

  assert.ok(selection);
  assert.equal(selection.source, "opening-book");
  assert.equal(game.isLegal(selection.move.iccs), true);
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
