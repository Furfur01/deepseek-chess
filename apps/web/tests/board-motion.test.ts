import { describe, expect, test } from "vitest";

import {
  planBoardMotion,
  type BoardMotionPosition,
  type MotionPlan,
} from "../src/board-motion";
import type { MoveRecord } from "../src/types";

const FEN_0 =
  "rnbakabnr/9/1c5c1/p1p1p1p1p/9/9/P1P1P1P1P/1C5C1/9/RNBAKABNR w - - 0 1";
const FEN_1 =
  "rnbakabnr/9/1c5c1/p1p1p1p1p/9/9/P1P1P1P1P/1C2C4/9/RNBAKABNR b - - 1 1";
const FEN_2 =
  "rnbakabnr/9/1c2c4/p1p1p1p1p/9/9/P1P1P1P1P/1C2C4/9/RNBAKABNR w - - 2 2";

function move(values: Partial<MoveRecord> = {}): MoveRecord {
  return {
    id: "move-1",
    ply: 1,
    boardVersion: 1,
    iccs: "h2e2",
    notation: "炮二平五",
    side: "red",
    beforeFen: FEN_0,
    afterFen: FEN_1,
    phase: "opening",
    tags: [],
    ...values,
  };
}

const MOVE_1 = move();
const MOVE_2 = move({
  id: "move-2",
  ply: 2,
  boardVersion: 2,
  iccs: "h7e7",
  notation: "炮８平５",
  side: "black",
  beforeFen: FEN_1,
  afterFen: FEN_2,
});

function position(values: Partial<BoardMotionPosition> = {}): BoardMotionPosition {
  return {
    scope: "live:game-a:red",
    mode: "play",
    index: 0,
    fen: FEN_0,
    timeline: [],
    ...values,
  };
}

function expectQueue(plan: MotionPlan, length: number) {
  expect(plan.kind).toBe("queue");
  if (plan.kind !== "queue") throw new Error("expected queue plan");
  expect(plan.steps).toHaveLength(length);
  return plan.steps;
}

describe("planBoardMotion", () => {
  test("snaps on first presentation and when the scope changes", () => {
    expect(planBoardMotion(null, position())).toEqual({ kind: "snap", fen: FEN_0 });

    const next = position({
      scope: "live:game-b:red",
      index: 1,
      fen: FEN_1,
      timeline: [MOVE_1],
    });
    expect(planBoardMotion(position(), next)).toEqual({ kind: "snap", fen: FEN_1 });
  });

  test("queues one live move with explicit presentation endpoints", () => {
    const plan = planBoardMotion(
      position(),
      position({ index: 1, fen: FEN_1, timeline: [MOVE_1] }),
    );
    const [step] = expectQueue(plan, 1);
    expect(step).toMatchObject({
      direction: "forward",
      move: "h2e2",
      from: "h2",
      to: "e2",
      fromFen: FEN_0,
      toFen: FEN_1,
    });
  });

  test("queues both halves when a live REST refresh adds a complete round", () => {
    const plan = planBoardMotion(
      position(),
      position({ index: 2, fen: FEN_2, timeline: [MOVE_1, MOVE_2] }),
    );
    const steps = expectQueue(plan, 2);
    expect(steps.map((step) => step.move)).toEqual(["h2e2", "h7e7"]);
    expect(steps[0]?.toFen).toBe(steps[1]?.fromFen);
    expect(new Set(steps.map((step) => step.key)).size).toBe(2);
  });

  test("does not duplicate the user move when WS arrives before the final REST refresh", () => {
    const start = position();
    const intermediate = position({ index: 1, fen: FEN_1, timeline: [MOVE_1] });
    const final = position({ index: 2, fen: FEN_2, timeline: [MOVE_1, MOVE_2] });

    const wsSteps = expectQueue(planBoardMotion(start, intermediate), 1);
    const restSteps = expectQueue(planBoardMotion(intermediate, final), 1);
    expect(wsSteps[0]?.move).toBe("h2e2");
    expect(restSteps[0]?.move).toBe("h7e7");
    expect(restSteps[0]?.key).not.toBe(wsSteps[0]?.key);
    expect(planBoardMotion(final, { ...final, timeline: [...final.timeline] })).toEqual({
      kind: "none",
    });
  });

  test("snaps rather than reversing live play for undo or restart", () => {
    const final = position({ index: 2, fen: FEN_2, timeline: [MOVE_1, MOVE_2] });
    const undone = position({ index: 1, fen: FEN_1, timeline: [MOVE_1] });
    expect(planBoardMotion(final, undone)).toEqual({ kind: "snap", fen: FEN_1 });
    expect(planBoardMotion(final, position())).toEqual({ kind: "snap", fen: FEN_0 });
  });

  test("animates replay one frame forward and backward", () => {
    const replay0 = position({
      scope: "replay:7:game-a:red",
      mode: "replay",
      timeline: [MOVE_1, MOVE_2],
    });
    const replay1 = position({
      ...replay0,
      index: 1,
      fen: FEN_1,
    });

    const [forward] = expectQueue(planBoardMotion(replay0, replay1), 1);
    expect(forward).toMatchObject({ direction: "forward", from: "h2", to: "e2" });

    const [backward] = expectQueue(planBoardMotion(replay1, replay0), 1);
    expect(backward).toMatchObject({
      direction: "backward",
      move: "h2e2",
      from: "e2",
      to: "h2",
      fromFen: FEN_1,
      toFen: FEN_0,
    });
  });

  test("snaps on a multi-frame replay seek", () => {
    const replay0 = position({
      scope: "replay:7:game-a:red",
      mode: "replay",
      timeline: [MOVE_1, MOVE_2],
    });
    const replay2 = position({ ...replay0, index: 2, fen: FEN_2 });
    expect(planBoardMotion(replay0, replay2)).toEqual({ kind: "snap", fen: FEN_2 });
  });

  test("animates a growing variation and its one-step undo", () => {
    const root = position({
      scope: "variation:4:game-a:6",
      mode: "variation",
      timeline: [],
    });
    const afterMove = position({
      ...root,
      index: 1,
      fen: FEN_1,
      timeline: [MOVE_1],
    });

    const [forward] = expectQueue(planBoardMotion(root, afterMove), 1);
    expect(forward).toMatchObject({ direction: "forward", from: "h2", to: "e2" });

    const [backward] = expectQueue(planBoardMotion(afterMove, root), 1);
    expect(backward).toMatchObject({ direction: "backward", from: "e2", to: "h2" });
  });

  test("snaps when history, FEN chain, board transition, or ICCS is invalid", () => {
    const validNext = position({ index: 1, fen: FEN_1, timeline: [MOVE_1] });

    const wrongChain = move({ beforeFen: FEN_2 });
    expect(
      planBoardMotion(position(), position({ index: 1, fen: FEN_1, timeline: [wrongChain] })),
    ).toEqual({ kind: "snap", fen: FEN_1 });

    const wrongBoardTransition = move({ iccs: "a0a1" });
    expect(
      planBoardMotion(
        position(),
        position({ index: 1, fen: FEN_1, timeline: [wrongBoardTransition] }),
      ),
    ).toEqual({ kind: "snap", fen: FEN_1 });

    const malformedIccs = move({ iccs: "z9z8" });
    expect(
      planBoardMotion(position(), position({ index: 1, fen: FEN_1, timeline: [malformedIccs] })),
    ).toEqual({ kind: "snap", fen: FEN_1 });

    expect(
      planBoardMotion(position(), { ...validNext, fen: "not-a-fen" }),
    ).toEqual({ kind: "snap", fen: "not-a-fen" });

    const changedHistory = position({
      index: 2,
      fen: FEN_2,
      timeline: [move({ id: "replacement", boardVersion: 99 }), MOVE_2],
    });
    expect(planBoardMotion(validNext, changedHistory)).toEqual({ kind: "snap", fen: FEN_2 });
  });

  test("snaps a valid transition when reduced motion is requested", () => {
    const next = position({ index: 1, fen: FEN_1, timeline: [MOVE_1] });
    expect(planBoardMotion(position(), next, true)).toEqual({ kind: "snap", fen: FEN_1 });
  });
});
