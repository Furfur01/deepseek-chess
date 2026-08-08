import type { Move, Square } from "./types.ts";

const FILES = "abcdefghi";

export function isInside(square: Square): boolean {
  return square.row >= 0 && square.row < 10 && square.col >= 0 && square.col < 9;
}

export function squareToIccs(square: Square): string {
  if (!isInside(square)) {
    throw new RangeError(`Square outside Xiangqi board: (${square.row}, ${square.col})`);
  }
  return `${FILES[square.col]}${9 - square.row}`;
}

export function iccsToSquare(value: string): Square {
  if (!/^[a-i][0-9]$/i.test(value)) {
    throw new Error(`Invalid ICCS square: ${value}`);
  }
  return {
    col: FILES.indexOf(value[0].toLowerCase()),
    row: 9 - Number(value[1]),
  };
}

export function moveToIccs(move: Move): string {
  return `${squareToIccs(move.from)}${squareToIccs(move.to)}`;
}

export function iccsToMove(value: string): Move {
  const normalized = value.trim().toLowerCase();
  if (!/^[a-i][0-9][a-i][0-9]$/.test(normalized)) {
    throw new Error(`Invalid ICCS move: ${value}`);
  }
  return {
    from: iccsToSquare(normalized.slice(0, 2)),
    to: iccsToSquare(normalized.slice(2, 4)),
  };
}
