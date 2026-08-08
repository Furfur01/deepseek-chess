import type { BoardReviewHint } from "./replay-board-hint";
import type {
  MoveRecord,
  ReplayVariationHint,
  ReplayVariationPosition,
} from "./types";

const ICCS_MOVE = /^[a-i][0-9][a-i][0-9]$/u;

export type ReplayVariationRoot = {
  sessionId: number;
  gameId: string;
  rootFrameIndex: number;
  mainlineBoardVersion: number;
};

export type ReplayVariationState = {
  root: ReplayVariationRoot | null;
  position: ReplayVariationPosition | null;
  hint: ReplayVariationHint | null;
  positionPending: boolean;
  hintPending: boolean;
  error: string | null;
};

export type ReplayVariationAction =
  | { type: "start"; root: ReplayVariationRoot }
  | { type: "position.requested" }
  | { type: "position.accepted"; position: ReplayVariationPosition }
  | { type: "position.failed"; message: string }
  | { type: "hint.requested"; positionKey: string }
  | { type: "hint.accepted"; hint: ReplayVariationHint }
  | { type: "hint.failed"; positionKey: string; message: string }
  | { type: "close" };

export const INITIAL_REPLAY_VARIATION_STATE: ReplayVariationState = {
  root: null,
  position: null,
  hint: null,
  positionPending: false,
  hintPending: false,
  error: null,
};

export function variationPositionMatchesRoot(
  position: ReplayVariationPosition,
  root: ReplayVariationRoot | null,
) {
  return Boolean(
    root &&
      position.gameId === root.gameId &&
      position.rootFrameIndex === root.rootFrameIndex &&
      position.mainlineBoardVersion === root.mainlineBoardVersion,
  );
}

export function variationHintMatchesPosition(
  hint: ReplayVariationHint,
  position: ReplayVariationPosition | null,
) {
  return Boolean(
    position &&
      hint.gameId === position.gameId &&
      hint.rootFrameIndex === position.rootFrameIndex &&
      hint.mainlineBoardVersion === position.mainlineBoardVersion &&
      hint.positionKey === position.positionKey &&
      hint.fen === position.fen &&
      hint.turn === position.turn,
  );
}

export function reduceReplayVariation(
  state: ReplayVariationState,
  action: ReplayVariationAction,
): ReplayVariationState {
  if (action.type === "close") return INITIAL_REPLAY_VARIATION_STATE;
  if (action.type === "start") {
    return {
      root: action.root,
      position: null,
      hint: null,
      positionPending: true,
      hintPending: false,
      error: null,
    };
  }
  if (!state.root) return state;

  if (action.type === "position.requested") {
    return {
      ...state,
      positionPending: true,
      hintPending: false,
      hint: null,
      error: null,
    };
  }
  if (action.type === "position.accepted") {
    if (!variationPositionMatchesRoot(action.position, state.root)) return state;
    return {
      ...state,
      position: action.position,
      hint: null,
      positionPending: false,
      hintPending: false,
      error: null,
    };
  }
  if (action.type === "position.failed") {
    return {
      ...state,
      positionPending: false,
      error: action.message,
    };
  }
  if (action.type === "hint.requested") {
    if (state.position?.positionKey !== action.positionKey) return state;
    return {
      ...state,
      hint: null,
      hintPending: true,
      error: null,
    };
  }
  if (action.type === "hint.accepted") {
    if (!variationHintMatchesPosition(action.hint, state.position)) return state;
    return {
      ...state,
      hint: action.hint,
      hintPending: false,
      error: null,
    };
  }
  if (state.position?.positionKey !== action.positionKey) return state;
  return {
    ...state,
    hint: null,
    hintPending: false,
    error: action.message,
  };
}

export function replayVariationMoveList(position: ReplayVariationPosition | null) {
  return position?.moves.map((move) => move.iccs) ?? [];
}

export function replayVariationTimeline(
  position: ReplayVariationPosition | null,
): MoveRecord[] {
  if (!position) return [];
  return position.moves.map((move) => ({
    id: `variation-${position.rootFrameIndex}-${move.branchPly}-${move.iccs}`,
    ply: move.branchPly,
    boardVersion: position.mainlineBoardVersion + move.branchPly,
    iccs: move.iccs,
    notation: move.notation,
    side: move.side,
    beforeFen: move.beforeFen,
    afterFen: move.afterFen,
    phase: move.phase,
    tags: [...move.tags],
  }));
}

export function replayVariationBoardHint(
  hint: ReplayVariationHint | null,
  position: ReplayVariationPosition | null,
): BoardReviewHint | null {
  if (!hint || !variationHintMatchesPosition(hint, position)) return null;
  const bestMove = hint.lines.find((line) => line.rank === 1)?.move;
  if (!bestMove || !ICCS_MOVE.test(bestMove) || bestMove.slice(0, 2) === bestMove.slice(2, 4)) {
    return null;
  }
  return {
    frameIndex: position!.moves.length,
    playedMove: null,
    playedFrom: null,
    playedTo: null,
    bestMove,
    bestFrom: bestMove.slice(0, 2),
    bestTo: bestMove.slice(2, 4),
    classification: null,
    lossCp: null,
    expectedLoss: null,
    markPlayedAsError: false,
  };
}
