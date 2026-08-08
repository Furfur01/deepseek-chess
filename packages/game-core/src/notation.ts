import type { Color, Move, Piece, Square } from "./types.ts";

export type ReadonlyBoard = ReadonlyArray<ReadonlyArray<Piece | null>>;

const RED_NAMES: Record<Piece["type"], string> = {
  general: "帅",
  advisor: "仕",
  elephant: "相",
  horse: "马",
  rook: "车",
  cannon: "炮",
  pawn: "兵",
};

const BLACK_NAMES: Record<Piece["type"], string> = {
  general: "将",
  advisor: "士",
  elephant: "象",
  horse: "马",
  rook: "车",
  cannon: "炮",
  pawn: "卒",
};

const CHINESE_NUMERALS = ["零", "一", "二", "三", "四", "五", "六", "七", "八", "九"];

function numberFor(color: Color, value: number): string {
  return color === "red" ? CHINESE_NUMERALS[value] : String(value);
}

function fileNumber(color: Color, col: number): number {
  return color === "red" ? 9 - col : col + 1;
}

function isForward(color: Color, from: Square, to: Square): boolean {
  return color === "red" ? to.row < from.row : to.row > from.row;
}

function sameFilePeers(board: ReadonlyBoard, origin: Square, piece: Piece): Square[] {
  const peers: Square[] = [];
  for (let row = 0; row < 10; row += 1) {
    const candidate = board[row]?.[origin.col];
    if (candidate?.color === piece.color && candidate.type === piece.type) {
      peers.push({ row, col: origin.col });
    }
  }
  return peers.sort((a, b) =>
    piece.color === "red" ? a.row - b.row : b.row - a.row,
  );
}

function prefixFor(board: ReadonlyBoard, origin: Square, piece: Piece): string {
  const name = piece.color === "red" ? RED_NAMES[piece.type] : BLACK_NAMES[piece.type];
  const peers = sameFilePeers(board, origin, piece);
  if (peers.length < 2) {
    return `${name}${numberFor(piece.color, fileNumber(piece.color, origin.col))}`;
  }

  const index = peers.findIndex(
    (square) => square.row === origin.row && square.col === origin.col,
  );
  if (peers.length === 2) {
    return `${index === 0 ? "前" : "后"}${name}`;
  }
  if (peers.length === 3) {
    return `${["前", "中", "后"][index]}${name}`;
  }
  return `${name}${numberFor(piece.color, fileNumber(piece.color, origin.col))}`;
}

/**
 * Formats a verified move using common Chinese descriptive notation.
 *
 * Red file/distance numbers use Chinese numerals and black uses Arabic numerals,
 * matching the convention used by most modern score sheets.
 */
export function formatChineseMove(
  board: ReadonlyBoard,
  move: Move,
  piece: Piece,
): string {
  const prefix = prefixFor(board, move.from, piece);
  if (move.from.row === move.to.row) {
    return `${prefix}平${numberFor(piece.color, fileNumber(piece.color, move.to.col))}`;
  }

  const action = isForward(piece.color, move.from, move.to) ? "进" : "退";
  const diagonalPiece =
    piece.type === "horse" || piece.type === "advisor" || piece.type === "elephant";
  const suffix = diagonalPiece
    ? fileNumber(piece.color, move.to.col)
    : Math.abs(move.to.row - move.from.row);
  return `${prefix}${action}${numberFor(piece.color, suffix)}`;
}
