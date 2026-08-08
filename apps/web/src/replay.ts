import type {
  Expression,
  GameSnapshot,
  MoveRecord,
  TimelineMessage,
} from "./types";

export type MoveReviewTone =
  | "positive"
  | "warning"
  | "negative"
  | "critical"
  | "neutral";

export type QualitativeMoveReview = {
  label: "好棋" | "稍欠考虑" | "失误" | "严重失误" | "将军" | "吃子" | "稳健";
  tone: MoveReviewTone;
};

export type ReplayFrame = {
  index: number;
  total: number;
  fen: string;
  turn: "red" | "black";
  boardVersion: number;
  lastMove?: string;
  move?: MoveRecord;
  messages: TimelineMessage[];
  expression: Expression;
  review?: QualitativeMoveReview;
  snapshot: GameSnapshot;
};

export function clampReplayIndex(index: number, totalMoves: number): number {
  const total = Number.isFinite(totalMoves)
    ? Math.max(0, Math.trunc(totalMoves))
    : 0;

  if (Number.isNaN(index) || index === Number.NEGATIVE_INFINITY) return 0;
  if (index === Number.POSITIVE_INFINITY) return total;

  return Math.min(total, Math.max(0, Math.trunc(index)));
}

export function turnFromFen(fen: string): "red" | "black" {
  return fen.trim().split(/\s+/)[1] === "b" ? "black" : "red";
}

export function qualitativeMoveReview(
  move: Pick<MoveRecord, "tags">,
): QualitativeMoveReview;
export function qualitativeMoveReview(move: undefined): undefined;
export function qualitativeMoveReview(
  move: Pick<MoveRecord, "tags"> | undefined,
): QualitativeMoveReview | undefined;
export function qualitativeMoveReview(
  move: Pick<MoveRecord, "tags"> | undefined,
): QualitativeMoveReview | undefined {
  if (!move) return undefined;

  const tags = new Set(move.tags);

  if (tags.has("catastrophic-risk") || tags.has("blunder")) {
    return { label: "严重失误", tone: "critical" };
  }
  if (tags.has("mistake") || tags.has("high-risk")) {
    return { label: "失误", tone: "negative" };
  }
  if (tags.has("inaccuracy") || tags.has("risky")) {
    return { label: "稍欠考虑", tone: "warning" };
  }
  if (tags.has("good-move") || tags.has("engine-optimal")) {
    return { label: "好棋", tone: "positive" };
  }
  if (tags.has("check") || tags.has("checkmate")) {
    return { label: "将军", tone: "neutral" };
  }
  if (tags.has("capture") || tags.has("general-captured")) {
    return { label: "吃子", tone: "neutral" };
  }

  return { label: "稳健", tone: "neutral" };
}

function visibleMessages(game: GameSnapshot, index: number): TimelineMessage[] {
  const isFinalFrame = index === game.moves.length;
  const visibleMove = index > 0 ? game.moves[index - 1] : undefined;
  const versionBoundary = isFinalFrame
    ? game.boardVersion
    : (visibleMove?.boardVersion ?? 0);

  return game.messages.filter(
    (message) =>
      message.boardVersion !== undefined &&
      message.boardVersion >= 0 &&
      message.boardVersion <= versionBoundary,
  );
}

function expressionAtFrame(
  messages: TimelineMessage[],
  fallback: Expression,
): Expression {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message?.role === "companion" && message.expression) {
      return message.expression;
    }
  }
  return fallback;
}

export function buildReplayFrame(
  game: GameSnapshot,
  requestedIndex: number,
): ReplayFrame {
  const total = game.moves.length;
  const index = clampReplayIndex(requestedIndex, total);
  const move = index > 0 ? game.moves[index - 1] : undefined;
  const fen = move?.afterFen ?? game.initialFen;
  const messages = visibleMessages(game, index);
  const turn = turnFromFen(fen);
  const boardVersion = index === total
    ? game.boardVersion
    : (move?.boardVersion ?? 0);
  const lastMove = move?.iccs;
  const expression = expressionAtFrame(messages, game.expression);
  const review = qualitativeMoveReview(move);
  const moveSummary = move ? ` · ${move.notation}` : " · 开局位置";
  const snapshot: GameSnapshot = {
    ...game,
    fen,
    boardVersion,
    turn,
    status: index === total ? game.status : "playing",
    legalMoves: [],
    lastMove,
    moves: game.moves.slice(0, index),
    messages,
    expression,
    statusText: `复盘 ${index}/${total}${moveSummary}`,
  };

  return {
    index,
    total,
    fen,
    turn,
    boardVersion,
    lastMove,
    move,
    messages,
    expression,
    review,
    snapshot,
  };
}

export function buildReplaySnapshot(
  game: GameSnapshot,
  requestedIndex: number,
): GameSnapshot {
  return buildReplayFrame(game, requestedIndex).snapshot;
}
