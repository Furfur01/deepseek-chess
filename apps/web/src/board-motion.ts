import type { MoveRecord } from "./types";

export type BoardMotionPosition = {
  scope: string;
  mode: "play" | "replay" | "variation";
  index: number;
  fen: string;
  timeline: readonly MoveRecord[];
};

export type MotionStep = {
  key: string;
  direction: "forward" | "backward";
  /** The recorded move, always in its original forward direction. */
  move: string;
  /** The square from which the presentation ghost starts. */
  from: string;
  /** The square at which the presentation ghost lands. */
  to: string;
  fromFen: string;
  toFen: string;
};

export type MotionPlan =
  | { kind: "none" }
  | { kind: "snap"; fen: string }
  | { kind: "queue"; steps: MotionStep[] };

type ParsedFen = {
  board: Array<Array<string | null>>;
  turn: "w" | "b";
};

const ICCS_MOVE = /^[a-i][0-9][a-i][0-9]$/u;
const PIECE = /^[rnbakcphe]$/iu;
const MAX_LIVE_APPEND = 2;

function snap(position: BoardMotionPosition): MotionPlan {
  return { kind: "snap", fen: position.fen };
}

function normalizeFen(fen: string): string {
  return fen.trim().replace(/\s+/gu, " ");
}

function sameFen(left: string, right: string): boolean {
  return normalizeFen(left) === normalizeFen(right);
}

function parseFen(fen: string): ParsedFen | null {
  if (typeof fen !== "string" || fen.length === 0 || fen.length > 256) return null;
  if (/[\r\n\0]/u.test(fen)) return null;

  const fields = fen.trim().split(/\s+/u);
  const ranks = fields[0]?.split("/");
  const turn = fields[1];
  if (!ranks || ranks.length !== 10 || (turn !== "w" && turn !== "b")) return null;

  const board: Array<Array<string | null>> = [];
  for (const rank of ranks) {
    const row: Array<string | null> = [];
    for (const token of rank) {
      if (/^[1-9]$/u.test(token)) {
        const emptyCount = Number(token);
        for (let index = 0; index < emptyCount; index += 1) row.push(null);
      } else if (PIECE.test(token)) {
        row.push(token);
      } else {
        return null;
      }
    }
    if (row.length !== 9) return null;
    board.push(row);
  }

  return { board, turn };
}

function squareIndex(square: string): { row: number; col: number } | null {
  if (!/^[a-i][0-9]$/u.test(square)) return null;
  return {
    col: square.charCodeAt(0) - 97,
    row: 9 - Number(square[1]),
  };
}

function isValidRecordedMove(move: MoveRecord): boolean {
  const iccs = move.iccs.trim().toLowerCase();
  if (!ICCS_MOVE.test(iccs) || iccs.slice(0, 2) === iccs.slice(2, 4)) return false;

  const before = parseFen(move.beforeFen);
  const after = parseFen(move.afterFen);
  const from = squareIndex(iccs.slice(0, 2));
  const to = squareIndex(iccs.slice(2, 4));
  if (!before || !after || !from || !to || before.turn === after.turn) return false;

  const movingPiece = before.board[from.row]?.[from.col] ?? null;
  if (!movingPiece) return false;
  if (after.board[from.row]?.[from.col] !== null) return false;
  if (after.board[to.row]?.[to.col] !== movingPiece) return false;

  for (let row = 0; row < 10; row += 1) {
    for (let col = 0; col < 9; col += 1) {
      const isEndpoint =
        (row === from.row && col === from.col) ||
        (row === to.row && col === to.col);
      if (!isEndpoint && before.board[row]?.[col] !== after.board[row]?.[col]) {
        return false;
      }
    }
  }

  return true;
}

function sameMove(left: MoveRecord | undefined, right: MoveRecord | undefined): boolean {
  if (!left || !right) return false;
  return (
    left.boardVersion === right.boardVersion &&
    left.ply === right.ply &&
    left.iccs.trim().toLowerCase() === right.iccs.trim().toLowerCase() &&
    sameFen(left.beforeFen, right.beforeFen) &&
    sameFen(left.afterFen, right.afterFen)
  );
}

function historiesMatch(
  previous: BoardMotionPosition,
  next: BoardMotionPosition,
  count: number,
): boolean {
  if (count < 0 || previous.timeline.length < count || next.timeline.length < count) {
    return false;
  }
  for (let index = 0; index < count; index += 1) {
    if (!sameMove(previous.timeline[index], next.timeline[index])) return false;
  }
  return true;
}

function validPosition(position: BoardMotionPosition): boolean {
  return (
    position.scope.trim().length > 0 &&
    Number.isInteger(position.index) &&
    position.index >= 0 &&
    position.index <= position.timeline.length &&
    parseFen(position.fen) !== null
  );
}

function stepKey(
  scope: string,
  move: MoveRecord,
  direction: MotionStep["direction"],
): string {
  const identity = move.id?.trim() || `${move.boardVersion}:${move.ply}:${move.iccs.toLowerCase()}`;
  return `${scope}:${identity}:${direction}`;
}

function forwardStep(scope: string, move: MoveRecord): MotionStep | null {
  if (!isValidRecordedMove(move)) return null;
  const iccs = move.iccs.trim().toLowerCase();
  return {
    key: stepKey(scope, move, "forward"),
    direction: "forward",
    move: iccs,
    from: iccs.slice(0, 2),
    to: iccs.slice(2, 4),
    fromFen: move.beforeFen,
    toFen: move.afterFen,
  };
}

function backwardStep(scope: string, move: MoveRecord): MotionStep | null {
  if (!isValidRecordedMove(move)) return null;
  const iccs = move.iccs.trim().toLowerCase();
  return {
    key: stepKey(scope, move, "backward"),
    direction: "backward",
    move: iccs,
    from: iccs.slice(2, 4),
    to: iccs.slice(0, 2),
    fromFen: move.afterFen,
    toFen: move.beforeFen,
  };
}

function validChain(
  startingFen: string,
  endingFen: string,
  steps: readonly MotionStep[],
): boolean {
  if (steps.length === 0) return false;
  let cursor = startingFen;
  for (const step of steps) {
    if (!sameFen(cursor, step.fromFen)) return false;
    cursor = step.toFen;
  }
  return sameFen(cursor, endingFen) && new Set(steps.map((step) => step.key)).size === steps.length;
}

function planLive(
  previous: BoardMotionPosition,
  next: BoardMotionPosition,
): MotionPlan {
  // A live position always represents the tip of its authoritative timeline.
  if (
    previous.index !== previous.timeline.length ||
    next.index !== next.timeline.length ||
    next.index <= previous.index
  ) {
    return snap(next);
  }

  const added = next.index - previous.index;
  if (added < 1 || added > MAX_LIVE_APPEND) return snap(next);
  if (!historiesMatch(previous, next, previous.index)) return snap(next);

  const steps: MotionStep[] = [];
  for (let index = previous.index; index < next.index; index += 1) {
    const move = next.timeline[index];
    const step = move ? forwardStep(next.scope, move) : null;
    if (!step) return snap(next);
    steps.push(step);
  }

  return validChain(previous.fen, next.fen, steps)
    ? { kind: "queue", steps }
    : snap(next);
}

function planReplay(
  previous: BoardMotionPosition,
  next: BoardMotionPosition,
): MotionPlan {
  const delta = next.index - previous.index;
  if (Math.abs(delta) !== 1) return snap(next);

  const historyCount = Math.max(previous.index, next.index);
  if (!historiesMatch(previous, next, historyCount)) return snap(next);

  const moveIndex = delta > 0 ? next.index - 1 : previous.index - 1;
  const move = next.timeline[moveIndex];
  const step = move
    ? delta > 0
      ? forwardStep(next.scope, move)
      : backwardStep(next.scope, move)
    : null;
  if (!step || !validChain(previous.fen, next.fen, [step])) return snap(next);

  return { kind: "queue", steps: [step] };
}

function planVariation(
  previous: BoardMotionPosition,
  next: BoardMotionPosition,
): MotionPlan {
  const delta = next.index - previous.index;
  if (Math.abs(delta) !== 1) return snap(next);
  if (
    previous.index !== previous.timeline.length ||
    next.index !== next.timeline.length
  ) {
    return snap(next);
  }

  if (delta > 0) {
    if (!historiesMatch(previous, next, previous.index)) return snap(next);
    const move = next.timeline[next.index - 1];
    const step = move ? forwardStep(next.scope, move) : null;
    return step && validChain(previous.fen, next.fen, [step])
      ? { kind: "queue", steps: [step] }
      : snap(next);
  }

  if (!historiesMatch(previous, next, next.index)) return snap(next);
  const move = previous.timeline[previous.index - 1];
  const step = move ? backwardStep(next.scope, move) : null;
  return step && validChain(previous.fen, next.fen, [step])
    ? { kind: "queue", steps: [step] }
    : snap(next);
}

/**
 * Plans presentation-only board motion. The caller must commit the authoritative
 * game snapshot independently; a motion plan must never advance boardVersion or
 * delay a move request.
 */
export function planBoardMotion(
  previous: BoardMotionPosition | null | undefined,
  next: BoardMotionPosition,
  reducedMotion = false,
): MotionPlan {
  if (!previous) return snap(next);
  if (!validPosition(previous) || !validPosition(next)) return snap(next);
  if (previous.scope !== next.scope || previous.mode !== next.mode) return snap(next);

  if (previous.index === next.index && sameFen(previous.fen, next.fen)) {
    return { kind: "none" };
  }
  if (reducedMotion) return snap(next);

  if (next.mode === "play") return planLive(previous, next);
  if (next.mode === "variation") return planVariation(previous, next);
  return planReplay(previous, next);
}
