import { randomUUID } from "node:crypto";

import {
  reduceChatAffect,
  reduceMoveAffect,
  type AffectTransition,
} from "./affect.ts";
import { CompanionDatabase } from "./database.ts";
import {
  MemoryProviderCredentialStore,
  validateProviderApiKey,
} from "./credentials.ts";
import { GameEventBus } from "./event-bus.ts";
import {
  DEFAULT_PROVIDER_CONFIG,
  type AffectState,
  type ChatReplyInput,
  type Color,
  type CompanionProviderPort,
  type CompanionProviderStream,
  type CompanionProviderStreamResult,
  type CoreMoveResult,
  type EngineGuidanceLine,
  type GameCorePort,
  type GameEvent,
  type GameArchiveSummary,
  type MemoryRecord,
  type OpeningImportRecord,
  type PersistedGame,
  type PersistedMessage,
  type PersistedMove,
  type PikafishConfig,
  type PikafishGuidePort,
  type PositionEvaluatorPort,
  type ProviderCredentialStatus,
  type ProviderCredentialStorePort,
  type ProviderModelCatalogPort,
  type ProviderConfig,
  type ReplayChatReply,
  type ReplayChatAnalysisContext,
  type ReplayChatReplyInput,
  type ReplayAnalysisReport,
  type ReplayDiscussionMessage,
  type ReplayFrameContext,
  type ReplayPowerProfile,
  type ReplayVariationHint,
  type ReplayVariationPosition,
  type ReplayVerifiedMove,
  type RoundReplyInput,
} from "./types.ts";
import { validatePikafishConfig } from "./pikafish-config.ts";
import {
  ReplayAnalysisManager,
  ReplayAnalysisManagerError,
} from "./replay-analysis.ts";
import {
  MAX_REPLAY_VARIATION_PLIES,
  ReplayVariationError,
  ReplayVariationManager,
} from "./replay-variation.ts";
import {
  normalizeProviderBaseUrl,
  OpenAICompatibleModelCatalog,
  ProviderCatalogError,
  validateProviderConfig,
} from "./provider.ts";

export class ServiceError extends Error {
  readonly statusCode: number;
  readonly code: string;

  constructor(statusCode: number, code: string, message: string) {
    super(message);
    this.name = "ServiceError";
    this.statusCode = statusCode;
    this.code = code;
  }
}

const SAFE_PROVIDER_CATALOG_MESSAGES: Readonly<Record<string, string>> = {
  PROVIDER_KEY_NOT_CONFIGURED: "No credential is configured for this model service",
  PROVIDER_TIMEOUT: "The model service did not respond in time",
  PROVIDER_NETWORK_ERROR: "The model service could not be reached",
  PROVIDER_AUTH_FAILED: "The model service rejected the credential",
  PROVIDER_MODELS_NOT_FOUND: "The model service does not expose a models endpoint",
  PROVIDER_RATE_LIMITED: "The model service rate-limited model discovery",
  PROVIDER_UPSTREAM_ERROR: "The model service could not list models",
  PROVIDER_MODELS_REQUEST_FAILED: "The model service could not list models",
  PROVIDER_INVALID_RESPONSE: "The model service returned an invalid response",
};

export interface GameView {
  game: PersistedGame;
  moves: PersistedMove[];
  messages: PersistedMessage[];
  legalMoves: string[];
}

export type CompanionHttpStreamEvent =
  | {
      type: "meta";
      data: Record<string, unknown> & {
        requestId: string;
        mode: "active" | "replay";
        gameId: string;
        boardVersion: number;
      };
    }
  | {
      type: "reasoning-delta";
      data: { requestId: string; delta: string };
    }
  | {
      type: "content-delta";
      data: { requestId: string; delta: string; reset?: boolean };
    }
  | {
      type: "done";
      data: Record<string, unknown> & {
        requestId: string;
        mode: "active" | "replay";
        gameId: string;
        boardVersion: number;
        content: string;
        usedFallback: boolean;
        reasoningTruncated: boolean;
        upstreamComplete: boolean;
      };
    };

export type CompanionHttpStream = AsyncGenerator<
  CompanionHttpStreamEvent,
  void,
  void
>;

interface CompletedRound {
  game: PersistedGame;
  userMove: PersistedMove;
  companionMove: PersistedMove | null;
  userEvent: GameEvent;
  companionEvent?: GameEvent;
  companionMoveReason?: string;
}

interface RawOpeningRecord {
  sourceName: string;
  initialFen?: string;
  movetext: string;
}

const ICCS_MOVE = /^[a-i][0-9]-?[a-i][0-9][!?+#]*$/iu;
const GAME_RESULT = /^(?:1-0|0-1|1\/2-1\/2|\*)$/u;
const OPENING_PLY_LIMIT = 24;
const ROUND_REPLY_STAGE_DELAY_MS = 420;

function stripVariations(value: string): string {
  let result = value;
  let previous = "";
  while (result !== previous) {
    previous = result;
    result = result.replace(/\([^()]*\)/gu, " ");
  }
  return result;
}

function parseIccsMovetext(value: string): string[] {
  const cleaned = stripVariations(value)
    .replace(/\{[^}]*\}/gu, " ")
    .replace(/;[^\r\n]*/gu, " ")
    .replace(/#[^\r\n]*/gu, " ")
    .replace(/\$\d+/gu, " ")
    .replace(/\d+\.(?:\.\.)?/gu, " ")
    .replace(/[,，]/gu, " ");
  const moves: string[] = [];
  for (const rawToken of cleaned.split(/\s+/u)) {
    const token = rawToken.trim();
    if (!token || GAME_RESULT.test(token)) continue;
    if (!ICCS_MOVE.test(token)) {
      throw new Error(`不支持的着法记号“${token}”，请使用 ICCS 坐标`);
    }
    moves.push(token.replace(/[-!?+#]/gu, "").toLowerCase());
  }
  if (moves.length === 0) throw new Error("棋谱中没有可导入的 ICCS 着法");
  return moves;
}

function pgnHeader(chunk: string, name: string): string | undefined {
  const expression = new RegExp(
    `^\\s*\\[${name}\\s+"((?:[^"\\\\]|\\\\.)*)"\\s*\\]\\s*$`,
    "imu",
  );
  const match = expression.exec(chunk);
  return match?.[1]?.replace(/\\"/gu, '"').trim() || undefined;
}

function rawPgnRecords(content: string, sourceName: string): RawOpeningRecord[] {
  const chunks = content
    .trim()
    .split(/(?=^\s*\[Event\s+")/gimu)
    .map((chunk) => chunk.trim())
    .filter(Boolean);
  return chunks.map((chunk, index) => ({
    sourceName:
      pgnHeader(chunk, "Event") ??
      pgnHeader(chunk, "Game") ??
      `${sourceName} · 第 ${index + 1} 局`,
    ...(pgnHeader(chunk, "FEN")
      ? { initialFen: pgnHeader(chunk, "FEN") }
      : {}),
    movetext: chunk.replace(/^\s*\[[^\r\n]*\]\s*$/gmu, " "),
  }));
}

function rawIccsRecords(content: string, sourceName: string): RawOpeningRecord[] {
  const separated = content
    .trim()
    .split(/(?:\r?\n\s*\r?\n|^\s*---+\s*$)/gmu)
    .map((block) => block.trim())
    .filter(Boolean);
  const lines = content
    .trim()
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith("#") && !line.startsWith(";"));
  const blocks =
    separated.length === 1 &&
    lines.length > 1 &&
    lines.every((line) => !/^\s*(?:FEN\s*:|\[FEN\s+)/iu.test(line))
      ? lines
      : separated;
  return blocks.map((block, index) => {
    const bracketFen = pgnHeader(block, "FEN");
    const plainFen = /^\s*FEN\s*:\s*(.+)$/imu.exec(block)?.[1]?.trim();
    return {
      sourceName:
        blocks.length === 1 ? sourceName : `${sourceName} · 第 ${index + 1} 局`,
      ...((bracketFen ?? plainFen)
        ? { initialFen: bracketFen ?? plainFen }
        : {}),
      movetext: block
        .replace(/^\s*\[FEN\s+"[^\r\n]*"\]\s*$/gimu, " ")
        .replace(/^\s*FEN\s*:.+$/gimu, " "),
    };
  });
}

function toGameEvent(move: PersistedMove): GameEvent {
  return {
    boardVersion: move.boardVersion,
    beforeFen: move.beforeFen,
    afterFen: move.afterFen,
    move: move.iccs,
    phase: move.phase,
    tags: [...move.tags],
    ...(move.evaluationDelta === undefined
      ? {}
      : { evaluationDelta: move.evaluationDelta }),
  };
}

function toReplayVerifiedMove(move: PersistedMove): ReplayVerifiedMove {
  return {
    boardVersion: move.boardVersion,
    actor: move.actor,
    iccs: move.iccs,
    notation: move.notation,
    beforeFen: move.beforeFen,
    afterFen: move.afterFen,
    phase: move.phase,
    tags: [...move.tags],
    ...(move.reason ? { reason: move.reason } : {}),
  };
}

function updatePlan(
  current: string,
  move: CoreMoveResult,
  actor: "user" | "companion",
): string {
  if (move.status.state !== "active") return "这盘棋已经走到结尾";
  if (move.tags.includes("check")) {
    return actor === "user" ? "先照顾好将帅，再寻找反击" : "保持主动，但不要追得太急";
  }
  if (move.tags.includes("capture")) {
    return actor === "user" ? "稳住丢失的子力，寻找回吃" : "守住刚得到的子力优势";
  }
  if (move.phase === "opening") return "试探中路，同时观察你的开局习惯";
  if (move.phase === "end") return "简化局面，留意远端车炮";
  return current || "围绕中路保持主动";
}

function translatedError(error: unknown): never {
  const code = error instanceof Error ? error.message : "UNKNOWN_ERROR";
  switch (code) {
    case "GAME_NOT_FOUND":
      throw new ServiceError(404, code, "Game not found");
    case "GAME_NOT_ACTIVE":
      throw new ServiceError(409, code, "Game is not active");
    case "BOARD_VERSION_CONFLICT":
      throw new ServiceError(
        409,
        code,
        "Board version is stale; reload the authoritative game state",
      );
    case "FEN_MISMATCH":
      throw new ServiceError(409, code, "Core and persisted board are out of sync");
    case "ILLEGAL_MOVE":
      throw new ServiceError(422, code, "Move is not legal in the current position");
    case "NO_MOVES_TO_UNDO":
      throw new ServiceError(409, code, "There are no moves to undo");
    case "CORE_SELECTION_INVALID":
    case "CORE_NO_MOVE":
      throw new ServiceError(503, code, "Companion move selection is unavailable");
    default:
      throw error;
  }
}

function streamAbortError(): DOMException {
  return new DOMException("The browser cancelled the chat stream", "AbortError");
}

async function awaitWithAbort<T>(
  operation: Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  if (!signal) return operation;
  if (signal.aborted) throw streamAbortError();
  let rejectAbort: ((reason: unknown) => void) | undefined;
  const aborted = new Promise<never>((_resolve, reject) => {
    rejectAbort = reject;
  });
  const onAbort = (): void => rejectAbort?.(streamAbortError());
  signal.addEventListener("abort", onAbort, { once: true });
  try {
    return await Promise.race([operation, aborted]);
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}

async function closeProviderStream(
  stream: CompanionProviderStream,
): Promise<void> {
  const close = stream.return as unknown as
    | ((value?: unknown) => Promise<unknown>)
    | undefined;
  if (!close) return;
  await close.call(stream).catch(() => undefined);
}

function extractAuthorizedMemory(content: string): {
  kind: MemoryRecord["kind"];
  content: string;
  importance: number;
} | null {
  const nickname = /(?:以后)?(?:请)?叫我[：:\s]*([^，。！？!?]{1,20})/u.exec(content);
  if (nickname?.[1]) {
    return {
      kind: "nickname",
      content: `用户希望被称为“${nickname[1].trim()}”。`,
      importance: 0.86,
    };
  }
  const preference = /我(?:最|很|比较)?喜欢[：:\s]*([^。！？!?]{1,80})/u.exec(content);
  if (preference?.[1]) {
    return {
      kind: "preference",
      content: `用户喜欢${preference[1].trim()}。`,
      importance: 0.68,
    };
  }
  const promise = /(?:我们)?约定[：:\s]*([^。！？!?]{1,120})/u.exec(content);
  if (promise?.[1]) {
    return {
      kind: "promise",
      content: `共同约定：${promise[1].trim()}。`,
      importance: 0.9,
    };
  }
  const explicit = /(?:请)?记住[：:\s，,]*([^。！？!?]{1,160})/u.exec(content);
  if (explicit?.[1]) {
    return {
      kind: "note",
      content: explicit[1].trim(),
      importance: 0.72,
    };
  }
  return null;
}

export class CompanionService {
  private readonly database: CompanionDatabase;
  private readonly core: GameCorePort;
  private readonly provider: CompanionProviderPort;
  private readonly evaluator?: PositionEvaluatorPort;
  private readonly pikafishGuide?: PikafishGuidePort;
  private readonly replayAnalyses: ReplayAnalysisManager;
  private readonly replayVariations: ReplayVariationManager;
  private readonly credentialStore: ProviderCredentialStorePort;
  private readonly modelCatalog: ProviderModelCatalogPort;
  private readonly events: GameEventBus;
  private readonly defaultConsiderateMode: boolean;
  private readonly gameLocks = new Map<string, Promise<void>>();
  private readonly pending = new Set<Promise<void>>();

  constructor(input: {
    database: CompanionDatabase;
    core: GameCorePort;
    provider: CompanionProviderPort;
    evaluator?: PositionEvaluatorPort;
    pikafishGuide?: PikafishGuidePort;
    replayPikafishGuide?: PikafishGuidePort;
    credentialStore?: ProviderCredentialStorePort;
    modelCatalog?: ProviderModelCatalogPort;
    events: GameEventBus;
    considerateMode?: boolean;
  }) {
    this.database = input.database;
    this.core = input.core;
    this.provider = input.provider;
    this.evaluator = input.evaluator;
    this.pikafishGuide = input.pikafishGuide;
    const replayGuide = input.replayPikafishGuide ?? input.pikafishGuide;
    this.replayAnalyses = new ReplayAnalysisManager({
      database: input.database,
      core: input.core,
      guide: replayGuide,
    });
    this.replayVariations = new ReplayVariationManager({
      database: input.database,
      core: input.core,
      guide: replayGuide,
    });
    const configuredBaseUrl = input.database.getProviderConfig().baseUrl;
    this.credentialStore =
      input.credentialStore ??
      new MemoryProviderCredentialStore({
        externalApiKey: process.env.OPENAI_API_KEY,
        externalBaseUrl:
          process.env.DS_COMPANION_API_KEY_BASE_URL ??
          DEFAULT_PROVIDER_CONFIG.baseUrl,
        fallbackBaseUrl: configuredBaseUrl,
      });
    this.modelCatalog = input.modelCatalog ?? new OpenAICompatibleModelCatalog();
    this.events = input.events;
    this.defaultConsiderateMode = input.considerateMode ?? true;
  }

  async createGame(input: {
    userColor?: Color;
    initialFen?: string;
  } = {}): Promise<GameView> {
    const userColor = input.userColor ?? "red";
    if (userColor !== "red" && userColor !== "black") {
      throw new ServiceError(400, "INVALID_USER_COLOR", "userColor must be red or black");
    }
    let position;
    try {
      position = this.core.create(input.initialFen);
    } catch {
      throw new ServiceError(422, "INVALID_INITIAL_FEN", "Initial FEN is invalid");
    }
    const relationship = this.database.getRelationshipSummary();
    let game = this.database.createGame({
      position,
      userColor,
      companionPlan:
        relationship.sharedGames > 0
          ? "记得你们的旧对局，先看看这次的开局习惯"
          : undefined,
    });
    const greeting = this.database.addMessage({
      gameId: game.id,
      role: "companion",
      kind: "chat",
      content:
        relationship.sharedGames > 0
          ? `又见面啦。我们已经一起下过 ${relationship.sharedGames} 盘，这次也慢慢来。`
          : "棋盘摆好了。你先走吧——我今天只认真一点点。",
      boardVersion: game.boardVersion,
      expression: "happy",
    });
    this.events.publish({
      type: "game.created",
      gameId: game.id,
      boardVersion: game.boardVersion,
      payload: { game, greeting },
    });

    if (game.turn !== game.userColor && game.status === "active") {
      game = await this.playCompanionOpening(game);
    }
    return this.view(game.id);
  }

  resumeGame(id: string): GameView {
    this.requireGame(id);
    return this.view(id);
  }

  latestGame(): GameView | null {
    const game = this.database.getLatestGame();
    return game ? this.view(game.id) : null;
  }

  listGames(limit = 30): GameArchiveSummary[] {
    return this.database.listGames(limit);
  }

  view(id: string): GameView {
    const game = this.requireGame(id);
    const moves = this.database.listMoves(id);
    return {
      game,
      moves,
      messages: this.database.listMessages(id, 100),
      legalMoves:
        game.status === "active"
          ? this.core.inspect(game.fen, this.coreHistory(game, moves)).legalMoves
          : [],
    };
  }

  history(id: string, includeUndone = false): {
    game: PersistedGame;
    moves: PersistedMove[];
  } {
    return {
      game: this.requireGame(id),
      moves: this.database.listMoves(id, includeUndone),
    };
  }

  async submitMove(input: {
    gameId: string;
    move: string;
    expectedBoardVersion: number;
  }): Promise<{
    game: PersistedGame;
    userMove: PersistedMove;
    companionMove: PersistedMove | null;
    replyPending: boolean;
  }> {
    const iccs = input.move.trim().toLowerCase();
    if (!/^[a-i][0-9][a-i][0-9]$/u.test(iccs)) {
      throw new ServiceError(400, "INVALID_ICCS_MOVE", "Move must use ICCS, for example h2e2");
    }
    if (!Number.isInteger(input.expectedBoardVersion)) {
      throw new ServiceError(
        400,
        "INVALID_BOARD_VERSION",
        "expectedBoardVersion must be an integer",
      );
    }

    let round: CompletedRound;
    try {
      round = await this.withGameLock(input.gameId, async () => {
        const before = this.requireGame(input.gameId);
        if (before.boardVersion !== input.expectedBoardVersion) {
          throw new Error("BOARD_VERSION_CONFLICT");
        }
        if (before.status !== "active") throw new Error("GAME_NOT_ACTIVE");
        if (before.turn !== before.userColor) {
          throw new ServiceError(409, "NOT_USER_TURN", "It is not the user's turn");
        }

        const coreUserMove = this.core.applyMove(
          before.fen,
          iccs,
          this.coreHistory(before),
        );
        const userTransition = reduceMoveAffect(before, "user", coreUserMove.tags);
        const userRecorded = this.database.recordMove({
          gameId: before.id,
          expectedBoardVersion: before.boardVersion,
          actor: "user",
          move: coreUserMove,
          affect: userTransition.affect,
          challengeState: userTransition.challengeState,
          recoveryProgress: userTransition.recoveryProgress,
          companionPlan: updatePlan(before.companionPlan, coreUserMove, "user"),
          triggers: userTransition.triggers,
        });
        const userEvent = toGameEvent(userRecorded.move);
        this.events.publish({
          type: "move.accepted",
          gameId: before.id,
          boardVersion: userRecorded.game.boardVersion,
          payload: {
            actor: "user",
            move: userRecorded.move,
            event: userEvent,
          },
        });

        if (userRecorded.game.status !== "active") {
          this.rememberCompletedGame(userRecorded.game);
          return {
            game: userRecorded.game,
            userMove: userRecorded.move,
            companionMove: null,
            userEvent,
          };
        }

        this.events.publish({
          type: "companion.thinking",
          gameId: before.id,
          boardVersion: userRecorded.game.boardVersion,
          payload: { expression: "thinking" },
        });
        const engineGuidance = await this.guideCompanionMove(userRecorded.game);
        const selection = await this.core.selectCompanionMove(
          userRecorded.game.fen,
          {
            gameId: before.id,
            initialFen: userRecorded.game.initialFen,
            moveHistory: this.database
              .listMoves(before.id)
              .map((move) => move.iccs),
            challengeState: userRecorded.game.challengeState,
            recoveryProgress: userRecorded.game.recoveryProgress,
            plan: userRecorded.game.companionPlan,
            openingCandidates: this.database.openingCandidates(
              userRecorded.game.fen,
            ),
            ...(engineGuidance?.length ? { engineGuidance } : {}),
          },
        );
        if (!selection) throw new Error("CORE_NO_MOVE");
        const selectedMove = this.core.applyMove(
          userRecorded.game.fen,
          selection.iccs,
          this.coreHistory(userRecorded.game),
        );
        selectedMove.tags = [
          ...new Set([...selectedMove.tags, ...selection.tags]),
        ];
        const companionTransition = reduceMoveAffect(
          userRecorded.game,
          "companion",
          selectedMove.tags,
        );
        const companionRecorded = this.database.recordMove({
          gameId: before.id,
          expectedBoardVersion: userRecorded.game.boardVersion,
          actor: "companion",
          move: selectedMove,
          affect: companionTransition.affect,
          challengeState: companionTransition.challengeState,
          recoveryProgress: companionTransition.recoveryProgress,
          companionPlan: updatePlan(
            userRecorded.game.companionPlan,
            selectedMove,
            "companion",
          ),
          triggers: companionTransition.triggers,
          reason: selection.reason,
        });
        const companionEvent = toGameEvent(companionRecorded.move);
        this.events.publish({
          type: "move.accepted",
          gameId: before.id,
          boardVersion: companionRecorded.game.boardVersion,
          payload: {
            actor: "companion",
            move: companionRecorded.move,
            event: companionEvent,
          },
        });
        if (companionRecorded.game.status !== "active") {
          this.rememberCompletedGame(companionRecorded.game);
        }
        return {
          game: companionRecorded.game,
          userMove: userRecorded.move,
          companionMove: companionRecorded.move,
          userEvent,
          companionEvent,
          companionMoveReason: selection.reason,
        };
      });
    } catch (error) {
      translatedError(error);
    }

    this.trackReply(this.generateRoundReply(round));
    return {
      game: round.game,
      userMove: round.userMove,
      companionMove: round.companionMove,
      replyPending: true,
    };
  }

  async chat(input: {
    gameId: string;
    message: string;
  }): Promise<{
    userMessage: PersistedMessage;
    companionMessage: PersistedMessage;
    usedFallback: boolean;
    stale: boolean;
  }> {
    const content = input.message.trim();
    if (!content || content.length > 1000) {
      throw new ServiceError(
        400,
        "INVALID_CHAT_MESSAGE",
        "Message must contain 1 to 1000 characters",
      );
    }

    const prepared = await this.withGameLock(input.gameId, async () => {
      const game = this.requireGame(input.gameId);
      const userMessage = this.database.addMessage({
        gameId: game.id,
        role: "user",
        kind: "chat",
        content,
        boardVersion: game.boardVersion,
      });
      const remembered = extractAuthorizedMemory(content);
      if (remembered) {
        const duplicate = this.database
          .listMemories({ kind: remembered.kind, limit: 500 })
          .some((memory) => memory.content === remembered.content);
        if (!duplicate) {
          const memory = this.database.addMemory({
            ...remembered,
            sourceGameId: game.id,
          });
          this.publishMemoryChange("created", memory);
        }
      }
      const transition = reduceChatAffect(
        game,
        content,
        this.considerateModeEnabled(),
      );
      const updated = this.database.updateAffect({
        gameId: game.id,
        affect: transition.affect,
        challengeState: transition.challengeState,
        distressSignalCount: transition.distressSignalCount,
        recoveryProgress: transition.recoveryProgress,
        triggers: transition.triggers,
      });
      this.events.publish({
        type: "chat.message",
        gameId: game.id,
        boardVersion: game.boardVersion,
        payload: { message: userMessage },
      });
      const providerInput: ChatReplyInput = {
        gameId: game.id,
        boardVersion: game.boardVersion,
        message: content,
        fen: game.fen,
        affect: updated.affect,
        plan: game.companionPlan,
        recentMessages: this.database.listMessages(game.id, 20),
        memories: this.database.listMemories({ limit: 12 }),
        relationshipSummary: this.database.getRelationshipSummary().summary,
      };
      return { game, userMessage, providerInput };
    });

    const generated = await this.provider.generateChatReply(
      prepared.providerInput,
      this.database.getProviderConfig(),
    );
    const current = this.database.getGame(input.gameId);
    const latestChatUser = this.database.latestVisibleChatUserMessage(input.gameId);
    const stale =
      !current ||
      current.boardVersion !== prepared.providerInput.boardVersion ||
      latestChatUser?.id !== prepared.userMessage.id;
    const companionMessage = this.database.addMessage({
      gameId: input.gameId,
      role: "companion",
      kind: "chat",
      content: generated.content,
      boardVersion: prepared.providerInput.boardVersion,
      expression: generated.expression,
      stale,
    });
    if (!stale) {
      this.events.publish({
        type: "chat.message",
        gameId: input.gameId,
        boardVersion: prepared.providerInput.boardVersion,
        payload: {
          message: companionMessage,
          usedFallback: generated.usedFallback,
        },
      });
    }
    return {
      userMessage: prepared.userMessage,
      companionMessage,
      usedFallback: generated.usedFallback,
      stale,
    };
  }

  async *chatStream(input: {
    gameId: string;
    message: string;
    expectedBoardVersion: number;
    signal?: AbortSignal;
  }): CompanionHttpStream {
    const requestId = randomUUID();
    const content = input.message.trim();
    if (!content || content.length > 1000) {
      throw new ServiceError(
        400,
        "INVALID_CHAT_MESSAGE",
        "Message must contain 1 to 1000 characters",
      );
    }
    if (!Number.isInteger(input.expectedBoardVersion)) {
      throw new ServiceError(
        400,
        "INVALID_BOARD_VERSION",
        "expectedBoardVersion must be an integer",
      );
    }
    if (input.signal?.aborted) throw streamAbortError();

    const prepared = await this.withGameLock(input.gameId, async () => {
      const game = this.requireGame(input.gameId);
      if (game.boardVersion !== input.expectedBoardVersion) {
        throw new ServiceError(
          409,
          "BOARD_VERSION_CONFLICT",
          "Board version is stale; reload the authoritative game state",
        );
      }
      const userMessage = this.database.addMessage({
        gameId: game.id,
        role: "user",
        kind: "chat",
        content,
        boardVersion: game.boardVersion,
      });
      const remembered = extractAuthorizedMemory(content);
      if (remembered) {
        const duplicate = this.database
          .listMemories({ kind: remembered.kind, limit: 500 })
          .some((memory) => memory.content === remembered.content);
        if (!duplicate) {
          const memory = this.database.addMemory({
            ...remembered,
            sourceGameId: game.id,
          });
          this.publishMemoryChange("created", memory);
        }
      }
      const transition = reduceChatAffect(
        game,
        content,
        this.considerateModeEnabled(),
      );
      const updated = this.database.updateAffect({
        gameId: game.id,
        affect: transition.affect,
        challengeState: transition.challengeState,
        distressSignalCount: transition.distressSignalCount,
        recoveryProgress: transition.recoveryProgress,
        triggers: transition.triggers,
      });
      this.events.publish({
        type: "chat.message",
        gameId: game.id,
        boardVersion: game.boardVersion,
        payload: { message: userMessage },
      });
      const providerInput: ChatReplyInput = {
        gameId: game.id,
        boardVersion: game.boardVersion,
        message: content,
        fen: game.fen,
        affect: updated.affect,
        plan: game.companionPlan,
        recentMessages: this.database.listMessages(game.id, 20),
        memories: this.database.listMemories({ limit: 12 }),
        relationshipSummary: this.database.getRelationshipSummary().summary,
      };
      return { userMessage, providerInput };
    });

    yield {
      type: "meta",
      data: {
        requestId,
        mode: "active",
        gameId: input.gameId,
        boardVersion: prepared.providerInput.boardVersion,
        userMessage: prepared.userMessage,
      },
    };

    const providerStream = this.providerChatStream(
      prepared.providerInput,
      this.database.getProviderConfig(),
      input.signal,
    );
    let generated: CompanionProviderStreamResult;
    try {
      for (;;) {
        if (input.signal?.aborted) {
          throw streamAbortError();
        }
        const next = await providerStream.next();
        if (next.done) {
          generated = next.value;
          break;
        }
        yield {
          type: next.value.type,
          data: {
            requestId,
            delta: next.value.delta,
            ...(next.value.type === "content-delta" && next.value.reset
              ? { reset: true }
              : {}),
          },
        } as CompanionHttpStreamEvent;
      }
    } finally {
      await closeProviderStream(providerStream);
    }
    if (input.signal?.aborted) throw streamAbortError();
    if (!generated.upstreamComplete && !generated.usedFallback) {
      throw new ServiceError(
        502,
        "INVALID_PROVIDER_STREAM_COMPLETION",
        "The model service returned an incomplete chat response",
      );
    }

    const current = this.database.getGame(input.gameId);
    const latestChatUser = this.database.latestVisibleChatUserMessage(input.gameId);
    const stale =
      !current ||
      current.boardVersion !== prepared.providerInput.boardVersion ||
      latestChatUser?.id !== prepared.userMessage.id;
    const companionMessage = this.database.addMessage({
      gameId: input.gameId,
      role: "companion",
      kind: "chat",
      content: generated.content,
      boardVersion: prepared.providerInput.boardVersion,
      expression: generated.expression,
      stale,
    });
    if (!stale) {
      this.events.publish({
        type: "chat.message",
        gameId: input.gameId,
        boardVersion: prepared.providerInput.boardVersion,
        payload: {
          message: companionMessage,
          usedFallback: generated.usedFallback,
        },
      });
    }
    yield {
      type: "done",
      data: {
        requestId,
        mode: "active",
        gameId: input.gameId,
        boardVersion: prepared.providerInput.boardVersion,
        content: generated.content,
        expression: generated.expression,
        usedFallback: generated.usedFallback,
        stale,
        reasoningTruncated: generated.reasoningTruncated,
        upstreamComplete: generated.upstreamComplete,
        userMessage: prepared.userMessage,
        companionMessage,
      },
    };
  }

  startReplayAnalysis(gameId: string, force = false): ReplayAnalysisReport {
    this.requireGame(gameId);
    try {
      return this.replayAnalyses.start(gameId, force);
    } catch (error) {
      if (error instanceof ReplayAnalysisManagerError) {
        throw new ServiceError(
          error.code === "REPLAY_ANALYSIS_CLOSED" ? 503 : 409,
          error.code,
          error.message,
        );
      }
      throw new ServiceError(
        409,
        "REPLAY_ANALYSIS_MAINLINE_INVALID",
        "The active replay mainline could not be verified",
      );
    }
  }

  replayAnalysisReport(gameId: string): ReplayAnalysisReport {
    this.requireGame(gameId);
    const report = this.replayAnalyses.get(gameId);
    if (!report) {
      throw new ServiceError(
        404,
        "REPLAY_ANALYSIS_NOT_STARTED",
        "No replay analysis has been started for this game",
      );
    }
    return report;
  }

  cancelReplayAnalysis(
    gameId: string,
    analysisId: unknown,
  ): { gameId: string; analysisId: string; cancelled: boolean } {
    this.requireGame(gameId);
    if (
      typeof analysisId !== "string" ||
      !analysisId.trim() ||
      analysisId.length > 128
    ) {
      throw new ServiceError(
        400,
        "INVALID_REPLAY_ANALYSIS_ID",
        "analysisId must be a non-empty string",
      );
    }
    return this.replayAnalyses.cancel(gameId, analysisId.trim());
  }

  replayVariationPosition(input: {
    gameId: string;
    rootFrameIndex: unknown;
    expectedBoardVersion: unknown;
    moves: unknown;
  }): ReplayVariationPosition {
    const normalized = this.normalizeReplayVariationInput(input);
    try {
      return this.replayVariations.position(normalized);
    } catch (error) {
      if (error instanceof ReplayVariationError) {
        throw new ServiceError(error.statusCode, error.code, error.message);
      }
      throw error;
    }
  }

  async replayVariationHint(input: {
    gameId: string;
    rootFrameIndex: unknown;
    expectedBoardVersion: unknown;
    moves: unknown;
    powerProfile?: unknown;
    signal?: AbortSignal;
  }): Promise<ReplayVariationHint> {
    const normalized = this.normalizeReplayVariationInput(input);
    const powerProfile: ReplayPowerProfile =
      input.powerProfile === undefined ? "max" : this.replayPowerProfile(input.powerProfile);
    try {
      return await this.replayVariations.hint({
        ...normalized,
        powerProfile,
        signal: input.signal,
      });
    } catch (error) {
      if (error instanceof ReplayVariationError) {
        throw new ServiceError(error.statusCode, error.code, error.message);
      }
      throw error;
    }
  }

  verifiedReplayAnalysisFrame(
    gameId: string,
    frameIndex: number,
  ): ReplayChatAnalysisContext | null {
    const report = this.replayAnalyses.get(gameId);
    if (!report || (report.state !== "running" && report.state !== "complete")) {
      return null;
    }
    const currentPosition =
      report.positions.find(
        (candidate) => candidate.frameIndex === frameIndex,
      ) ?? null;
    const decisionPosition = report.positions.find(
      (candidate) => candidate.frameIndex === Math.max(0, frameIndex - 1),
    );
    if (!decisionPosition) return null;
    const analyzedMove =
      report.moves.find((candidate) => candidate.frameIndex === frameIndex) ??
      null;
    return {
      analysisId: report.analysisId,
      analysisRevision: report.revision,
      boardVersion: report.boardVersion,
      currentPosition,
      decisionPosition,
      // Formal move verdicts always carry a same-root WDL delta. Keep this
      // defensive gate so persisted heuristic tags can never become "Pikafish"
      // facts even if an older report shape is restored in the future.
      move:
        analyzedMove?.lossExpectedPoints !== undefined ? analyzedMove : null,
    };
  }

  async closeReplayAnalyses(): Promise<void> {
    await Promise.all([
      this.replayAnalyses.close(),
      this.replayVariations.close(),
    ]);
  }

  async replayChat(input: {
    gameId: string;
    message: unknown;
    frameIndex: unknown;
    recentDiscussion?: unknown;
  }): Promise<ReplayChatReply> {
    if (typeof input.message !== "string") {
      throw new ServiceError(
        400,
        "INVALID_REPLAY_CHAT_MESSAGE",
        "message must be a string",
      );
    }
    const message = input.message.trim();
    if (!message || message.length > 1000) {
      throw new ServiceError(
        400,
        "INVALID_REPLAY_CHAT_MESSAGE",
        "Message must contain 1 to 1000 characters",
      );
    }
    if (!Number.isInteger(input.frameIndex)) {
      throw new ServiceError(
        400,
        "INVALID_REPLAY_FRAME",
        "frameIndex must be an integer",
      );
    }

    const frame = this.replayFrame(input.gameId, input.frameIndex as number);
    const recentDiscussion = this.validateReplayDiscussion(
      input.recentDiscussion ?? [],
      frame.totalFrames,
    );
    const analysis = this.verifiedReplayAnalysisFrame(
      input.gameId,
      frame.frameIndex,
    );
    const providerInput: ReplayChatReplyInput = {
      message,
      frame,
      ...(analysis ? { analysis } : {}),
      recentDiscussion,
      memories: this.database.listMemories({ limit: 8 }),
      relationshipSummary: this.database.getRelationshipSummary().summary,
    };
    // Replay chat never blocks the authoritative board and the browser cancels
    // it on every frame change, so respect the timeout chosen in settings.
    const generated = await this.provider.generateReplayChatReply(
      providerInput,
      this.database.getProviderConfig(),
    );

    // A current game can change in another tab while the model is replying.
    // Never return text that is no longer bound to the requested mainline frame.
    const currentFrame = this.replayFrame(input.gameId, frame.frameIndex);
    if (
      currentFrame.totalFrames !== frame.totalFrames ||
      currentFrame.boardVersion !== frame.boardVersion ||
      currentFrame.fen !== frame.fen ||
      currentFrame.gameStatus !== frame.gameStatus ||
      JSON.stringify(currentFrame.outcome) !== JSON.stringify(frame.outcome) ||
      currentFrame.currentMove?.boardVersion !== frame.currentMove?.boardVersion ||
      currentFrame.currentMove?.iccs !== frame.currentMove?.iccs ||
      currentFrame.visibleMessages.map((message) => message.id).join("\u0000") !==
        frame.visibleMessages.map((message) => message.id).join("\u0000")
    ) {
      throw new ServiceError(
        409,
        "REPLAY_FRAME_CHANGED",
        "The replay frame changed while DS was replying; reload the replay",
      );
    }

    if (analysis) {
      const currentAnalysis = this.verifiedReplayAnalysisFrame(
        input.gameId,
        frame.frameIndex,
      );
      // Revisions increase while later frames finish. Do not reject a reply for
      // that harmless progress; bind it to the analysis identity and the exact
      // verified facts that were supplied for this frame instead.
      if (
        !currentAnalysis ||
        currentAnalysis.analysisId !== analysis.analysisId ||
        currentAnalysis.boardVersion !== analysis.boardVersion ||
        (analysis.currentPosition !== null &&
          JSON.stringify(currentAnalysis.currentPosition) !==
            JSON.stringify(analysis.currentPosition)) ||
        JSON.stringify(currentAnalysis.decisionPosition) !==
          JSON.stringify(analysis.decisionPosition) ||
        JSON.stringify(currentAnalysis.move) !== JSON.stringify(analysis.move)
      ) {
        throw new ServiceError(
          409,
          "REPLAY_ANALYSIS_CHANGED",
          "The verified replay analysis changed while DS was replying; ask again",
        );
      }
    }

    return {
      gameId: frame.gameId,
      frameIndex: frame.frameIndex,
      totalFrames: frame.totalFrames,
      boardVersion: frame.boardVersion,
      fen: frame.fen,
      turn: frame.turn,
      content: generated.content,
      expression: generated.expression,
      usedFallback: generated.usedFallback,
    };
  }

  async *replayChatStream(input: {
    gameId: string;
    message: unknown;
    frameIndex: unknown;
    recentDiscussion?: unknown;
    signal?: AbortSignal;
  }): CompanionHttpStream {
    const requestId = randomUUID();
    if (typeof input.message !== "string") {
      throw new ServiceError(
        400,
        "INVALID_REPLAY_CHAT_MESSAGE",
        "message must be a string",
      );
    }
    const message = input.message.trim();
    if (!message || message.length > 1000) {
      throw new ServiceError(
        400,
        "INVALID_REPLAY_CHAT_MESSAGE",
        "Message must contain 1 to 1000 characters",
      );
    }
    if (!Number.isInteger(input.frameIndex)) {
      throw new ServiceError(
        400,
        "INVALID_REPLAY_FRAME",
        "frameIndex must be an integer",
      );
    }
    if (input.signal?.aborted) throw streamAbortError();

    const frame = this.replayFrame(input.gameId, input.frameIndex as number);
    const recentDiscussion = this.validateReplayDiscussion(
      input.recentDiscussion ?? [],
      frame.totalFrames,
    );
    const analysis = this.verifiedReplayAnalysisFrame(
      input.gameId,
      frame.frameIndex,
    );
    const providerInput: ReplayChatReplyInput = {
      message,
      frame,
      ...(analysis ? { analysis } : {}),
      recentDiscussion,
      memories: this.database.listMemories({ limit: 8 }),
      relationshipSummary: this.database.getRelationshipSummary().summary,
    };

    yield {
      type: "meta",
      data: {
        requestId,
        mode: "replay",
        gameId: frame.gameId,
        boardVersion: frame.boardVersion,
        frameIndex: frame.frameIndex,
        totalFrames: frame.totalFrames,
      },
    };

    const providerStream = this.providerReplayChatStream(
      providerInput,
      this.database.getProviderConfig(),
      input.signal,
    );
    let generated: CompanionProviderStreamResult;
    try {
      for (;;) {
        if (input.signal?.aborted) throw streamAbortError();
        const next = await providerStream.next();
        if (next.done) {
          generated = next.value;
          break;
        }
        yield {
          type: next.value.type,
          data: {
            requestId,
            delta: next.value.delta,
            ...(next.value.type === "content-delta" && next.value.reset
              ? { reset: true }
              : {}),
          },
        } as CompanionHttpStreamEvent;
      }
    } finally {
      await closeProviderStream(providerStream);
    }
    if (input.signal?.aborted) throw streamAbortError();
    if (!generated.upstreamComplete && !generated.usedFallback) {
      throw new ServiceError(
        502,
        "INVALID_PROVIDER_STREAM_COMPLETION",
        "The model service returned an incomplete replay response",
      );
    }

    const currentFrame = this.replayFrame(input.gameId, frame.frameIndex);
    if (
      currentFrame.totalFrames !== frame.totalFrames ||
      currentFrame.boardVersion !== frame.boardVersion ||
      currentFrame.fen !== frame.fen ||
      currentFrame.gameStatus !== frame.gameStatus ||
      JSON.stringify(currentFrame.outcome) !== JSON.stringify(frame.outcome) ||
      currentFrame.currentMove?.boardVersion !== frame.currentMove?.boardVersion ||
      currentFrame.currentMove?.iccs !== frame.currentMove?.iccs ||
      currentFrame.visibleMessages.map((entry) => entry.id).join("\u0000") !==
        frame.visibleMessages.map((entry) => entry.id).join("\u0000")
    ) {
      throw new ServiceError(
        409,
        "REPLAY_FRAME_CHANGED",
        "The replay frame changed while DS was replying; reload the replay",
      );
    }
    if (analysis) {
      const currentAnalysis = this.verifiedReplayAnalysisFrame(
        input.gameId,
        frame.frameIndex,
      );
      if (
        !currentAnalysis ||
        currentAnalysis.analysisId !== analysis.analysisId ||
        currentAnalysis.boardVersion !== analysis.boardVersion ||
        (analysis.currentPosition !== null &&
          JSON.stringify(currentAnalysis.currentPosition) !==
            JSON.stringify(analysis.currentPosition)) ||
        JSON.stringify(currentAnalysis.decisionPosition) !==
          JSON.stringify(analysis.decisionPosition) ||
        JSON.stringify(currentAnalysis.move) !== JSON.stringify(analysis.move)
      ) {
        throw new ServiceError(
          409,
          "REPLAY_ANALYSIS_CHANGED",
          "The verified replay analysis changed while DS was replying; ask again",
        );
      }
    }

    yield {
      type: "done",
      data: {
        requestId,
        mode: "replay",
        gameId: frame.gameId,
        frameIndex: frame.frameIndex,
        totalFrames: frame.totalFrames,
        boardVersion: frame.boardVersion,
        fen: frame.fen,
        turn: frame.turn,
        content: generated.content,
        expression: generated.expression,
        usedFallback: generated.usedFallback,
        reasoningTruncated: generated.reasoningTruncated,
        upstreamComplete: generated.upstreamComplete,
      },
    };
  }

  async undo(input: {
    gameId: string;
    expectedBoardVersion?: number;
  }): Promise<GameView> {
    try {
      await this.withGameLock(input.gameId, async () => {
        const result = this.database.undoRound(
          input.gameId,
          input.expectedBoardVersion,
        );
        const position = this.core.inspect(
          result.game.fen,
          this.coreHistory(result.game),
        );
        let game = this.database.syncPositionMetadata(input.gameId, position);
        const affect: AffectState = {
          ...game.affect,
          tension: Math.min(1, game.affect.tension + 0.04),
          userDistressConfidence: Math.min(
            1,
            game.affect.userDistressConfidence + 0.16,
          ),
        };
        const signals = game.distressSignalCount + 1;
        let challengeState = game.challengeState;
        if (
          this.considerateModeEnabled() &&
          challengeState === "normal" &&
          game.undoCount >= 2 &&
          affect.userDistressConfidence >= 0.75
        ) {
          challengeState = "encouraging";
        }
        game = this.database.updateAffect({
          gameId: input.gameId,
          affect,
          challengeState,
          distressSignalCount: signals,
          recoveryProgress: game.recoveryProgress,
          triggers: ["user-undo"],
        });
        this.events.publish({
          type: "game.undone",
          gameId: game.id,
          boardVersion: game.boardVersion,
          payload: { game, undoneMoveIds: result.undone.map((move) => move.id) },
        });
      });
      return this.view(input.gameId);
    } catch (error) {
      translatedError(error);
    }
  }

  async resign(input: {
    gameId: string;
    expectedBoardVersion?: number;
  }): Promise<GameView> {
    try {
      await this.withGameLock(input.gameId, async () => {
        const game = this.database.resignGame(
          input.gameId,
          input.expectedBoardVersion,
        );
        const message = this.database.addMessage({
          gameId: game.id,
          role: "companion",
          kind: "system",
          content: "这盘就到这里吧。输赢先放一边，我还在陪你。",
          boardVersion: game.boardVersion,
          expression: "comfort",
        });
        this.events.publish({
          type: "game.resigned",
          gameId: game.id,
          boardVersion: game.boardVersion,
          payload: { game, message },
        });
        this.rememberCompletedGame(game, "用户选择在这里结束对局");
      });
      return this.view(input.gameId);
    } catch (error) {
      translatedError(error);
    }
  }

  async restart(input: {
    gameId: string;
    expectedBoardVersion?: number;
  }): Promise<GameView> {
    try {
      const nextId = await this.withGameLock(input.gameId, async () => {
        const previous = this.requireGame(input.gameId);
        if (
          input.expectedBoardVersion !== undefined &&
          previous.boardVersion !== input.expectedBoardVersion
        ) {
          throw new Error("BOARD_VERSION_CONFLICT");
        }
        if (this.database.listMoves(previous.id).length > 0) {
          this.rememberCompletedGame(previous, "用户选择重新开始一盘");
        }
        this.database.finishGameForRestart(previous.id);
        const position = this.core.create(previous.initialFen);
        let game = this.database.createGame({
          position,
          userColor: previous.userColor,
          companionPlan: "新的一盘，但还记得你刚才的走法",
        });
        const greeting = this.database.addMessage({
          gameId: game.id,
          role: "companion",
          kind: "chat",
          content: "重新摆好啦。刚才那盘我记着，但这一盘从头认真陪你。",
          boardVersion: game.boardVersion,
          expression: "happy",
        });
        if (game.turn !== game.userColor && game.status === "active") {
          game = await this.playCompanionOpening(game);
        }
        this.events.publish({
          type: "game.restarted",
          gameId: game.id,
          boardVersion: game.boardVersion,
          payload: { game, greeting, previousGameId: previous.id },
        });
        return game.id;
      });
      return this.view(nextId);
    } catch (error) {
      translatedError(error);
    }
  }

  listMemories(input: {
    kind?: MemoryRecord["kind"];
    limit?: number;
  } = {}): MemoryRecord[] {
    return this.database.listMemories(input);
  }

  getMemory(id: string): MemoryRecord {
    const memory = this.database.getMemory(id);
    if (!memory) throw new ServiceError(404, "MEMORY_NOT_FOUND", "Memory not found");
    return memory;
  }

  createMemory(input: {
    kind: MemoryRecord["kind"];
    content: string;
    sourceGameId?: string | null;
    importance?: number;
  }): MemoryRecord {
    if (input.sourceGameId) this.requireGame(input.sourceGameId);
    const memory = this.database.addMemory(input);
    this.publishMemoryChange("created", memory);
    return memory;
  }

  updateMemory(
    id: string,
    patch: {
      kind?: MemoryRecord["kind"];
      content?: string;
      importance?: number;
    },
  ): MemoryRecord {
    const memory = this.database.updateMemory(id, patch);
    if (!memory) throw new ServiceError(404, "MEMORY_NOT_FOUND", "Memory not found");
    this.publishMemoryChange("updated", memory);
    return memory;
  }

  deleteMemory(id: string): void {
    if (!this.database.deleteMemory(id)) {
      throw new ServiceError(404, "MEMORY_NOT_FOUND", "Memory not found");
    }
    this.events.publish({
      type: "memory.changed",
      gameId: null,
      boardVersion: 0,
      payload: { action: "deleted", id },
    });
  }

  clearMemories(): number {
    const deleted = this.database.clearMemories();
    this.events.publish({
      type: "memory.changed",
      gameId: null,
      boardVersion: 0,
      payload: { action: "cleared", deleted },
    });
    return deleted;
  }

  importOpenings(value: unknown): {
    total: number;
    valid: number;
    invalid: number;
    records: OpeningImportRecord[];
  } {
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      throw new ServiceError(400, "INVALID_OPENING_IMPORT", "导入内容必须是对象");
    }
    const input = value as Record<string, unknown>;
    if (input.format !== "iccs" && input.format !== "pgn") {
      throw new ServiceError(400, "INVALID_OPENING_FORMAT", "format 必须是 iccs 或 pgn");
    }
    if (
      typeof input.content !== "string" ||
      !input.content.trim() ||
      input.content.length > 2_000_000
    ) {
      throw new ServiceError(
        400,
        "INVALID_OPENING_CONTENT",
        "棋谱内容不能为空，且不能超过 2 MB",
      );
    }
    if (
      input.sourceName !== undefined &&
      (typeof input.sourceName !== "string" || input.sourceName.trim().length > 120)
    ) {
      throw new ServiceError(
        400,
        "INVALID_OPENING_SOURCE",
        "来源名称不能超过 120 个字符",
      );
    }

    const format = input.format;
    const sourceName =
      typeof input.sourceName === "string" && input.sourceName.trim()
        ? input.sourceName.trim()
        : format === "pgn"
          ? "本地 PGN 导入"
          : "本地 ICCS 导入";
    const rawRecords =
      format === "pgn"
        ? rawPgnRecords(input.content, sourceName)
        : rawIccsRecords(input.content, sourceName);
    if (rawRecords.length === 0) {
      throw new ServiceError(400, "EMPTY_OPENING_IMPORT", "没有找到棋谱记录");
    }
    if (rawRecords.length > 500) {
      throw new ServiceError(
        400,
        "TOO_MANY_OPENING_RECORDS",
        "单次最多导入 500 局",
      );
    }

    const records = rawRecords.map((record, recordIndex) => {
      let moves: string[] = [];
      try {
        moves = parseIccsMovetext(record.movetext);
        const start = this.core.create(record.initialFen);
        let fen = start.fen;
        const history: string[] = [];
        const positions: Array<{ fen: string; move: string }> = [];
        const gameId = `opening-import:${Date.now()}:${recordIndex}`;
        for (const [moveIndex, move] of moves.entries()) {
          if (moveIndex < OPENING_PLY_LIMIT) positions.push({ fen, move });
          try {
            const applied = this.core.applyMove(fen, move, {
              gameId,
              initialFen: start.fen,
              moveHistory: [...history],
            });
            fen = applied.afterFen;
            history.push(move);
          } catch {
            throw new Error(`第 ${moveIndex + 1} 手“${move}”在该局面不合法`);
          }
        }
        return this.database.saveOpeningImport({
          format,
          sourceName: record.sourceName,
          status: "valid",
          initialFen: start.fen,
          moves,
          positions,
        });
      } catch (error) {
        return this.database.saveOpeningImport({
          format,
          sourceName: record.sourceName,
          status: "invalid",
          initialFen: record.initialFen ?? null,
          moves,
          error: error instanceof Error ? error.message : "棋谱解析失败",
        });
      }
    });
    const valid = records.filter((record) => record.status === "valid").length;
    return {
      total: records.length,
      valid,
      invalid: records.length - valid,
      records,
    };
  }

  listOpeningImports(limit = 50): OpeningImportRecord[] {
    if (!Number.isFinite(limit)) {
      throw new ServiceError(400, "INVALID_LIMIT", "limit 必须是数字");
    }
    return this.database.listOpeningImports(limit);
  }

  providerConfig(): ProviderConfig {
    return this.database.getProviderConfig();
  }

  pikafishConfig(): PikafishConfig {
    return this.database.getPikafishConfig();
  }

  pikafishRuntimeStatus(): { state: string; available: boolean } {
    return this.pikafishGuide?.status
      ? {
          state: this.pikafishGuide.status.state,
          available: this.pikafishGuide.status.available,
        }
      : { state: "unavailable", available: false };
  }

  providerCredentialStatus(): ProviderCredentialStatus {
    return this.credentialStore.status(this.database.getProviderConfig().baseUrl);
  }

  async setProviderCredential(value: unknown): Promise<ProviderCredentialStatus> {
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      throw new ServiceError(
        400,
        "INVALID_PROVIDER_CREDENTIAL",
        "Provider credential is invalid",
      );
    }
    const body = value as Record<string, unknown>;
    let baseUrl: string;
    let apiKey: string;
    try {
      if (typeof body.baseUrl !== "string") {
        throw new Error("INVALID_PROVIDER_BASE_URL");
      }
      baseUrl = normalizeProviderBaseUrl(body.baseUrl);
      apiKey = validateProviderApiKey(body.apiKey);
    } catch (error) {
      const code = error instanceof Error ? error.message : "INVALID_PROVIDER_CREDENTIAL";
      throw new ServiceError(400, code, "Provider credential is invalid");
    }
    await this.credentialStore.set(baseUrl, apiKey);
    return this.providerCredentialStatus();
  }

  async clearProviderCredential(): Promise<ProviderCredentialStatus> {
    await this.credentialStore.clear();
    return this.providerCredentialStatus();
  }

  async providerModels(value: unknown): Promise<{
    baseUrl: string;
    models: string[];
    fetchedAt: string;
  }> {
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      throw new ServiceError(
        400,
        "INVALID_PROVIDER_MODELS_REQUEST",
        "Model discovery request is invalid",
      );
    }
    const body = value as Record<string, unknown>;
    let baseUrl: string;
    let apiKey: string | undefined;
    try {
      if (typeof body.baseUrl !== "string") {
        throw new Error("INVALID_PROVIDER_BASE_URL");
      }
      baseUrl = normalizeProviderBaseUrl(body.baseUrl);
      apiKey =
        body.apiKey === undefined
          ? this.credentialStore.getApiKey(baseUrl)
          : validateProviderApiKey(body.apiKey);
    } catch (error) {
      const code = error instanceof Error ? error.message : "INVALID_PROVIDER_MODELS_REQUEST";
      throw new ServiceError(400, code, "Model discovery request is invalid");
    }

    const configuredTimeout = this.database.getProviderConfig().timeoutMs;
    const timeoutMs = body.timeoutMs === undefined ? configuredTimeout : body.timeoutMs;
    if (
      typeof timeoutMs !== "number" ||
      !Number.isInteger(timeoutMs) ||
      timeoutMs < 250 ||
      timeoutMs > 30_000
    ) {
      throw new ServiceError(
        400,
        "INVALID_PROVIDER_TIMEOUT",
        "Model discovery timeout is invalid",
      );
    }

    try {
      const models = await this.modelCatalog.listModels({
        baseUrl,
        apiKey,
        timeoutMs,
      });
      return { baseUrl, models, fetchedAt: new Date().toISOString() };
    } catch (error) {
      if (error instanceof ProviderCatalogError) {
        throw new ServiceError(
          error.statusCode,
          error.code,
          SAFE_PROVIDER_CATALOG_MESSAGES[error.code] ??
            "The model service could not list models",
        );
      }
      throw new ServiceError(
        502,
        "PROVIDER_MODELS_REQUEST_FAILED",
        "The model service could not list models",
      );
    }
  }

  companionSettings(): { empathyEnabled: boolean } {
    return { empathyEnabled: this.considerateModeEnabled() };
  }

  setCompanionSettings(value: unknown): { empathyEnabled: boolean } {
    if (
      !value ||
      typeof value !== "object" ||
      typeof (value as { empathyEnabled?: unknown }).empathyEnabled !== "boolean"
    ) {
      throw new ServiceError(
        400,
        "INVALID_COMPANION_SETTINGS",
        "empathyEnabled must be a boolean",
      );
    }
    const empathyEnabled = this.database.setConsiderateMode(
      (value as { empathyEnabled: boolean }).empathyEnabled,
    );
    const stored = { empathyEnabled };
    this.events.publish({
      type: "settings.changed",
      gameId: null,
      boardVersion: 0,
      payload: { companion: stored },
    });
    return stored;
  }

  setProviderConfig(value: unknown): ProviderConfig {
    let config;
    try {
      config = validateProviderConfig(value);
    } catch (error) {
      const code = error instanceof Error ? error.message : "INVALID_PROVIDER_CONFIG";
      throw new ServiceError(400, code, "Provider settings are invalid");
    }
    const stored = this.database.setProviderConfig(config);
    this.events.publish({
      type: "settings.changed",
      gameId: null,
      boardVersion: 0,
      payload: { provider: stored },
    });
    return stored;
  }

  async setPikafishConfig(value: unknown): Promise<PikafishConfig> {
    let config: PikafishConfig;
    try {
      config = validatePikafishConfig(value);
    } catch (error) {
      const code =
        error instanceof Error ? error.message : "INVALID_PIKAFISH_CONFIG";
      throw new ServiceError(400, code, "Pikafish settings are invalid");
    }
    await Promise.all([
      this.replayAnalyses.invalidateAll(),
      this.replayVariations.invalidateAll(),
    ]);
    const stored = this.database.setPikafishConfig(config);
    this.events.publish({
      type: "settings.changed",
      gameId: null,
      boardVersion: 0,
      payload: { pikafish: stored },
    });
    return stored;
  }

  async clearAllData(): Promise<void> {
    await Promise.all([
      this.replayAnalyses.invalidateAll(),
      this.replayVariations.invalidateAll(),
    ]);
    this.database.clearAllData();
    await this.credentialStore.clear();
    this.events.publish({
      type: "settings.changed",
      gameId: null,
      boardVersion: 0,
      payload: {
        reset: true,
        provider: this.database.getProviderConfig(),
        companion: this.companionSettings(),
        pikafish: this.database.getPikafishConfig(),
      },
    });
  }

  async waitForIdle(): Promise<void> {
    await Promise.all([...this.pending]);
  }

  private considerateModeEnabled(): boolean {
    return this.database.getConsiderateMode(this.defaultConsiderateMode);
  }

  private async guideCompanionMove(
    game: PersistedGame,
  ): Promise<EngineGuidanceLine[] | undefined> {
    const config = this.database.getPikafishConfig();
    if (!config.enabled || !this.pikafishGuide) return undefined;

    let rawGuidance: EngineGuidanceLine[] | null;
    try {
      rawGuidance = await this.pikafishGuide.analyze(game.fen, config);
    } catch {
      return undefined;
    }
    if (!rawGuidance?.length) return undefined;

    const rootLegalMoves = new Set(
      this.core.inspect(game.fen, this.coreHistory(game)).legalMoves,
    );
    const seen = new Set<string>();
    const verified: EngineGuidanceLine[] = [];
    for (const line of rawGuidance) {
      const move = line.move.trim().toLowerCase();
      if (
        !Number.isInteger(line.rank) ||
        line.rank < 1 ||
        !/^[a-i][0-9][a-i][0-9]$/u.test(move) ||
        !rootLegalMoves.has(move) ||
        seen.has(move)
      ) {
        continue;
      }
      const candidatePv = (line.pv?.length ? line.pv : [move])
        .slice(0, config.guidePlies)
        .map((iccs) => iccs.trim().toLowerCase());
      if (candidatePv[0] !== move) continue;

      let replayFen = game.fen;
      const verifiedPv: string[] = [];
      for (const iccs of candidatePv) {
        if (!/^[a-i][0-9][a-i][0-9]$/u.test(iccs)) break;
        try {
          const replayed = this.core.applyMove(replayFen, iccs);
          replayFen = replayed.fen;
          verifiedPv.push(iccs);
        } catch {
          break;
        }
      }
      if (verifiedPv[0] !== move) continue;
      seen.add(move);
      verified.push({
        move,
        rank: line.rank,
        ...(typeof line.scoreCp === "number" && Number.isFinite(line.scoreCp)
          ? { scoreCp: line.scoreCp }
          : {}),
        ...(typeof line.mate === "number" && Number.isFinite(line.mate)
          ? { mate: line.mate }
          : {}),
        pv: verifiedPv,
      });
    }

    return verified.length > 0 ? verified : undefined;
  }

  private async playCompanionOpening(game: PersistedGame): Promise<PersistedGame> {
    try {
      return await this.withGameLock(game.id, async () => {
        const engineGuidance = await this.guideCompanionMove(game);
        const selection = await this.core.selectCompanionMove(game.fen, {
          gameId: game.id,
          initialFen: game.initialFen,
          moveHistory: this.database.listMoves(game.id).map((move) => move.iccs),
          challengeState: game.challengeState,
          recoveryProgress: game.recoveryProgress,
          plan: game.companionPlan,
          openingCandidates: this.database.openingCandidates(game.fen),
          ...(engineGuidance?.length ? { engineGuidance } : {}),
        });
        if (!selection) return game;
        const moved = this.core.applyMove(
          game.fen,
          selection.iccs,
          this.coreHistory(game),
        );
        moved.tags = [...new Set([...moved.tags, ...selection.tags])];
        const transition = reduceMoveAffect(game, "companion", moved.tags);
        const recorded = this.database.recordMove({
          gameId: game.id,
          expectedBoardVersion: game.boardVersion,
          actor: "companion",
          move: moved,
          affect: transition.affect,
          challengeState: transition.challengeState,
          recoveryProgress: transition.recoveryProgress,
          companionPlan: updatePlan(game.companionPlan, moved, "companion"),
          triggers: transition.triggers,
          reason: selection.reason,
        });
        const message = this.database.addMessage({
          gameId: game.id,
          role: "companion",
          kind: "move-line",
          content: "那这一盘就由我先走啦，你可要看仔细。",
          boardVersion: recorded.game.boardVersion,
          expression: "smug",
        });
        this.events.publish({
          type: "move.accepted",
          gameId: game.id,
          boardVersion: recorded.game.boardVersion,
          payload: {
            actor: "companion",
            move: recorded.move,
            event: toGameEvent(recorded.move),
            message,
          },
        });
        return recorded.game;
      });
    } catch (error) {
      translatedError(error);
    }
  }

  private async generateRoundReply(round: CompletedRound): Promise<void> {
    await this.enrichRoundEvaluation(round);
    const input: RoundReplyInput = {
      gameId: round.game.id,
      boardVersion: round.game.boardVersion,
      userEvent: round.userEvent,
      ...(round.companionEvent
        ? { companionEvent: round.companionEvent }
        : {}),
      ...(round.companionMoveReason
        ? { companionMoveReason: round.companionMoveReason }
        : {}),
      affect: round.game.affect,
      challengeState: round.game.challengeState,
      plan: round.game.companionPlan,
      recentMessages: this.database.listMessages(round.game.id, 20),
      memories: this.database.listMemories({ limit: 12 }),
      relationshipSummary: this.database.getRelationshipSummary().summary,
    };
    const generated = await this.provider.generateRoundReply(
      input,
      this.database.getProviderConfig(),
    );
    const current = this.database.getGame(round.game.id);
    const stale = !current || current.boardVersion !== input.boardVersion;
    const reaction = this.database.addMessage({
      gameId: round.game.id,
      role: "companion",
      kind: "move-reaction",
      content: generated.reply.reactionToUserMove,
      boardVersion: input.boardVersion,
      expression: generated.reply.expression,
      stale,
    });
    if (stale) {
      if (generated.reply.lineAfterOwnMove) {
        this.database.addMessage({
          gameId: round.game.id,
          role: "companion",
          kind: "move-line",
          content: generated.reply.lineAfterOwnMove,
          boardVersion: input.boardVersion,
          expression: generated.reply.expression,
          stale: true,
        });
      }
      return;
    }
    this.events.publish({
      type: "companion.reply",
      gameId: round.game.id,
      boardVersion: input.boardVersion,
      payload: {
        stage: "reaction",
        reply: {
          boardVersion: generated.reply.boardVersion,
          reactionToUserMove: generated.reply.reactionToUserMove,
          expression: generated.reply.expression,
          referencedEventIds: generated.reply.referencedEventIds,
        },
        messages: [reaction],
        usedFallback: generated.usedFallback,
      },
    });

    if (!generated.reply.lineAfterOwnMove) return;
    await new Promise<void>((resolve) => {
      setTimeout(resolve, ROUND_REPLY_STAGE_DELAY_MS);
    });
    const latest = this.database.getGame(round.game.id);
    const lineStale = !latest || latest.boardVersion !== input.boardVersion;
    const line = this.database.addMessage({
      gameId: round.game.id,
      role: "companion",
      kind: "move-line",
      content: generated.reply.lineAfterOwnMove,
      boardVersion: input.boardVersion,
      expression: generated.reply.expression,
      stale: lineStale,
    });
    if (lineStale) return;
    this.events.publish({
      type: "companion.reply",
      gameId: round.game.id,
      boardVersion: input.boardVersion,
      payload: {
        stage: "own-move",
        reply: generated.reply,
        messages: [line],
        usedFallback: generated.usedFallback,
      },
    });
  }

  private trackReply(promise: Promise<void>): void {
    this.pending.add(promise);
    void promise
      .catch(() => {
        // Provider errors should already have fallen back. This final guard keeps
        // an unexpected persistence failure from becoming an unhandled rejection.
      })
      .finally(() => this.pending.delete(promise));
  }

  private async enrichRoundEvaluation(round: CompletedRound): Promise<void> {
    if (!this.evaluator) return;
    const targets: Array<{
      key: "user" | "companion";
      move: PersistedMove;
    }> = [{ key: "user", move: round.userMove }];
    if (round.companionMove) {
      targets.push({ key: "companion", move: round.companionMove });
    }

    for (const target of targets) {
      const result = await this.evaluator.evaluateMove(
        target.move.beforeFen,
        target.move.iccs,
      );
      if (!result) continue;
      const updated = this.database.annotateMove(
        target.move.id,
        result.evaluationDelta,
        result.tags,
      );
      if (!updated) continue;
      if (target.key === "user") {
        round.userMove = updated;
        round.userEvent = toGameEvent(updated);
      } else {
        round.companionMove = updated;
        round.companionEvent = toGameEvent(updated);
      }
    }
  }

  private normalizeReplayVariationInput(input: {
    gameId: string;
    rootFrameIndex: unknown;
    expectedBoardVersion: unknown;
    moves: unknown;
  }): {
    gameId: string;
    rootFrameIndex: number;
    expectedBoardVersion: number;
    moves: string[];
  } {
    if (!Number.isInteger(input.rootFrameIndex)) {
      throw new ServiceError(
        400,
        "INVALID_REPLAY_VARIATION_ROOT",
        "rootFrameIndex must be an integer",
      );
    }
    if (!Number.isInteger(input.expectedBoardVersion)) {
      throw new ServiceError(
        400,
        "INVALID_BOARD_VERSION",
        "expectedBoardVersion must be an integer",
      );
    }
    if (!Array.isArray(input.moves)) {
      throw new ServiceError(
        400,
        "INVALID_REPLAY_VARIATION_MOVES",
        "moves must be an array of ICCS moves",
      );
    }
    if (input.moves.length > MAX_REPLAY_VARIATION_PLIES) {
      throw new ServiceError(
        400,
        "REPLAY_VARIATION_TOO_LONG",
        `A replay variation may contain at most ${MAX_REPLAY_VARIATION_PLIES} moves`,
      );
    }
    const moves = input.moves.map((candidate, index) => {
      if (
        typeof candidate !== "string" ||
        !/^[a-i][0-9][a-i][0-9]$/iu.test(candidate.trim())
      ) {
        throw new ServiceError(
          400,
          "INVALID_REPLAY_VARIATION_MOVE",
          `moves[${index}] must use ICCS, for example h2e2`,
        );
      }
      return candidate.trim().toLowerCase();
    });
    return {
      gameId: input.gameId,
      rootFrameIndex: input.rootFrameIndex as number,
      expectedBoardVersion: input.expectedBoardVersion as number,
      moves,
    };
  }

  private replayPowerProfile(value: unknown): ReplayPowerProfile {
    if (value !== "max" && value !== "normal") {
      throw new ServiceError(
        400,
        "INVALID_REPLAY_POWER_PROFILE",
        "powerProfile must be max or normal",
      );
    }
    return value;
  }

  private requireGame(id: string): PersistedGame {
    const game = this.database.getGame(id);
    if (!game) throw new ServiceError(404, "GAME_NOT_FOUND", "Game not found");
    return game;
  }

  private replayFrame(gameId: string, frameIndex: number): ReplayFrameContext {
    const game = this.requireGame(gameId);
    const moves = this.database.listMoves(gameId);
    const totalFrames = moves.length;
    if (frameIndex < 0 || frameIndex > totalFrames) {
      throw new ServiceError(
        422,
        "REPLAY_FRAME_OUT_OF_RANGE",
        `frameIndex must be between 0 and ${totalFrames}`,
      );
    }

    const current = frameIndex > 0 ? moves[frameIndex - 1] : undefined;
    const previous = frameIndex > 1 ? moves[frameIndex - 2] : undefined;
    const fen = current?.afterFen ?? game.initialFen;
    const boardVersion =
      frameIndex === totalFrames
        ? game.boardVersion
        : (current?.boardVersion ?? 0);
    const prefix = moves.slice(0, frameIndex);
    const position = this.core.inspect(fen, this.coreHistory(game, prefix));
    const visibleMessages = this.database.listMessagesThroughVersion(
      gameId,
      boardVersion,
      30,
    );

    return {
      gameId,
      frameIndex,
      totalFrames,
      boardVersion,
      fen,
      turn: position.turn,
      phase: position.phase,
      gameStatus: frameIndex === totalFrames ? game.status : "active",
      positionStatus: position.status,
      outcome: frameIndex === totalFrames ? game.outcome : null,
      currentMove: current ? toReplayVerifiedMove(current) : null,
      previousMove: previous ? toReplayVerifiedMove(previous) : null,
      visibleMessages,
    };
  }

  private validateReplayDiscussion(
    value: unknown,
    totalFrames: number,
  ): ReplayDiscussionMessage[] {
    if (!Array.isArray(value) || value.length > 12) {
      throw new ServiceError(
        400,
        "INVALID_REPLAY_DISCUSSION",
        "recentDiscussion must contain at most 12 messages",
      );
    }
    return value.map((candidate) => {
      if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) {
        throw new ServiceError(
          400,
          "INVALID_REPLAY_DISCUSSION",
          "Each replay discussion item must be an object",
        );
      }
      const item = candidate as Record<string, unknown>;
      if (
        Object.keys(item).some(
          (key) => !["role", "content", "frameIndex"].includes(key),
        ) ||
        (item.role !== "user" && item.role !== "companion") ||
        typeof item.content !== "string" ||
        !item.content.trim() ||
        item.content.length > 1000 ||
        !Number.isInteger(item.frameIndex) ||
        (item.frameIndex as number) < 0 ||
        (item.frameIndex as number) > totalFrames
      ) {
        throw new ServiceError(
          400,
          "INVALID_REPLAY_DISCUSSION",
          "Replay discussion items require role, content, and an in-range frameIndex",
        );
      }
      return {
        role: item.role,
        content: item.content.trim(),
        frameIndex: item.frameIndex as number,
      };
    });
  }

  private coreHistory(
    game: PersistedGame,
    moves = this.database.listMoves(game.id),
  ): { gameId: string; initialFen: string; moveHistory: string[] } {
    return {
      gameId: game.id,
      initialFen: game.initialFen,
      moveHistory: moves.map((move) => move.iccs),
    };
  }

  private rememberCompletedGame(
    game: PersistedGame,
    explicitEnding?: string,
  ): void {
    const alreadyRemembered = this.database
      .listMemories({ kind: "game-event", limit: 500 })
      .some((memory) => memory.sourceGameId === game.id);
    if (alreadyRemembered) return;

    const moves = this.database.listMoves(game.id);
    if (moves.length === 0) return;
    const rounds = Math.ceil(moves.length / 2);
    const winner = game.coreStatus.winner;
    const ending =
      explicitEnding ??
      (game.status === "resigned"
        ? "用户选择认输"
        : winner === game.userColor
          ? "用户获胜"
          : winner
            ? "DS 娘获胜"
            : "双方和棋");
    const finalMove = moves.at(-1)?.notation ?? "无";
    const memory = this.database.addMemory({
      kind: "game-event",
      sourceGameId: game.id,
      importance: 0.58,
      content: `共同对局在第 ${rounds} 回合结束：${ending}；最后一手是${finalMove}。`,
    });
    this.publishMemoryChange("created", memory);

    const current = this.database.getRelationshipSummary();
    const sharedGames = current.sharedGames + 1;
    const summary =
      sharedGames <= 3
        ? "你们已经一起走完几盘棋，正在熟悉彼此的节奏。"
        : "你们已经形成稳定的对局节奏，DS 娘会留意你的开局习惯和低落信号。";
    const relationship = this.database.advanceRelationship(summary);
    this.events.publish({
      type: "settings.changed",
      gameId: null,
      boardVersion: 0,
      payload: { relationship },
    });
  }

  private publishMemoryChange(
    action: "created" | "updated",
    memory: MemoryRecord,
  ): void {
    const game = memory.sourceGameId
      ? this.database.getGame(memory.sourceGameId)
      : null;
    this.events.publish({
      type: "memory.changed",
      gameId: memory.sourceGameId,
      boardVersion: game?.boardVersion ?? 0,
      payload: { action, memory },
    });
  }

  private providerChatStream(
    input: ChatReplyInput,
    config: ProviderConfig,
    signal?: AbortSignal,
  ): CompanionProviderStream {
    if (this.provider.streamChatReply) {
      return this.provider.streamChatReply(input, config, signal);
    }
    const provider = this.provider;
    return (async function* (): CompanionProviderStream {
      const generated = await awaitWithAbort(
        provider.generateChatReply(input, config),
        signal,
      );
      if (signal?.aborted) throw streamAbortError();
      yield { type: "content-delta", delta: generated.content };
      return {
        ...generated,
        reasoningTruncated: false,
        upstreamComplete: !generated.usedFallback,
      };
    })();
  }

  private providerReplayChatStream(
    input: ReplayChatReplyInput,
    config: ProviderConfig,
    signal?: AbortSignal,
  ): CompanionProviderStream {
    if (this.provider.streamReplayChatReply) {
      return this.provider.streamReplayChatReply(input, config, signal);
    }
    const provider = this.provider;
    return (async function* (): CompanionProviderStream {
      const generated = await awaitWithAbort(
        provider.generateReplayChatReply(input, config),
        signal,
      );
      if (signal?.aborted) throw streamAbortError();
      yield { type: "content-delta", delta: generated.content };
      return {
        ...generated,
        reasoningTruncated: false,
        upstreamComplete: !generated.usedFallback,
      };
    })();
  }

  private async withGameLock<T>(
    gameId: string,
    work: () => Promise<T>,
  ): Promise<T> {
    const previous = this.gameLocks.get(gameId) ?? Promise.resolve();
    let release = (): void => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const current = previous.then(() => gate);
    this.gameLocks.set(gameId, current);
    await previous;
    try {
      return await work();
    } finally {
      release();
      if (this.gameLocks.get(gameId) === current) {
        this.gameLocks.delete(gameId);
      }
    }
  }
}
