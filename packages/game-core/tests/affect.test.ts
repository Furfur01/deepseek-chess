import test from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_AFFECT_STATE,
  DEFAULT_CHALLENGE_TRACKER,
  detectUserDistress,
  reduceAffect,
  reduceChallenge,
} from "../src/index.ts";

test("one vague negative phrase does not trigger hidden assistance", () => {
  const signal = detectUserDistress("这一步有点难");
  assert.ok(signal.confidence < 0.58);
  const tracker = reduceChallenge(DEFAULT_CHALLENGE_TRACKER, signal);
  assert.equal(tracker.state, "normal");
});

test("explicit distress enters encouraging then smoothly recovers", () => {
  const signal = detectUserDistress("我真的不想下了，怎么总是输");
  assert.ok(signal.confidence >= 0.72);
  let tracker = reduceChallenge(DEFAULT_CHALLENGE_TRACKER, signal);
  assert.equal(tracker.state, "encouraging");

  const calm = detectUserDistress("这盘慢慢来");
  tracker = reduceChallenge(tracker, calm);
  tracker = reduceChallenge(tracker, calm);
  tracker = reduceChallenge(tracker, calm);
  assert.equal(tracker.state, "recovery");

  tracker = reduceChallenge(tracker, calm);
  tracker = reduceChallenge(tracker, calm);
  tracker = reduceChallenge(tracker, calm);
  tracker = reduceChallenge(tracker, calm);
  assert.equal(tracker.state, "normal");
});

test("multiple behavioral signals may trigger care without explicit wording", () => {
  const signal = detectUserDistress("", {
    consecutiveLosses: 4,
    recentUndoCount: 4,
    resignedSoon: true,
  });
  assert.equal(signal.explicit, false);
  assert.ok(signal.evidence.length >= 2);
  assert.ok(signal.confidence >= 0.58);
  assert.equal(
    reduceChallenge(DEFAULT_CHALLENGE_TRACKER, signal).state,
    "encouraging",
  );
});

test("affect changes are bounded and persist across ordinary turns", () => {
  const upset = reduceAffect(DEFAULT_AFFECT_STATE, {
    type: "move",
    actor: "companion",
    tags: ["blunder", "reversal"],
    evaluationDelta: -500,
  });
  assert.ok(upset.frustration > DEFAULT_AFFECT_STATE.frustration);
  const oneQuietTurn = reduceAffect(upset, { type: "calm-turn" });
  assert.ok(oneQuietTurn.frustration > DEFAULT_AFFECT_STATE.frustration);
  for (const value of Object.values(oneQuietTurn)) {
    assert.ok(value >= 0 && value <= 1);
  }
});
