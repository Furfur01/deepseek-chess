export type ThemeName = "sea" | "night" | "manga";
export type Expression = "happy" | "smug" | "thinking" | "tense" | "hurt" | "comfort";
export type ChallengeState = "normal" | "encouraging" | "recovery";

export type AffectState = {
  joy: number;
  tension: number;
  confidence: number;
  frustration: number;
  playfulness: number;
  userDistressConfidence: number;
};

export type MoveRecord = {
  id?: string;
  ply: number;
  boardVersion: number;
  iccs: string;
  notation: string;
  side: "red" | "black";
  beforeFen: string;
  afterFen: string;
  phase: "opening" | "middle" | "end";
  tags: string[];
  evaluationDelta?: number;
  reason?: string;
  createdAt?: string;
};

export type TimelineMessage = {
  id: string;
  role: "companion" | "user" | "game";
  text: string;
  expression?: Expression;
  boardVersion?: number;
  move?: string;
  pending?: boolean;
  streamProvisional?: boolean;
  reasoning?: string;
  replayDiscussion?: boolean;
  replayFrameIndex?: number;
  localFallback?: boolean;
  createdAt: string;
};

export type ReplayDiscussionTurn = {
  role: "user" | "companion";
  content: string;
  frameIndex: number;
};

export type ReplayChatReply = {
  gameId: string;
  frameIndex: number;
  totalFrames: number;
  boardVersion: number;
  fen: string;
  turn: "red" | "black";
  content: string;
  expression: Expression;
  usedFallback: boolean;
};

export type ChatStreamMode = "active" | "replay";

export type ChatStreamMeta = {
  requestId: string;
  mode: ChatStreamMode;
  gameId: string;
  boardVersion: number;
  frameIndex?: number;
  totalFrames?: number;
  userMessage?: TimelineMessage;
};

export type ChatStreamResult = {
  requestId: string;
  mode: ChatStreamMode;
  gameId: string;
  boardVersion: number;
  frameIndex?: number;
  totalFrames?: number;
  fen?: string;
  turn?: "red" | "black";
  content: string;
  reasoning: string;
  expression: Expression;
  usedFallback: boolean;
  reasoningTruncated: boolean;
  upstreamComplete: boolean;
  userMessage?: TimelineMessage;
  companionMessage?: TimelineMessage;
  legacySnapshot?: GameSnapshot;
};

export type ReplayAnalysisState =
  | "queued"
  | "running"
  | "complete"
  | "degraded"
  | "failed"
  | "stale";

export type ReplayMoveClassification =
  | "best"
  | "excellent"
  | "good"
  | "inaccuracy"
  | "mistake"
  | "blunder";

export type ReplayAnalysisScore = { cp: number } | { mate: number };

export type ReplayAnalysisWdl = {
  win: number;
  draw: number;
  loss: number;
};

export type ReplayAnalysisLine = {
  rank: number;
  move: string;
  moveNotation: string;
  score: ReplayAnalysisScore;
  wdl: ReplayAnalysisWdl;
  pv: Array<{ iccs: string; notation: string }>;
};

export type ReplayAnalysisPosition = {
  frameIndex: number;
  turn: "red" | "black";
  depth: number | null;
  seldepth?: number;
  nodes?: number;
  timeMs?: number;
  score: ReplayAnalysisScore | null;
  wdl: ReplayAnalysisWdl | null;
  lines: ReplayAnalysisLine[];
};

export type ReplayAnalyzedMove = {
  frameIndex: number;
  iccs: string;
  notation: string;
  side: "red" | "black";
  lossCp?: number;
  lossExpectedPoints?: number;
  classification: ReplayMoveClassification;
  bestMove?: string;
  bestMoveNotation?: string;
};

export type ReplayAnalysisReport = {
  gameId: string;
  analysisId: string;
  revision: number;
  boardVersion: number;
  state: ReplayAnalysisState;
  analyzedFrames: number;
  totalFrames: number;
  positions: ReplayAnalysisPosition[];
  moves: ReplayAnalyzedMove[];
  summary: Record<
    "red" | "black",
    Record<ReplayMoveClassification, number>
  >;
  powerProfile: "max";
  threadsUsed: number;
  threadsAvailable: number;
  reason?:
    | "PIKAFISH_DISABLED"
    | "PIKAFISH_UNAVAILABLE"
    | "ANALYSIS_ERROR"
    | "MAINLINE_CHANGED"
    | "CANCELLED"
    | "SHUTDOWN";
};

export type ReplayVariationPowerProfile = "max" | "normal";

export type ReplayVariationStatus = {
  state: string;
  winner?: "red" | "black";
  check?: boolean;
};

export type ReplayVariationMove = {
  branchPly: number;
  side: "red" | "black";
  iccs: string;
  notation: string;
  beforeFen: string;
  afterFen: string;
  phase: "opening" | "middle" | "end";
  tags: string[];
};

export type ReplayVariationPosition = {
  gameId: string;
  rootFrameIndex: number;
  mainlineBoardVersion: number;
  positionKey: string;
  rootFen: string;
  fen: string;
  turn: "red" | "black";
  phase: "opening" | "middle" | "end";
  status: ReplayVariationStatus;
  legalMoves: string[];
  moves: ReplayVariationMove[];
};

export type ReplayVariationHint = {
  gameId: string;
  rootFrameIndex: number;
  mainlineBoardVersion: number;
  positionKey: string;
  fen: string;
  turn: "red" | "black";
  powerProfile: ReplayVariationPowerProfile;
  threadsUsed: number;
  threadsAvailable: number;
  state: "complete" | "terminal" | "degraded";
  depth: number | null;
  seldepth?: number;
  nodes?: number;
  timeMs?: number;
  score: ReplayAnalysisScore | null;
  wdl: ReplayAnalysisWdl | null;
  lines: ReplayAnalysisLine[];
  reason?: "PIKAFISH_DISABLED" | "PIKAFISH_UNAVAILABLE";
};

export type GameSnapshot = {
  id: string;
  fen: string;
  initialFen: string;
  boardVersion: number;
  sequence: number;
  userColor: "red" | "black";
  turn: "red" | "black";
  status: "playing" | "red_won" | "black_won" | "draw" | "resigned" | "finished";
  legalMoves: string[];
  lastMove?: string;
  moves: MoveRecord[];
  messages: TimelineMessage[];
  affect: AffectState;
  challengeState: ChallengeState;
  expression: Expression;
  statusText: string;
  createdAt: string;
  updatedAt: string;
};

export type GameArchiveItem = {
  id: string;
  status: "active" | "resigned" | "finished";
  userColor: "red" | "black";
  coreStatus: {
    state: string;
    winner?: "red" | "black";
    check?: boolean;
  };
  outcome: Record<string, unknown> | null;
  moveCount: number;
  lastMoveNotation: string | null;
  createdAt: string;
  updatedAt: string;
};

export type MemoryItem = {
  id: string;
  kind: "preference" | "nickname" | "shared-joke" | "promise" | "game-event" | "note";
  content: string;
  createdAt: string;
  updatedAt: string;
};

export type ProviderCredentialStatus = {
  configured: boolean;
  usableForCurrentBaseUrl: boolean;
  source: "local-file" | "environment" | "none";
};

export type ProviderSettings = {
  baseUrl: string;
  model: string;
  timeoutMs: number;
  empathyEnabled: boolean;
  credential: ProviderCredentialStatus;
};

export type PikafishSettings = {
  enabled: boolean;
  threads: number;
  hashMb: number;
  moveTimeMs: number;
  multiPv: number;
  guidePlies: number;
};

export type PikafishStatus = {
  state: string;
  available: boolean;
};

export type ProviderModelCatalog = {
  baseUrl: string;
  models: string[];
  fetchedAt: string;
};

export type OpeningImportFormat = "iccs" | "pgn";

export type OpeningImportRecord = {
  id: string;
  format: OpeningImportFormat;
  sourceName: string;
  status: "valid" | "invalid";
  initialFen: string | null;
  moves: string[];
  error: string | null;
  createdAt: string;
};

export type OpeningImportResult = {
  total: number;
  valid: number;
  invalid: number;
  records: OpeningImportRecord[];
};

export type ServerEvent = {
  type: string;
  sequence: number;
  boardVersion: number;
  gameId?: string | null;
  payload: unknown;
};

export const START_FEN =
  "rnbakabnr/9/1c5c1/p1p1p1p1p/9/9/P1P1P1P1P/1C5C1/9/RNBAKABNR w - - 0 1";

export const EMPTY_AFFECT: AffectState = {
  joy: 0.62,
  tension: 0.2,
  confidence: 0.48,
  frustration: 0.08,
  playfulness: 0.7,
  userDistressConfidence: 0,
};

export const FALLBACK_GAME: GameSnapshot = {
  id: "offline-preview",
  fen: START_FEN,
  initialFen: START_FEN,
  boardVersion: 0,
  sequence: 0,
  userColor: "red",
  turn: "red",
  status: "playing",
  legalMoves: [],
  moves: [],
  messages: [
    {
      id: "welcome",
      role: "companion",
      text: "棋盘摆好了。你先走吧——我今天只认真一点点。",
      expression: "happy",
      boardVersion: 0,
      createdAt: new Date().toISOString(),
    },
  ],
  affect: EMPTY_AFFECT,
  challengeState: "normal",
  expression: "happy",
  statusText: "等你落子",
  createdAt: new Date().toISOString(),
  updatedAt: new Date().toISOString(),
};
