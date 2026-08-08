import assert from "node:assert/strict";
import test from "node:test";

import { loadGameCoreAdapter } from "../src/game-core-adapter.ts";

test("production adapter replays persisted history for repetition state", async () => {
  const core = await loadGameCoreAdapter();
  const initial = core.create();
  let fen = initial.fen;
  const history: string[] = [];
  const sequence = [
    "b0a2",
    "b9a7",
    "a2b0",
    "a7b9",
    "b0a2",
    "b9a7",
    "a2b0",
    "a7b9",
  ];

  let state = "active";
  for (const move of sequence) {
    const applied = core.applyMove(fen, move, {
      gameId: "history-test",
      initialFen: initial.fen,
      moveHistory: [...history],
    });
    fen = applied.afterFen;
    history.push(move);
    state = applied.status.state;
  }

  assert.equal(state, "draw-repetition");
  assert.equal(history.length, 8);
});
