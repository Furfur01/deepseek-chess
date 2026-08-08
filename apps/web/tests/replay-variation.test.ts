import { describe, expect, test } from "vitest";

import {
  INITIAL_REPLAY_VARIATION_STATE,
  reduceReplayVariation,
  replayVariationBoardHint,
  replayVariationMoveList,
  replayVariationTimeline,
  variationHintMatchesPosition,
  type ReplayVariationRoot,
} from "../src/replay-variation";
import type {
  ReplayVariationHint,
  ReplayVariationPosition,
} from "../src/types";

const root: ReplayVariationRoot = {
  sessionId: 7,
  gameId: "game-a",
  rootFrameIndex: 12,
  mainlineBoardVersion: 30,
};

function position(
  overrides: Partial<ReplayVariationPosition> = {},
): ReplayVariationPosition {
  return {
    gameId: "game-a",
    rootFrameIndex: 12,
    mainlineBoardVersion: 30,
    positionKey: "position-0",
    rootFen: "root fen",
    fen: "root fen",
    turn: "red",
    phase: "middle",
    status: { state: "active", check: false },
    legalMoves: ["a0a1"],
    moves: [],
    ...overrides,
  };
}

function hint(overrides: Partial<ReplayVariationHint> = {}): ReplayVariationHint {
  return {
    gameId: "game-a",
    rootFrameIndex: 12,
    mainlineBoardVersion: 30,
    positionKey: "position-0",
    fen: "root fen",
    turn: "red",
    powerProfile: "max",
    threadsUsed: 16,
    threadsAvailable: 16,
    state: "complete",
    depth: 22,
    score: { cp: 18 },
    wdl: { win: 410, draw: 360, loss: 230 },
    lines: [
      {
        rank: 1,
        move: "a0a1",
        moveNotation: "车九进一",
        score: { cp: 18 },
        wdl: { win: 410, draw: 360, loss: 230 },
        pv: [{ iccs: "a0a1", notation: "车九进一" }],
      },
    ],
    ...overrides,
  };
}

describe("replay variation state", () => {
  test("keeps the original mainline untouched while accepting an authoritative branch", () => {
    const mainline = ["h2e2", "h9g7"];
    const frozen = [...mainline];
    const started = reduceReplayVariation(INITIAL_REPLAY_VARIATION_STATE, {
      type: "start",
      root,
    });
    const accepted = reduceReplayVariation(started, {
      type: "position.accepted",
      position: position(),
    });

    expect(mainline).toEqual(frozen);
    expect(accepted.root).toEqual(root);
    expect(accepted.position?.moves).toEqual([]);
    expect(accepted.positionPending).toBe(false);
  });

  test("clears stale hints on a move and rejects mismatched roots or positions", () => {
    let state = reduceReplayVariation(INITIAL_REPLAY_VARIATION_STATE, {
      type: "start",
      root,
    });
    state = reduceReplayVariation(state, {
      type: "position.accepted",
      position: position(),
    });
    state = reduceReplayVariation(state, {
      type: "hint.requested",
      positionKey: "position-0",
    });
    state = reduceReplayVariation(state, {
      type: "hint.accepted",
      hint: hint(),
    });
    expect(state.hint?.positionKey).toBe("position-0");

    state = reduceReplayVariation(state, { type: "position.requested" });
    expect(state.hint).toBeNull();
    expect(state.hintPending).toBe(false);

    const wrongRoot = reduceReplayVariation(state, {
      type: "position.accepted",
      position: position({ rootFrameIndex: 13 }),
    });
    expect(wrongRoot).toBe(state);

    const next = position({
      positionKey: "position-1",
      fen: "next fen",
      turn: "black",
    });
    state = reduceReplayVariation(state, {
      type: "position.accepted",
      position: next,
    });
    const lateHint = reduceReplayVariation(state, {
      type: "hint.accepted",
      hint: hint(),
    });
    expect(lateHint).toBe(state);
    expect(variationHintMatchesPosition(hint(), next)).toBe(false);
  });

  test("maps branch records to a stable animation timeline and supports undo payloads", () => {
    const branch = position({
      positionKey: "position-2",
      fen: "after two",
      moves: [
        {
          branchPly: 1,
          side: "red",
          iccs: "a0a1",
          notation: "车九进一",
          beforeFen: "root fen",
          afterFen: "after one",
          phase: "middle",
          tags: [],
        },
        {
          branchPly: 2,
          side: "black",
          iccs: "a9a8",
          notation: "车１进１",
          beforeFen: "after one",
          afterFen: "after two",
          phase: "middle",
          tags: [],
        },
      ],
    });

    expect(replayVariationMoveList(branch)).toEqual(["a0a1", "a9a8"]);
    expect(replayVariationMoveList({ ...branch, moves: branch.moves.slice(0, -1) })).toEqual([
      "a0a1",
    ]);
    expect(replayVariationTimeline(branch)).toMatchObject([
      { id: "variation-12-1-a0a1", ply: 1, beforeFen: "root fen", afterFen: "after one" },
      { id: "variation-12-2-a9a8", ply: 2, beforeFen: "after one", afterFen: "after two" },
    ]);
  });

  test("derives a green best-move marker only from the exact current position", () => {
    const current = position();
    expect(replayVariationBoardHint(hint(), current)).toMatchObject({
      bestMove: "a0a1",
      bestFrom: "a0",
      bestTo: "a1",
      markPlayedAsError: false,
    });
    expect(
      replayVariationBoardHint(hint({ positionKey: "late" }), current),
    ).toBeNull();
    expect(
      replayVariationBoardHint(hint({ lines: [] }), current),
    ).toBeNull();
  });

  test("closing a branch restores the idle state", () => {
    const active = reduceReplayVariation(INITIAL_REPLAY_VARIATION_STATE, {
      type: "start",
      root,
    });
    expect(reduceReplayVariation(active, { type: "close" })).toEqual(
      INITIAL_REPLAY_VARIATION_STATE,
    );
  });
});
