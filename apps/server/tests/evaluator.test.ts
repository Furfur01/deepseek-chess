import assert from "node:assert/strict";
import test from "node:test";

import { INITIAL_FEN } from "@ds-companion/game-core";

import { FairyStockfishEvaluator } from "../src/evaluator.ts";

test("real Fairy-Stockfish WASM evaluates an already-selected legal move", async (t) => {
  const evaluator = new FairyStockfishEvaluator({
    depth: 3,
    timeoutMs: 10_000,
  });
  t.after(() => evaluator.close());

  const result = await evaluator.evaluateMove(INITIAL_FEN, "h2e2");

  assert.ok(result, "the real WASM evaluator should return a result");
  assert.ok(Number.isFinite(result.evaluationDelta));
  assert.ok(result.evaluationDelta <= 0);
  assert.ok(result.tags.includes("engine-evaluated"));
});

test("illegal moves are quarantined without throwing", async (t) => {
  const evaluator = new FairyStockfishEvaluator({ timeoutMs: 10_000 });
  t.after(() => evaluator.close());

  const result = await evaluator.evaluateMove(INITIAL_FEN, "a0a9");

  assert.equal(result, null);
});

test("startup or search timeout degrades to null and remains closeable", async () => {
  const evaluator = new FairyStockfishEvaluator({ timeoutMs: 1 });

  const result = await evaluator.evaluateMove(INITIAL_FEN, "h2e2", {
    depth: 8,
    nodes: 100_000,
    timeoutMs: 1,
  });

  assert.equal(result, null);
  await assert.doesNotReject(() => evaluator.close());
});
