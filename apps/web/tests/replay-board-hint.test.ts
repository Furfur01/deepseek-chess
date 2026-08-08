import { describe, expect, test } from "vitest";

import type {
  AnalysisMoveView,
  ReplayAnalysisView,
} from "../src/components/ReplayAnalysisWorkbench";
import { deriveReplayBoardHint } from "../src/replay-board-hint";

function view(overrides: Partial<ReplayAnalysisView> = {}): ReplayAnalysisView {
  return {
    state: "complete",
    progress: 1,
    totalFrames: 3,
    points: [],
    positions: [
      {
        frameIndex: 0,
        turn: "red",
        scoreCp: 20,
        candidates: [
          {
            rank: 2,
            move: "h2e2",
            notation: "炮二平五",
            scoreCp: 12,
            line: [],
          },
          {
            rank: 1,
            move: "b0c2",
            notation: "马八进七",
            scoreCp: 20,
            line: [],
          },
        ],
      },
      {
        frameIndex: 1,
        turn: "black",
        scoreCp: -80,
        candidates: [
          {
            rank: 1,
            move: "b9c7",
            notation: "马８进７",
            scoreCp: -80,
            line: [],
          },
        ],
      },
    ],
    moves: [analyzedMove()],
    red: { best: 0, excellent: 0, good: 0, inaccuracy: 0, mistake: 1, blunder: 0 },
    black: { best: 0, excellent: 0, good: 0, inaccuracy: 0, mistake: 0, blunder: 0 },
    ...overrides,
  };
}

function analyzedMove(
  overrides: Partial<AnalysisMoveView> = {},
): AnalysisMoveView {
  return {
    frameIndex: 1,
    side: "red",
    playedMove: "h2h6",
    playedNotation: "炮二进四",
    bestMove: "b0c2",
    bestNotation: "马八进七",
    scoreCp: -80,
    lossCp: 160,
    expectedLoss: 0.18,
    classification: "mistake",
    candidates: [],
    ...overrides,
  };
}

describe("deriveReplayBoardHint", () => {
  test("uses the rank-one opening root at frame zero and emits only a green hint", () => {
    expect(deriveReplayBoardHint(view(), 0)).toEqual({
      frameIndex: 0,
      playedMove: null,
      playedFrom: null,
      playedTo: null,
      bestMove: "b0c2",
      bestFrom: "b0",
      bestTo: "c2",
      classification: null,
      lossCp: null,
      expectedLoss: null,
      markPlayedAsError: false,
    });
  });

  test("binds a negative verdict to the selected played move, not the next position", () => {
    const hint = deriveReplayBoardHint(view(), 1, "h2h6");

    expect(hint).toMatchObject({
      frameIndex: 1,
      playedMove: "h2h6",
      playedFrom: "h2",
      playedTo: "h6",
      bestMove: "b0c2",
      bestFrom: "b0",
      bestTo: "c2",
      classification: "mistake",
      lossCp: 160,
      expectedLoss: 0.18,
      markPlayedAsError: true,
    });
    expect(hint?.bestMove).not.toBe("b9c7");
  });

  test.each(["inaccuracy", "mistake", "blunder"] as const)(
    "marks %s as an error when the engine best move differs",
    (classification) => {
      const current = analyzedMove({ classification });
      expect(
        deriveReplayBoardHint(view({ moves: [current] }), 1, "h2h6")
          ?.markPlayedAsError,
      ).toBe(true);
    },
  );

  test.each(["best", "excellent", "good"] as const)(
    "does not mark a %s move red",
    (classification) => {
      const current = analyzedMove({ classification });
      expect(
        deriveReplayBoardHint(view({ moves: [current] }), 1, "h2h6")
          ?.markPlayedAsError,
      ).toBe(false);
    },
  );

  test("collapses an exact best-equals-played result to a green-only hint", () => {
    const current = analyzedMove({
      playedMove: "b0c2",
      bestMove: "b0c2",
      classification: "best",
      lossCp: 0,
      expectedLoss: 0,
    });

    expect(
      deriveReplayBoardHint(view({ moves: [current] }), 1, "b0c2"),
    ).toMatchObject({
      playedTo: "c2",
      bestTo: "c2",
      classification: "best",
      markPlayedAsError: false,
    });
  });

  test("accepts mate verdicts whose exact expected loss exists without lossCp", () => {
    const current = analyzedMove({
      classification: "blunder",
      lossCp: null,
      expectedLoss: 1,
    });

    expect(
      deriveReplayBoardHint(view({ moves: [current] }), 1, "h2h6"),
    ).toMatchObject({ lossCp: null, expectedLoss: 1, markPlayedAsError: true });
  });

  test("rejects missing, stale, ambiguous, or non-exact move analysis", () => {
    expect(deriveReplayBoardHint(null, 1, "h2h6")).toBeNull();
    expect(deriveReplayBoardHint(view({ state: "queued" }), 1, "h2h6")).toBeNull();
    expect(deriveReplayBoardHint(view({ state: "stale" }), 1, "h2h6")).toBeNull();
    expect(deriveReplayBoardHint(view({ moves: [] }), 1, "h2h6")).toBeNull();
    expect(
      deriveReplayBoardHint(
        view({ moves: [analyzedMove(), analyzedMove()] }),
        1,
        "h2h6",
      ),
    ).toBeNull();
    expect(
      deriveReplayBoardHint(
        view({ moves: [analyzedMove({ expectedLoss: undefined })] }),
        1,
        "h2h6",
      ),
    ).toBeNull();
  });

  test("rejects a mismatched actual move and malformed ICCS values", () => {
    expect(deriveReplayBoardHint(view(), 1, "a0a1")).toBeNull();
    expect(deriveReplayBoardHint(view(), 1, "H2H6")).toBeNull();
    expect(deriveReplayBoardHint(view(), 1, "h2h2")).toBeNull();
    expect(
      deriveReplayBoardHint(
        view({ moves: [analyzedMove({ bestMove: "not-a-move" })] }),
        1,
        "h2h6",
      ),
    ).toBeNull();
    expect(
      deriveReplayBoardHint(
        view({ moves: [analyzedMove({ playedMove: "h2h2" })] }),
        1,
        "h2h6",
      ),
    ).toBeNull();
  });

  test("requires an exact opening candidate and a valid frame boundary", () => {
    expect(deriveReplayBoardHint(view({ positions: [] }), 0)).toBeNull();
    expect(deriveReplayBoardHint(view(), 0, "h2h6")).toBeNull();
    expect(deriveReplayBoardHint(view(), -1)).toBeNull();
    expect(deriveReplayBoardHint(view(), 3)).toBeNull();
    expect(deriveReplayBoardHint(view(), 1.5, "h2h6")).toBeNull();
  });
});
