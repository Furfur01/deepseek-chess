import { describe, expect, test } from "vitest";

import {
  buildReplayFrame,
  buildReplaySnapshot,
  clampReplayIndex,
  qualitativeMoveReview,
} from "../src/replay";
import type { GameSnapshot, MoveRecord, TimelineMessage } from "../src/types";

const INITIAL_FEN =
  "rnbakabnr/9/1c5c1/p1p1p1p1p/9/9/P1P1P1P1P/1C5C1/9/RNBAKABNR w - - 0 1";
const AFTER_RED =
  "rnbakabnr/9/1c5c1/p1p1p1p1p/9/4P4/P1P3P1P/1C5C1/9/RNBAKABNR b - - 0 1";
const AFTER_BLACK =
  "rnbakabnr/9/1c5c1/p3p1p1p/2p6/4P4/P1P3P1P/1C5C1/9/RNBAKABNR w - - 0 2";

function move(
  values: Partial<MoveRecord> & Pick<MoveRecord, "ply" | "boardVersion" | "iccs">,
): MoveRecord {
  return {
    notation: values.iccs,
    side: values.boardVersion === 7 ? "red" : "black",
    beforeFen: values.boardVersion === 7 ? INITIAL_FEN : AFTER_RED,
    afterFen: values.boardVersion === 7 ? AFTER_RED : AFTER_BLACK,
    phase: "opening",
    tags: [],
    ...values,
  };
}

function message(values: Partial<TimelineMessage> & Pick<TimelineMessage, "id" | "role">) {
  return {
    text: values.id,
    createdAt: "2026-08-08T10:00:00.000Z",
    ...values,
  } satisfies TimelineMessage;
}

function game(): GameSnapshot {
  return {
    id: "game-replay",
    fen: AFTER_BLACK,
    initialFen: INITIAL_FEN,
    boardVersion: 15,
    sequence: 18,
    userColor: "red",
    turn: "red",
    status: "finished",
    legalMoves: ["a0a1"],
    lastMove: "c6c5",
    moves: [
      move({
        ply: 2,
        boardVersion: 7,
        iccs: "e3e4",
        notation: "兵五进一",
        tags: ["good-move"],
      }),
      move({
        ply: 9,
        boardVersion: 12,
        iccs: "c6c5",
        notation: "卒三进一",
        tags: ["capture"],
      }),
    ],
    messages: [
      message({
        id: "welcome",
        role: "companion",
        boardVersion: 0,
        expression: "happy",
      }),
      message({ id: "first-user", role: "user", boardVersion: 7 }),
      message({
        id: "first-reaction",
        role: "companion",
        boardVersion: 7,
        expression: "thinking",
      }),
      message({
        id: "after-undo-chat",
        role: "companion",
        boardVersion: 10,
        expression: "comfort",
      }),
      message({
        id: "last-move-reaction",
        role: "companion",
        boardVersion: 12,
        expression: "smug",
      }),
      message({
        id: "resignation",
        role: "game",
        boardVersion: 15,
      }),
      message({
        id: "resignation-comfort",
        role: "companion",
        boardVersion: 15,
        expression: "comfort",
      }),
      message({
        id: "future-message",
        role: "companion",
        boardVersion: 16,
        expression: "hurt",
      }),
      message({ id: "unbound", role: "game" }),
    ],
    affect: {
      joy: 0.6,
      tension: 0.3,
      confidence: 0.5,
      frustration: 0.1,
      playfulness: 0.7,
      userDistressConfidence: 0,
    },
    challengeState: "normal",
    expression: "comfort",
    statusText: "本局结束",
    createdAt: "2026-08-08T09:00:00.000Z",
    updatedAt: "2026-08-08T10:00:00.000Z",
  };
}

describe("replay cursor", () => {
  test("clamps invalid, fractional, and out-of-range indexes", () => {
    expect(clampReplayIndex(-2, 4)).toBe(0);
    expect(clampReplayIndex(1.9, 4)).toBe(1);
    expect(clampReplayIndex(99, 4)).toBe(4);
    expect(clampReplayIndex(Number.NaN, 4)).toBe(0);
    expect(clampReplayIndex(Number.POSITIVE_INFINITY, 4)).toBe(4);
  });

  test("uses array position instead of persisted ply numbers with gaps", () => {
    const replay = game();
    const frame = buildReplayFrame(replay, 1);

    expect(replay.moves.map((item) => item.ply)).toEqual([2, 9]);
    expect(frame.move?.iccs).toBe("e3e4");
    expect(frame.index).toBe(1);
    expect(frame.total).toBe(2);
  });
});

describe("replay frames", () => {
  test("frame zero restores the initial board and opening expression", () => {
    const frame = buildReplayFrame(game(), 0);

    expect(frame.fen).toBe(INITIAL_FEN);
    expect(frame.turn).toBe("red");
    expect(frame.boardVersion).toBe(0);
    expect(frame.lastMove).toBeUndefined();
    expect(frame.messages.map((item) => item.id)).toEqual(["welcome"]);
    expect(frame.expression).toBe("happy");
    expect(frame.review).toBeUndefined();
  });

  test("a middle frame stops at the visible move version", () => {
    const frame = buildReplayFrame(game(), 1);

    expect(frame.fen).toBe(AFTER_RED);
    expect(frame.turn).toBe("black");
    expect(frame.boardVersion).toBe(7);
    expect(frame.lastMove).toBe("e3e4");
    expect(frame.messages.map((item) => item.id)).toEqual([
      "welcome",
      "first-user",
      "first-reaction",
    ]);
    expect(frame.expression).toBe("thinking");
    expect(frame.review).toEqual({ label: "好棋", tone: "positive" });
  });

  test("the final frame includes version-gap chat and resignation but excludes the future", () => {
    const frame = buildReplayFrame(game(), 2);

    expect(frame.fen).toBe(AFTER_BLACK);
    expect(frame.turn).toBe("red");
    expect(frame.boardVersion).toBe(15);
    expect(frame.lastMove).toBe("c6c5");
    expect(frame.messages.map((item) => item.id)).toEqual([
      "welcome",
      "first-user",
      "first-reaction",
      "after-undo-chat",
      "last-move-reaction",
      "resignation",
      "resignation-comfort",
    ]);
    expect(frame.expression).toBe("comfort");
  });

  test("a terminal game without moves can still show its final non-move events", () => {
    const noMoveGame = game();
    noMoveGame.moves = [];
    noMoveGame.fen = INITIAL_FEN;
    noMoveGame.lastMove = undefined;
    noMoveGame.boardVersion = 3;
    noMoveGame.messages = [
      message({
        id: "welcome",
        role: "companion",
        boardVersion: 0,
        expression: "happy",
      }),
      message({ id: "early-resignation", role: "game", boardVersion: 3 }),
      message({
        id: "future",
        role: "companion",
        boardVersion: 4,
        expression: "hurt",
      }),
    ];

    const frame = buildReplayFrame(noMoveGame, 0);
    expect(frame.index).toBe(0);
    expect(frame.total).toBe(0);
    expect(frame.boardVersion).toBe(3);
    expect(frame.messages.map((item) => item.id)).toEqual([
      "welcome",
      "early-resignation",
    ]);
  });

  test("snapshot is read-only and hides future moves before the last frame", () => {
    const middle = buildReplaySnapshot(game(), 1);
    const final = buildReplaySnapshot(game(), 99);

    expect(middle.legalMoves).toEqual([]);
    expect(middle.moves.map((item) => item.iccs)).toEqual(["e3e4"]);
    expect(middle.status).toBe("playing");
    expect(middle.statusText).toContain("复盘 1/2");
    expect(final.legalMoves).toEqual([]);
    expect(final.moves).toHaveLength(2);
    expect(final.status).toBe("finished");
  });
});

describe("qualitative move review", () => {
  test("applies risk-before-quality-before-tactics priority", () => {
    expect(
      qualitativeMoveReview({ tags: ["check", "good-move", "blunder"] }),
    ).toEqual({ label: "严重失误", tone: "critical" });
    expect(qualitativeMoveReview({ tags: ["capture", "mistake"] })).toEqual({
      label: "失误",
      tone: "negative",
    });
    expect(qualitativeMoveReview({ tags: ["check", "inaccuracy"] })).toEqual({
      label: "稍欠考虑",
      tone: "warning",
    });
    expect(qualitativeMoveReview({ tags: ["capture", "good-move"] })).toEqual({
      label: "好棋",
      tone: "positive",
    });
    expect(qualitativeMoveReview({ tags: ["check", "capture"] })).toEqual({
      label: "将军",
      tone: "neutral",
    });
    expect(qualitativeMoveReview({ tags: ["capture"] })).toEqual({
      label: "吃子",
      tone: "neutral",
    });
    expect(qualitativeMoveReview({ tags: ["quiet"] })).toEqual({
      label: "稳健",
      tone: "neutral",
    });
  });

  test("never exposes a numeric engine evaluation", () => {
    const moveWithEvaluation = move({
      ply: 11,
      boardVersion: 30,
      iccs: "a0a1",
      evaluationDelta: -9876,
      tags: ["mistake"],
    });

    const review = qualitativeMoveReview(moveWithEvaluation);
    expect(review).toEqual({ label: "失误", tone: "negative" });
    expect(JSON.stringify(review)).not.toContain("9876");
    expect(JSON.stringify(review)).not.toContain("evaluation");
  });
});
