export type Color = "red" | "black";
export type GamePhase = "opening" | "middle" | "end";
export type ChallengeState = "normal" | "encouraging" | "recovery";
export type Expression =
  | "ready"
  | "happy"
  | "smug"
  | "thinking"
  | "tense"
  | "hurt"
  | "comfort";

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

export interface CompanionReply {
  boardVersion: number;
  reactionToUserMove: string;
  lineAfterOwnMove?: string;
  expression: Expression;
  referencedEventIds: string[];
}

export interface ProviderConfig {
  baseUrl: string;
  model: string;
  timeoutMs: number;
}

export interface PikafishConfig {
  enabled: boolean;
  threads: number;
  hashMb: number;
  moveTimeMs: number;
  multiPv: number;
  guidePlies: number;
}

export type ProviderCredentialSource = "local-file" | "environment" | "none";

export interface ProviderCredentialStatus {
  configured: boolean;
  usableForCurrentBaseUrl: boolean;
  source: ProviderCredentialSource;
}

export interface ProviderCredentialStorePort {
  getApiKey(baseUrl: string): string | undefined;
  status(baseUrl: string): ProviderCredentialStatus;
  set(baseUrl: string, apiKey: string): Promise<void>;
  clear(): Promise<void>;
}

export interface ProviderModelCatalogPort {
  listModels(input: {
    baseUrl: string;
    apiKey: string | undefined;
    timeoutMs: number;
  }): Promise<string[]>;
}

export interface RelationshipSummary {
  familiarity: number;
  trust: number;
  sharedGames: number;
  summary: string;
  updatedAt: string;
}

export interface CoreStatus {
  state: string;
  check?: boolean;
  winner?: Color;
  [key: string]: unknown;
}

export interface CorePosition {
  fen: string;
  turn: Color;
  phase: GamePhase;
  status: CoreStatus;
  legalMoves: string[];
}

export interface CoreMoveResult extends CorePosition {
  beforeFen: string;
  afterFen: string;
  iccs: string;
  notation: string;
  tags: string[];
  givesCheck: boolean;
  captured: boolean;
}

export interface CoreSelection {
  iccs: string;
  reason: string;
  tags: string[];
  plan?: string;
}

export interface MoveEvaluation {
  evaluationDelta: number;
  tags: string[];
}

export interface PositionEvaluatorPort {
  evaluateMove(beforeFen: string, move: string): Promise<MoveEvaluation | null>;
  close?(): Promise<void> | void;
}

export interface CoreHistoryContext {
  gameId: string;
  initialFen: string;
  moveHistory: string[];
}

export interface OpeningCandidate {
  move: string;
  weight: number;
}

export interface EngineGuidanceLine {
  move: string;
  rank: number;
  scoreCp?: number;
  mate?: number;
  pv?: string[];
}

export interface PikafishWdl {
  win: number;
  draw: number;
  loss: number;
}

export interface PikafishExactLine extends EngineGuidanceLine {
  depth: number;
  seldepth?: number;
  nodes?: number;
  timeMs?: number;
  wdl: PikafishWdl;
}

export interface PikafishReplayAnalysisRequest {
  fen: string;
  initialFen: string;
  moves: string[];
  playedMove?: string;
}

export interface PikafishReplayAnalysisSnapshot {
  depth: number;
  seldepth?: number;
  nodes?: number;
  timeMs?: number;
  lines: PikafishExactLine[];
  playedLine?: PikafishExactLine;
}

export interface PikafishGuidePort {
  analyze(
    fen: string,
    config: PikafishConfig,
    signal?: AbortSignal,
  ): Promise<EngineGuidanceLine[] | null>;
  analyzeReplayFrame?(
    input: PikafishReplayAnalysisRequest,
    config: PikafishConfig,
    signal?: AbortSignal,
  ): Promise<PikafishReplayAnalysisSnapshot | null>;
  readonly status?: {
    state: string;
    available: boolean;
  };
  close?(): Promise<void> | void;
}

export interface CompanionMoveContext extends CoreHistoryContext {
  gameId: string;
  challengeState: ChallengeState;
  recoveryProgress: number;
  plan: string;
  openingCandidates?: OpeningCandidate[];
  engineGuidance?: EngineGuidanceLine[];
}

export interface GameCorePort {
  create(initialFen?: string): CorePosition;
  inspect(fen: string, history?: CoreHistoryContext): CorePosition;
  applyMove(
    fen: string,
    iccs: string,
    history?: CoreHistoryContext,
  ): CoreMoveResult;
  selectCompanionMove(
    fen: string,
    context: CompanionMoveContext,
  ): Promise<CoreSelection | null>;
}

export interface PersistedGame {
  id: string;
  status: "active" | "resigned" | "finished";
  fen: string;
  initialFen: string;
  boardVersion: number;
  userColor: Color;
  turn: Color;
  coreStatus: CoreStatus;
  outcome: Record<string, unknown> | null;
  challengeState: ChallengeState;
  affect: AffectState;
  companionPlan: string;
  undoCount: number;
  distressSignalCount: number;
  recoveryProgress: number;
  createdAt: string;
  updatedAt: string;
}

export interface GameArchiveSummary {
  id: string;
  status: PersistedGame["status"];
  userColor: Color;
  coreStatus: CoreStatus;
  outcome: Record<string, unknown> | null;
  moveCount: number;
  lastMoveNotation: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface PersistedMove {
  id: string;
  gameId: string;
  ply: number;
  boardVersion: number;
  actor: "user" | "companion";
  iccs: string;
  notation: string;
  beforeFen: string;
  afterFen: string;
  phase: GamePhase;
  tags: string[];
  evaluationDelta?: number;
  reason?: string;
  createdAt: string;
}

export interface PersistedMessage {
  id: string;
  gameId: string | null;
  role: "user" | "companion" | "system";
  kind: "chat" | "move-reaction" | "move-line" | "system";
  content: string;
  boardVersion: number | null;
  expression: Expression | null;
  stale: boolean;
  createdAt: string;
}

export interface MemoryRecord {
  id: string;
  kind: "preference" | "nickname" | "shared-joke" | "promise" | "game-event" | "note";
  content: string;
  sourceGameId: string | null;
  importance: number;
  createdAt: string;
  updatedAt: string;
}

export interface OpeningImportRecord {
  id: string;
  format: "iccs" | "pgn";
  sourceName: string;
  status: "valid" | "invalid";
  initialFen: string | null;
  moves: string[];
  error: string | null;
  createdAt: string;
}

export interface EmotionSnapshot {
  id: string;
  gameId: string;
  boardVersion: number;
  affect: AffectState;
  challengeState: ChallengeState;
  triggers: string[];
  createdAt: string;
}

export interface EventEnvelope<T = unknown> {
  sequence: number;
  boardVersion: number;
  gameId: string | null;
  type:
    | "connection.ready"
    | "game.created"
    | "game.resumed"
    | "game.restarted"
    | "game.resigned"
    | "game.undone"
    | "move.accepted"
    | "companion.thinking"
    | "companion.reply"
    | "chat.message"
    | "memory.changed"
    | "settings.changed"
    | "error";
  timestamp: string;
  payload: T;
}

export interface RoundReplyInput {
  gameId: string;
  boardVersion: number;
  userEvent: GameEvent;
  companionEvent?: GameEvent;
  companionMoveReason?: string;
  affect: AffectState;
  challengeState: ChallengeState;
  plan: string;
  recentMessages: PersistedMessage[];
  memories: MemoryRecord[];
  relationshipSummary: string;
}

export interface ChatReplyInput {
  gameId: string;
  boardVersion: number;
  message: string;
  fen: string;
  affect: AffectState;
  plan: string;
  recentMessages: PersistedMessage[];
  memories: MemoryRecord[];
  relationshipSummary: string;
}

export interface ReplayDiscussionMessage {
  role: "user" | "companion";
  content: string;
  frameIndex: number;
}

export interface ReplayVerifiedMove {
  boardVersion: number;
  actor: "user" | "companion";
  iccs: string;
  notation: string;
  beforeFen: string;
  afterFen: string;
  phase: GamePhase;
  tags: string[];
  reason?: string;
}

export interface ReplayFrameContext {
  gameId: string;
  frameIndex: number;
  totalFrames: number;
  boardVersion: number;
  fen: string;
  turn: Color;
  phase: GamePhase;
  gameStatus: PersistedGame["status"];
  positionStatus: CoreStatus;
  outcome: Record<string, unknown> | null;
  currentMove: ReplayVerifiedMove | null;
  previousMove: ReplayVerifiedMove | null;
  visibleMessages: PersistedMessage[];
}

export interface ReplayChatReplyInput {
  message: string;
  frame: ReplayFrameContext;
  /** Optional engine facts verified by the authoritative replay-analysis layer. */
  analysis?: ReplayChatAnalysisContext;
  recentDiscussion: ReplayDiscussionMessage[];
  memories: MemoryRecord[];
  relationshipSummary: string;
}

export interface ReplayChatReply {
  gameId: string;
  frameIndex: number;
  totalFrames: number;
  boardVersion: number;
  fen: string;
  turn: Color;
  content: string;
  expression: Expression;
  usedFallback: boolean;
}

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

/** Engine score normalized to Red's point of view. */
export type ReplayAnalysisScore = { cp: number } | { mate: number };

/** Win/draw/loss permille normalized to Red's point of view. */
export interface ReplayAnalysisWdl {
  win: number;
  draw: number;
  loss: number;
}

export interface ReplayAnalysisPvMove {
  iccs: string;
  notation: string;
}

export interface ReplayAnalysisLine {
  rank: number;
  move: string;
  moveNotation: string;
  score: ReplayAnalysisScore;
  wdl: ReplayAnalysisWdl;
  pv: ReplayAnalysisPvMove[];
}

export interface ReplayAnalysisPosition {
  frameIndex: number;
  turn: Color;
  depth: number | null;
  seldepth?: number;
  nodes?: number;
  timeMs?: number;
  score: ReplayAnalysisScore | null;
  wdl: ReplayAnalysisWdl | null;
  lines: ReplayAnalysisLine[];
}

export type ReplayPowerProfile = "normal" | "max";

/** A move on an ephemeral replay branch. It is never assigned a database id/version. */
export interface ReplayVariationMove {
  branchPly: number;
  side: Color;
  iccs: string;
  notation: string;
  beforeFen: string;
  afterFen: string;
  phase: GamePhase;
  tags: string[];
}

export interface ReplayVariationPosition {
  gameId: string;
  rootFrameIndex: number;
  mainlineBoardVersion: number;
  positionKey: string;
  rootFen: string;
  fen: string;
  turn: Color;
  phase: GamePhase;
  status: CoreStatus;
  legalMoves: string[];
  moves: ReplayVariationMove[];
}

export type ReplayVariationHintState =
  | "complete"
  | "terminal"
  | "degraded";

export interface ReplayVariationHint {
  gameId: string;
  rootFrameIndex: number;
  mainlineBoardVersion: number;
  positionKey: string;
  fen: string;
  turn: Color;
  powerProfile: ReplayPowerProfile;
  threadsUsed: number;
  threadsAvailable: number;
  state: ReplayVariationHintState;
  depth: number | null;
  seldepth?: number;
  nodes?: number;
  timeMs?: number;
  score: ReplayAnalysisScore | null;
  wdl: ReplayAnalysisWdl | null;
  lines: ReplayAnalysisLine[];
  reason?: "PIKAFISH_DISABLED" | "PIKAFISH_UNAVAILABLE";
}

export interface ReplayAnalyzedMove {
  frameIndex: number;
  iccs: string;
  notation: string;
  side: Color;
  lossCp?: number;
  lossExpectedPoints?: number;
  classification: ReplayMoveClassification;
  bestMove?: string;
  bestMoveNotation?: string;
}

/**
 * Read-only analysis facts that a companion reply may discuss. The revision is
 * carried for traceability, while callers bind replies to the analysis id,
 * board version, and immutable facts for the requested frame.
 */
export interface ReplayChatAnalysisContext {
  analysisId: string;
  analysisRevision: number;
  boardVersion: number;
  /** The displayed position after that frame's move; null while it is still queued. */
  currentPosition: ReplayAnalysisPosition | null;
  /** The root used to classify that move (frameIndex - 1; frame 0 uses itself). */
  decisionPosition: ReplayAnalysisPosition;
  move: ReplayAnalyzedMove | null;
}

export type ReplayAnalysisSummary = Record<
  Color,
  Record<ReplayMoveClassification, number>
>;

export interface ReplayAnalysisReport {
  gameId: string;
  analysisId: string;
  revision: number;
  boardVersion: number;
  powerProfile: "max";
  threadsUsed: number;
  threadsAvailable: number;
  state: ReplayAnalysisState;
  analyzedFrames: number;
  totalFrames: number;
  positions: ReplayAnalysisPosition[];
  moves: ReplayAnalyzedMove[];
  summary: ReplayAnalysisSummary;
  reason?:
    | "PIKAFISH_DISABLED"
    | "PIKAFISH_UNAVAILABLE"
    | "ANALYSIS_ERROR"
    | "MAINLINE_CHANGED"
    | "CANCELLED"
    | "SHUTDOWN";
}

/** Ephemeral provider output. Reasoning is never persisted or reused as context. */
export type CompanionProviderStreamEvent =
  | { type: "reasoning-delta"; delta: string }
  | { type: "content-delta"; delta: string; reset?: boolean };

export interface CompanionProviderStreamResult {
  content: string;
  expression: Expression;
  usedFallback: boolean;
  reasoningTruncated: boolean;
  upstreamComplete: boolean;
}

export type CompanionProviderStream = AsyncGenerator<
  CompanionProviderStreamEvent,
  CompanionProviderStreamResult,
  void
>;

export interface CompanionProviderPort {
  generateRoundReply(
    input: RoundReplyInput,
    config: ProviderConfig,
  ): Promise<{ reply: CompanionReply; usedFallback: boolean }>;
  generateChatReply(
    input: ChatReplyInput,
    config: ProviderConfig,
  ): Promise<{
    content: string;
    expression: Expression;
    usedFallback: boolean;
  }>;
  generateReplayChatReply(
    input: ReplayChatReplyInput,
    config: ProviderConfig,
  ): Promise<{
    content: string;
    expression: Expression;
    usedFallback: boolean;
  }>;
  streamChatReply?(
    input: ChatReplyInput,
    config: ProviderConfig,
    signal?: AbortSignal,
  ): CompanionProviderStream;
  streamReplayChatReply?(
    input: ReplayChatReplyInput,
    config: ProviderConfig,
    signal?: AbortSignal,
  ): CompanionProviderStream;
}

export const DEFAULT_AFFECT: AffectState = Object.freeze({
  joy: 0.58,
  tension: 0.2,
  confidence: 0.55,
  frustration: 0.08,
  playfulness: 0.7,
  userDistressConfidence: 0,
});

export const DEFAULT_PROVIDER_CONFIG: ProviderConfig = Object.freeze({
  baseUrl: "https://api.deepseek.com",
  model: "deepseek-v4-flash",
  timeoutMs: 1800,
});

export const DEFAULT_PIKAFISH_CONFIG: PikafishConfig = Object.freeze({
  enabled: true,
  threads: 2,
  hashMb: 128,
  moveTimeMs: 500,
  multiPv: 4,
  guidePlies: 6,
});
