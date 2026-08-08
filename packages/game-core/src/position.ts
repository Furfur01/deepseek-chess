import {
  clonePiece,
  opposite,
  sameSquare,
  type Color,
  type GamePhase,
  type GameStatus,
  type LegalMove,
  type Move,
  type MoveRecord,
  type Piece,
  type PieceType,
  type Square,
} from "./types.ts";
import { iccsToMove, iccsToSquare, moveToIccs } from "./coordinates.ts";
import { formatChineseMove } from "./notation.ts";

export const INITIAL_FEN =
  "rheakaehr/9/1c5c1/p1p1p1p1p/9/9/P1P1P1P1P/1C5C1/9/RHEAKAEHR w - - 0 1";

type Board = Array<Array<Piece | null>>;

const FEN_TO_TYPE: Record<string, PieceType> = {
  k: "general",
  a: "advisor",
  e: "elephant",
  b: "elephant",
  h: "horse",
  n: "horse",
  r: "rook",
  c: "cannon",
  p: "pawn",
};

const TYPE_TO_FEN: Record<PieceType, string> = {
  general: "k",
  advisor: "a",
  elephant: "e",
  horse: "h",
  rook: "r",
  cannon: "c",
  pawn: "p",
};

interface ParsedFen {
  board: Board;
  turn: Color;
  halfmove: number;
  fullmove: number;
}

function blankBoard(): Board {
  return Array.from({ length: 10 }, () => Array<Piece | null>(9).fill(null));
}

function parseFen(fen: string): ParsedFen {
  const fields = fen.trim().split(/\s+/);
  if (fields.length < 2) {
    throw new Error(`Invalid Xiangqi FEN: ${fen}`);
  }
  const ranks = fields[0].split("/");
  if (ranks.length !== 10) {
    throw new Error(`Xiangqi FEN must contain 10 ranks: ${fen}`);
  }

  const board = blankBoard();
  ranks.forEach((rank, row) => {
    let col = 0;
    for (const symbol of rank) {
      if (/^[1-9]$/.test(symbol)) {
        col += Number(symbol);
        continue;
      }
      const type = FEN_TO_TYPE[symbol.toLowerCase()];
      if (!type || col >= 9) {
        throw new Error(`Invalid Xiangqi FEN rank: ${rank}`);
      }
      board[row][col] = {
        color: symbol === symbol.toUpperCase() ? "red" : "black",
        type,
      };
      col += 1;
    }
    if (col !== 9) {
      throw new Error(`Xiangqi FEN rank must contain 9 files: ${rank}`);
    }
  });

  const side = fields[1].toLowerCase();
  if (!["w", "r", "b"].includes(side)) {
    throw new Error(`Invalid Xiangqi side to move: ${fields[1]}`);
  }
  return {
    board,
    turn: side === "b" ? "black" : "red",
    halfmove: Number.isFinite(Number(fields[4])) ? Math.max(0, Number(fields[4])) : 0,
    fullmove: Number.isFinite(Number(fields[5])) ? Math.max(1, Number(fields[5])) : 1,
  };
}

function cloneBoard(board: Board): Board {
  return board.map((rank) => rank.map(clonePiece));
}

function encodeBoard(board: Board): string {
  return board
    .map((rank) => {
      let empty = 0;
      let encoded = "";
      for (const piece of rank) {
        if (!piece) {
          empty += 1;
          continue;
        }
        if (empty > 0) {
          encoded += String(empty);
          empty = 0;
        }
        const symbol = TYPE_TO_FEN[piece.type];
        encoded += piece.color === "red" ? symbol.toUpperCase() : symbol;
      }
      if (empty > 0) {
        encoded += String(empty);
      }
      return encoded;
    })
    .join("/");
}

function inPalace(color: Color, square: Square): boolean {
  const validRows = color === "red"
    ? square.row >= 7 && square.row <= 9
    : square.row >= 0 && square.row <= 2;
  return validRows && square.col >= 3 && square.col <= 5;
}

function crossedRiver(color: Color, square: Square): boolean {
  return color === "red" ? square.row <= 4 : square.row >= 5;
}

function countBetween(board: Board, from: Square, to: Square): number {
  if (from.row !== to.row && from.col !== to.col) {
    return -1;
  }
  const rowStep = Math.sign(to.row - from.row);
  const colStep = Math.sign(to.col - from.col);
  let row = from.row + rowStep;
  let col = from.col + colStep;
  let count = 0;
  while (row !== to.row || col !== to.col) {
    if (board[row][col]) {
      count += 1;
    }
    row += rowStep;
    col += colStep;
  }
  return count;
}

function findGeneral(board: Board, color: Color): Square | null {
  for (let row = 0; row < 10; row += 1) {
    for (let col = 0; col < 9; col += 1) {
      const piece = board[row][col];
      if (piece?.color === color && piece.type === "general") {
        return { row, col };
      }
    }
  }
  return null;
}

function pieceAttacksSquare(
  board: Board,
  from: Square,
  piece: Piece,
  target: Square,
): boolean {
  const dr = target.row - from.row;
  const dc = target.col - from.col;
  const absRow = Math.abs(dr);
  const absCol = Math.abs(dc);

  switch (piece.type) {
    case "general": {
      if (absRow + absCol === 1) {
        return true;
      }
      const targetPiece = board[target.row][target.col];
      return (
        dc === 0 &&
        targetPiece?.type === "general" &&
        targetPiece.color !== piece.color &&
        countBetween(board, from, target) === 0
      );
    }
    case "advisor":
      return absRow === 1 && absCol === 1 && inPalace(piece.color, target);
    case "elephant": {
      if (absRow !== 2 || absCol !== 2) {
        return false;
      }
      const onOwnSide = piece.color === "red" ? target.row >= 5 : target.row <= 4;
      return onOwnSide && !board[from.row + dr / 2][from.col + dc / 2];
    }
    case "horse": {
      if (!((absRow === 2 && absCol === 1) || (absRow === 1 && absCol === 2))) {
        return false;
      }
      const leg =
        absRow === 2
          ? { row: from.row + Math.sign(dr), col: from.col }
          : { row: from.row, col: from.col + Math.sign(dc) };
      return !board[leg.row][leg.col];
    }
    case "rook":
      return (dr === 0 || dc === 0) && countBetween(board, from, target) === 0;
    case "cannon":
      return (dr === 0 || dc === 0) && countBetween(board, from, target) === 1;
    case "pawn": {
      const forward = piece.color === "red" ? -1 : 1;
      if (dr === forward && dc === 0) {
        return true;
      }
      return crossedRiver(piece.color, from) && dr === 0 && absCol === 1;
    }
  }
}

function isSquareAttacked(board: Board, target: Square, byColor: Color): boolean {
  for (let row = 0; row < 10; row += 1) {
    for (let col = 0; col < 9; col += 1) {
      const piece = board[row][col];
      if (
        piece?.color === byColor &&
        pieceAttacksSquare(board, { row, col }, piece, target)
      ) {
        return true;
      }
    }
  }
  return false;
}

function pushIfAvailable(
  board: Board,
  piece: Piece,
  target: Square,
  output: Square[],
): void {
  if (
    target.row < 0 ||
    target.row >= 10 ||
    target.col < 0 ||
    target.col >= 9 ||
    board[target.row][target.col]?.color === piece.color
  ) {
    return;
  }
  output.push(target);
}

function rayDestinations(
  board: Board,
  from: Square,
  piece: Piece,
  cannon: boolean,
): Square[] {
  const result: Square[] = [];
  const directions = [
    [-1, 0],
    [1, 0],
    [0, -1],
    [0, 1],
  ];
  for (const [dr, dc] of directions) {
    let row = from.row + dr;
    let col = from.col + dc;
    let screenSeen = false;
    while (row >= 0 && row < 10 && col >= 0 && col < 9) {
      const occupant = board[row][col];
      if (!cannon) {
        if (!occupant) {
          result.push({ row, col });
        } else {
          if (occupant.color !== piece.color) {
            result.push({ row, col });
          }
          break;
        }
      } else if (!screenSeen) {
        if (!occupant) {
          result.push({ row, col });
        } else {
          screenSeen = true;
        }
      } else if (occupant) {
        if (occupant.color !== piece.color) {
          result.push({ row, col });
        }
        break;
      }
      row += dr;
      col += dc;
    }
  }
  return result;
}

function pseudoDestinations(board: Board, from: Square, piece: Piece): Square[] {
  const result: Square[] = [];
  switch (piece.type) {
    case "general": {
      for (const [dr, dc] of [
        [-1, 0],
        [1, 0],
        [0, -1],
        [0, 1],
      ]) {
        const target = { row: from.row + dr, col: from.col + dc };
        if (inPalace(piece.color, target)) {
          pushIfAvailable(board, piece, target, result);
        }
      }
      for (const direction of [-1, 1]) {
        let row = from.row + direction;
        while (row >= 0 && row < 10) {
          const occupant = board[row][from.col];
          if (occupant) {
            if (occupant.color !== piece.color && occupant.type === "general") {
              result.push({ row, col: from.col });
            }
            break;
          }
          row += direction;
        }
      }
      return result;
    }
    case "advisor":
      for (const [dr, dc] of [
        [-1, -1],
        [-1, 1],
        [1, -1],
        [1, 1],
      ]) {
        const target = { row: from.row + dr, col: from.col + dc };
        if (inPalace(piece.color, target)) {
          pushIfAvailable(board, piece, target, result);
        }
      }
      return result;
    case "elephant":
      for (const [dr, dc] of [
        [-2, -2],
        [-2, 2],
        [2, -2],
        [2, 2],
      ]) {
        const target = { row: from.row + dr, col: from.col + dc };
        const onOwnSide = piece.color === "red" ? target.row >= 5 : target.row <= 4;
        if (
          target.row >= 0 &&
          target.row < 10 &&
          target.col >= 0 &&
          target.col < 9 &&
          onOwnSide &&
          !board[from.row + dr / 2][from.col + dc / 2]
        ) {
          pushIfAvailable(board, piece, target, result);
        }
      }
      return result;
    case "horse":
      for (const [dr, dc, lr, lc] of [
        [-2, -1, -1, 0],
        [-2, 1, -1, 0],
        [2, -1, 1, 0],
        [2, 1, 1, 0],
        [-1, -2, 0, -1],
        [1, -2, 0, -1],
        [-1, 2, 0, 1],
        [1, 2, 0, 1],
      ]) {
        if (!board[from.row + lr]?.[from.col + lc]) {
          pushIfAvailable(
            board,
            piece,
            { row: from.row + dr, col: from.col + dc },
            result,
          );
        }
      }
      return result;
    case "rook":
      return rayDestinations(board, from, piece, false);
    case "cannon":
      return rayDestinations(board, from, piece, true);
    case "pawn": {
      const forward = piece.color === "red" ? -1 : 1;
      pushIfAvailable(
        board,
        piece,
        { row: from.row + forward, col: from.col },
        result,
      );
      if (crossedRiver(piece.color, from)) {
        pushIfAvailable(board, piece, { row: from.row, col: from.col - 1 }, result);
        pushIfAvailable(board, piece, { row: from.row, col: from.col + 1 }, result);
      }
      return result;
    }
  }
}

function positionKey(fen: string): string {
  return fen.split(/\s+/).slice(0, 2).join(" ");
}

function parseMoveInput(move: string | Move): Move {
  return typeof move === "string" ? iccsToMove(move) : move;
}

/**
 * Authoritative mutable Xiangqi position.
 *
 * All public moves are filtered for self-check (including the flying-generals
 * rule). The class intentionally contains no UI or network state.
 */
export class XiangqiGame {
  #board: Board;
  #turn: Color;
  #halfmove: number;
  #fullmove: number;
  #history: MoveRecord[];
  #repetitions: Map<string, number>;

  constructor(fen = INITIAL_FEN) {
    const parsed = parseFen(fen);
    this.#board = parsed.board;
    this.#turn = parsed.turn;
    this.#halfmove = parsed.halfmove;
    this.#fullmove = parsed.fullmove;
    this.#history = [];
    this.#repetitions = new Map([[positionKey(this.fen()), 1]]);
  }

  get turn(): Color {
    return this.#turn;
  }

  get ply(): number {
    return this.#history.length;
  }

  board(): ReadonlyArray<ReadonlyArray<Piece | null>> {
    return cloneBoard(this.#board);
  }

  pieceAt(square: Square | string): Piece | null {
    const resolved = typeof square === "string" ? iccsToSquare(square) : square;
    return clonePiece(this.#board[resolved.row]?.[resolved.col] ?? null);
  }

  fen(): string {
    const side = this.#turn === "red" ? "w" : "b";
    return `${encodeBoard(this.#board)} ${side} - - ${this.#halfmove} ${this.#fullmove}`;
  }

  load(fen: string): void {
    const parsed = parseFen(fen);
    this.#board = parsed.board;
    this.#turn = parsed.turn;
    this.#halfmove = parsed.halfmove;
    this.#fullmove = parsed.fullmove;
    this.#history = [];
    this.#repetitions = new Map([[positionKey(this.fen()), 1]]);
  }

  clone(): XiangqiGame {
    return new XiangqiGame(this.fen());
  }

  history(): readonly MoveRecord[] {
    return this.#history.map((record) => ({
      ...record,
      from: { ...record.from },
      to: { ...record.to },
      piece: { ...record.piece },
      captured: record.captured ? { ...record.captured } : undefined,
    }));
  }

  legalMoves(color = this.#turn): LegalMove[] {
    const moves: LegalMove[] = [];
    for (let row = 0; row < 10; row += 1) {
      for (let col = 0; col < 9; col += 1) {
        const piece = this.#board[row][col];
        if (piece?.color !== color) {
          continue;
        }
        const from = { row, col };
        for (const to of pseudoDestinations(this.#board, from, piece)) {
          if (!this.#isLegalOnBoard({ from, to }, color)) {
            continue;
          }
          const captured = clonePiece(this.#board[to.row][to.col]);
          const notation = formatChineseMove(this.#board, { from, to }, piece);
          const givesCheck = this.#givesCheck({ from, to }, color);
          moves.push({
            from,
            to,
            iccs: moveToIccs({ from, to }),
            piece: { ...piece },
            captured: captured ?? undefined,
            givesCheck,
            notation,
          });
        }
      }
    }
    return moves;
  }

  legalMovesFrom(square: Square | string): LegalMove[] {
    const resolved = typeof square === "string" ? iccsToSquare(square) : square;
    return this.legalMoves().filter((move) => sameSquare(move.from, resolved));
  }

  isLegal(move: string | Move): boolean {
    let parsed: Move;
    try {
      parsed = parseMoveInput(move);
    } catch {
      return false;
    }
    return this.legalMoves().some(
      (candidate) =>
        sameSquare(candidate.from, parsed.from) && sameSquare(candidate.to, parsed.to),
    );
  }

  move(move: string | Move): MoveRecord | null {
    if (this.isThreefoldRepetition()) {
      return null;
    }
    let parsed: Move;
    try {
      parsed = parseMoveInput(move);
    } catch {
      return null;
    }
    const legal = this.legalMoves().find(
      (candidate) =>
        sameSquare(candidate.from, parsed.from) && sameSquare(candidate.to, parsed.to),
    );
    if (!legal) {
      return null;
    }

    const beforeFen = this.fen();
    this.#applyUnchecked(parsed);
    const afterFen = this.fen();
    const record: MoveRecord = {
      ...legal,
      beforeFen,
      afterFen,
      ply: this.#history.length + 1,
    };
    this.#history.push(record);
    const key = positionKey(afterFen);
    this.#repetitions.set(key, (this.#repetitions.get(key) ?? 0) + 1);
    return record;
  }

  undo(): MoveRecord | null {
    const record = this.#history.pop();
    if (!record) {
      return null;
    }
    const currentKey = positionKey(this.fen());
    const occurrences = this.#repetitions.get(currentKey) ?? 0;
    if (occurrences <= 1) {
      this.#repetitions.delete(currentKey);
    } else {
      this.#repetitions.set(currentKey, occurrences - 1);
    }

    const parsed = parseFen(record.beforeFen);
    this.#board = parsed.board;
    this.#turn = parsed.turn;
    this.#halfmove = parsed.halfmove;
    this.#fullmove = parsed.fullmove;
    return {
      ...record,
      from: { ...record.from },
      to: { ...record.to },
      piece: { ...record.piece },
      captured: record.captured ? { ...record.captured } : undefined,
    };
  }

  isCheck(color = this.#turn): boolean {
    const general = findGeneral(this.#board, color);
    return general ? isSquareAttacked(this.#board, general, opposite(color)) : true;
  }

  isCheckmate(color = this.#turn): boolean {
    return this.isCheck(color) && this.legalMoves(color).length === 0;
  }

  isStalemate(color = this.#turn): boolean {
    return !this.isCheck(color) && this.legalMoves(color).length === 0;
  }

  isThreefoldRepetition(): boolean {
    return (this.#repetitions.get(positionKey(this.fen())) ?? 0) >= 3;
  }

  status(): GameStatus {
    const redGeneral = findGeneral(this.#board, "red");
    const blackGeneral = findGeneral(this.#board, "black");
    if (!redGeneral) {
      return { state: "general-captured", winner: "black" };
    }
    if (!blackGeneral) {
      return { state: "general-captured", winner: "red" };
    }
    const legal = this.legalMoves();
    if (legal.length === 0) {
      return this.isCheck()
        ? { state: "checkmate", winner: opposite(this.#turn) }
        : { state: "stalemate", winner: opposite(this.#turn) };
    }
    if (this.isThreefoldRepetition()) {
      return { state: "draw-repetition" };
    }
    return { state: "active", check: this.isCheck() };
  }

  phase(): GamePhase {
    const nonPawnMaterial = this.#board
      .flat()
      .filter(
        (piece): piece is Piece =>
          Boolean(piece && piece.type !== "pawn" && piece.type !== "general"),
      ).length;
    if (this.#history.length < 18 && nonPawnMaterial >= 10) {
      return "opening";
    }
    return nonPawnMaterial <= 5 ? "end" : "middle";
  }

  #isLegalOnBoard(move: Move, color: Color): boolean {
    const moving = this.#board[move.from.row][move.from.col];
    if (!moving || moving.color !== color) {
      return false;
    }
    const captured = this.#board[move.to.row][move.to.col];
    this.#board[move.to.row][move.to.col] = moving;
    this.#board[move.from.row][move.from.col] = null;
    const ownGeneral = findGeneral(this.#board, color);
    const legal =
      Boolean(ownGeneral) &&
      (!ownGeneral || !isSquareAttacked(this.#board, ownGeneral, opposite(color)));
    this.#board[move.from.row][move.from.col] = moving;
    this.#board[move.to.row][move.to.col] = captured;
    return legal;
  }

  #givesCheck(move: Move, color: Color): boolean {
    const moving = this.#board[move.from.row][move.from.col];
    const captured = this.#board[move.to.row][move.to.col];
    this.#board[move.to.row][move.to.col] = moving;
    this.#board[move.from.row][move.from.col] = null;
    const enemyGeneral = findGeneral(this.#board, opposite(color));
    const check =
      !enemyGeneral || isSquareAttacked(this.#board, enemyGeneral, color);
    this.#board[move.from.row][move.from.col] = moving;
    this.#board[move.to.row][move.to.col] = captured;
    return check;
  }

  #applyUnchecked(move: Move): void {
    const moving = this.#board[move.from.row][move.from.col];
    const captured = this.#board[move.to.row][move.to.col];
    this.#board[move.to.row][move.to.col] = moving;
    this.#board[move.from.row][move.from.col] = null;
    this.#halfmove =
      captured || moving?.type === "pawn" ? 0 : this.#halfmove + 1;
    if (this.#turn === "black") {
      this.#fullmove += 1;
    }
    this.#turn = opposite(this.#turn);
  }
}
