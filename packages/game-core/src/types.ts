export type Color = "red" | "black";

export type PieceType =
  | "general"
  | "advisor"
  | "elephant"
  | "horse"
  | "rook"
  | "cannon"
  | "pawn";

export interface Piece {
  color: Color;
  type: PieceType;
}

export interface Square {
  row: number;
  col: number;
}

export interface Move {
  from: Square;
  to: Square;
}

export interface LegalMove extends Move {
  iccs: string;
  piece: Piece;
  captured?: Piece;
  givesCheck: boolean;
  notation: string;
}

export interface MoveRecord extends LegalMove {
  beforeFen: string;
  afterFen: string;
  ply: number;
}

export type GamePhase = "opening" | "middle" | "end";

export type GameStatus =
  | { state: "active"; check: boolean }
  | { state: "checkmate"; winner: Color }
  | { state: "stalemate"; winner: Color }
  | { state: "general-captured"; winner: Color }
  | { state: "draw-repetition" };

export interface GameEvent {
  boardVersion: number;
  beforeFen: string;
  afterFen: string;
  move: string;
  phase: GamePhase;
  tags: string[];
  evaluationDelta?: number;
}

export interface AffectState {
  joy: number;
  tension: number;
  confidence: number;
  frustration: number;
  playfulness: number;
  userDistressConfidence: number;
}

export type ChallengeState = "normal" | "encouraging" | "recovery";

export interface CompanionReply {
  boardVersion: number;
  reactionToUserMove: string;
  lineAfterOwnMove?: string;
  expression: "ready" | "happy" | "smug" | "thinking" | "tense" | "hurt" | "comfort";
  referencedEventIds: string[];
}

export interface ProviderConfig {
  baseUrl: string;
  model: string;
  timeoutMs: number;
}

export function opposite(color: Color): Color {
  return color === "red" ? "black" : "red";
}

export function sameSquare(a: Square, b: Square): boolean {
  return a.row === b.row && a.col === b.col;
}

export function clonePiece(piece: Piece | null): Piece | null {
  return piece ? { ...piece } : null;
}
