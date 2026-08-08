import type {
  AffectState,
  ChatStreamMeta,
  ChatStreamMode,
  ChatStreamResult,
  Expression,
  GameArchiveItem,
  GameSnapshot,
  MemoryItem,
  OpeningImportFormat,
  OpeningImportRecord,
  OpeningImportResult,
  PikafishSettings,
  PikafishStatus,
  ProviderCredentialStatus,
  ProviderModelCatalog,
  ProviderSettings,
  ReplayChatReply,
  ReplayAnalysisReport,
  ReplayDiscussionTurn,
  ReplayVariationHint,
  ReplayVariationPosition,
  ReplayVariationPowerProfile,
  ServerEvent,
  TimelineMessage,
} from "./types";
import {
  INITIAL_CHAT_STREAM_STATE,
  createSseParser,
  reduceChatStream,
  type ChatStreamUpdate,
  type ParsedSseEvent,
} from "./chat-stream";

const jsonHeaders = { "content-type": "application/json" };

export type LanAccessStatus = {
  required: boolean;
  paired: boolean;
};

type RawGame = {
  id: string;
  status: "active" | "resigned" | "finished";
  fen: string;
  initialFen: string;
  boardVersion: number;
  userColor: "red" | "black";
  turn: "red" | "black";
  coreStatus: { state: string; winner?: "red" | "black"; check?: boolean };
  outcome: Record<string, unknown> | null;
  challengeState: "normal" | "encouraging" | "recovery";
  affect: AffectState;
  createdAt: string;
  updatedAt: string;
};

type RawMove = {
  id: string;
  ply: number;
  actor: "user" | "companion";
  iccs: string;
  notation: string;
  beforeFen: string;
  afterFen: string;
  boardVersion: number;
  phase: "opening" | "middle" | "end";
  tags: string[];
  evaluationDelta?: number;
  reason?: string;
  createdAt: string;
};

type RawMessage = {
  id: string;
  role: "user" | "companion" | "system";
  kind: "chat" | "move-reaction" | "move-line" | "system";
  content: string;
  boardVersion: number | null;
  expression: string | null;
  stale: boolean;
  createdAt: string;
};

type RawGameView = {
  game: RawGame;
  moves: RawMove[];
  messages: RawMessage[];
  legalMoves?: string[];
};

type RawMemory = {
  id: string;
  kind: MemoryItem["kind"];
  content: string;
  createdAt: string;
  updatedAt: string;
};

type RawProviderSettings = {
  baseUrl: string;
  model: string;
  timeoutMs: number;
};

type RawChatStreamMeta = {
  requestId: string;
  mode: ChatStreamMode;
  gameId: string;
  boardVersion: number;
  userMessage?: RawMessage;
  frameIndex?: number;
  totalFrames?: number;
};

type RawChatStreamDone = {
  requestId: string;
  mode: ChatStreamMode;
  gameId: string;
  boardVersion: number;
  content: string;
  expression: string;
  usedFallback: boolean;
  reasoningTruncated: boolean;
  upstreamComplete: boolean;
  stale?: boolean;
  userMessage?: RawMessage;
  companionMessage?: RawMessage;
  frameIndex?: number;
  totalFrames?: number;
  fen?: string;
  turn?: "red" | "black";
};

type ChatStreamCallbacks = {
  onMeta?: (meta: ChatStreamMeta) => void;
  onUpdate: (update: ChatStreamUpdate) => void;
};

async function responseError(response: Response) {
  const body = (await response.json().catch(() => null)) as
    | { error?: string | { code?: string; message?: string } }
    | null;
  const message =
    typeof body?.error === "string" ? body.error : body?.error?.message;
  const code = typeof body?.error === "object" ? body.error.code : undefined;
  return new ApiError(
    response.status,
    message ?? `请求失败（${response.status}）`,
    code,
  );
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const hasBody = init?.body !== undefined && init.body !== null;
  const response = await fetch(path, {
    ...init,
    headers: {
      ...(hasBody ? jsonHeaders : {}),
      ...(init?.headers ?? {}),
    },
  });

  if (!response.ok) {
    throw await responseError(response);
  }

  if (response.status === 204) return undefined as T;
  return (await response.json()) as T;
}

export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly code?: string,
  ) {
    super(message);
    this.name = "ApiError";
  }
}

function isLanAccessStatus(value: unknown): value is LanAccessStatus {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const status = value as Partial<LanAccessStatus>;
  return typeof status.required === "boolean" && typeof status.paired === "boolean";
}

function safeLanAccessError(response: Response) {
  if (response.status === 400) {
    return new ApiError(400, "配对请求无效，请重新输入。", "INVALID_LAN_PAIRING_REQUEST");
  }
  if (response.status === 401 || response.status === 403) {
    return new ApiError(401, "配对码不正确或已经失效，请查看主机终端。", "LAN_PAIRING_FAILED");
  }
  if (response.status === 429) {
    return new ApiError(429, "尝试次数太多，请稍等片刻再试。", "LAN_PAIRING_RATE_LIMITED");
  }
  return new ApiError(response.status, "主机暂时无法完成配对，请稍后重试。", "LAN_PAIRING_UNAVAILABLE");
}

async function readLanAccessStatus(response: Response) {
  if (!response.ok) throw safeLanAccessError(response);
  const value = (await response.json().catch(() => null)) as unknown;
  if (!isLanAccessStatus(value)) {
    throw new ApiError(502, "主机返回了无法识别的配对状态，请重试。", "INVALID_LAN_PAIRING_RESPONSE");
  }
  return value;
}

async function getLanAccessStatus(signal?: AbortSignal) {
  const response = await fetch("/api/lan/status", {
    signal,
    cache: "no-store",
    credentials: "include",
  });
  return readLanAccessStatus(response);
}

async function pairLanDevice(token: string, signal?: AbortSignal) {
  const response = await fetch("/api/lan/pair", {
    method: "POST",
    signal,
    cache: "no-store",
    credentials: "include",
    headers: jsonHeaders,
    body: JSON.stringify({ token }),
  });
  return readLanAccessStatus(response);
}

function normalizeExpression(value: string | null | undefined): Expression {
  if (
    value === "happy" ||
    value === "smug" ||
    value === "thinking" ||
    value === "tense" ||
    value === "hurt" ||
    value === "comfort"
  ) {
    return value;
  }
  return "happy";
}

function fallbackExpression(game: RawGame): Expression {
  if (game.turn === "black" && game.status === "active") return "thinking";
  if (game.affect.userDistressConfidence > 0.62) return "comfort";
  if (game.affect.tension > 0.68) return "tense";
  if (game.affect.frustration > 0.6) return "hurt";
  if (game.affect.confidence > 0.67) return "smug";
  return "happy";
}

function statusOf(game: RawGame): GameSnapshot["status"] {
  if (game.status === "resigned") return "resigned";
  if (game.coreStatus.state === "draw-repetition") return "draw";
  if (game.status === "finished" || game.coreStatus.state !== "active") {
    if (game.coreStatus.winner === "red") return "red_won";
    if (game.coreStatus.winner === "black") return "black_won";
    if (game.coreStatus.state === "draw-repetition" || game.coreStatus.state === "stalemate") {
      return "draw";
    }
    return "finished";
  }
  return "playing";
}

function statusText(game: RawGame, expression: Expression) {
  if (game.status !== "active") return "把这一盘好好收起来";
  if (game.turn === "black") return "认真看着你这一步";
  const labels: Record<Expression, string> = {
    happy: "兴致很好，等你落子",
    smug: "看起来有一点得意",
    thinking: "还在琢磨刚才的变化",
    tense: "局面让她认真起来了",
    hurt: "嘴上不说，心里有点不服",
    comfort: "把较真先收了起来",
  };
  return labels[expression];
}

function normalizeMessage(message: RawMessage): TimelineMessage {
  return {
    id: message.id,
    role: message.role === "system" ? "game" : message.role,
    text: message.content,
    expression:
      message.role === "companion"
        ? normalizeExpression(message.expression)
        : undefined,
    boardVersion: message.boardVersion ?? undefined,
    createdAt: message.createdAt,
  };
}

function normalizeView(view: RawGameView): GameSnapshot {
  const activeMessages = view.messages.filter((message) => !message.stale);
  const lastCompanion = [...activeMessages]
    .reverse()
    .find((message) => message.role === "companion" && message.expression);
  const expression = lastCompanion
    ? normalizeExpression(lastCompanion.expression)
    : fallbackExpression(view.game);
  const messages = activeMessages.map(normalizeMessage);

  return {
    id: view.game.id,
    fen: view.game.fen,
    initialFen: view.game.initialFen,
    boardVersion: view.game.boardVersion,
    sequence: view.game.boardVersion,
    userColor: view.game.userColor,
    turn: view.game.turn,
    status: statusOf(view.game),
    legalMoves: view.game.turn === view.game.userColor ? (view.legalMoves ?? []) : [],
    lastMove: view.moves.at(-1)?.iccs,
    moves: view.moves.map((move) => ({
      id: move.id,
      ply: move.ply,
      boardVersion: move.boardVersion,
      iccs: move.iccs,
      notation: move.notation,
      side: move.actor === "user" ? view.game.userColor : view.game.userColor === "red" ? "black" : "red",
      beforeFen: move.beforeFen,
      afterFen: move.afterFen,
      phase: move.phase,
      tags: move.tags,
      evaluationDelta: move.evaluationDelta,
      reason: move.reason,
      createdAt: move.createdAt,
    })),
    messages,
    affect: view.game.affect,
    challengeState: view.game.challengeState,
    expression,
    statusText: statusText(view.game, expression),
    createdAt: view.game.createdAt,
    updatedAt: view.game.updatedAt,
  };
}

async function getGame(gameId: string, signal?: AbortSignal) {
  return normalizeView(
    await request<RawGameView>(`/api/games/${gameId}`, { signal }),
  );
}

function parseSseData(event: ParsedSseEvent): Record<string, unknown> {
  try {
    const value = JSON.parse(event.data) as unknown;
    if (value && typeof value === "object" && !Array.isArray(value)) {
      return value as Record<string, unknown>;
    }
  } catch {
    // The caller maps malformed stream data to one stable local error.
  }
  throw new Error("模型回复流格式不正确");
}

function rawMessage(value: unknown): RawMessage | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const message = value as Partial<RawMessage>;
  if (
    typeof message.id !== "string" ||
    (message.role !== "user" && message.role !== "companion" && message.role !== "system") ||
    typeof message.content !== "string" ||
    typeof message.createdAt !== "string"
  ) {
    return undefined;
  }
  return {
    id: message.id,
    role: message.role,
    kind: message.kind ?? "chat",
    content: message.content,
    boardVersion:
      typeof message.boardVersion === "number" ? message.boardVersion : null,
    expression:
      typeof message.expression === "string" ? message.expression : null,
    stale: message.stale === true,
    createdAt: message.createdAt,
  };
}

function streamIdentityMatches(
  value: Record<string, unknown>,
  expected: {
    mode: ChatStreamMode;
    gameId: string;
    boardVersion: number;
    frameIndex?: number;
  },
) {
  return (
    value.mode === expected.mode &&
    value.gameId === expected.gameId &&
    value.boardVersion === expected.boardVersion &&
    (expected.mode !== "replay" || value.frameIndex === expected.frameIndex)
  );
}

async function consumeChatEventStream(
  path: string,
  body: Record<string, unknown>,
  expected: {
    mode: ChatStreamMode;
    gameId: string;
    boardVersion: number;
    frameIndex?: number;
  },
  callbacks: ChatStreamCallbacks,
  signal?: AbortSignal,
): Promise<ChatStreamResult> {
  const response = await fetch(path, {
    method: "POST",
    signal,
    headers: {
      ...jsonHeaders,
      accept: "text/event-stream",
    },
    body: JSON.stringify(body),
  });
  if (!response.ok) throw await responseError(response);
  if (!response.headers.get("content-type")?.toLowerCase().includes("text/event-stream")) {
    throw new Error("本地服务没有返回可读取的流式回复");
  }
  if (!response.body) throw new Error("本地服务没有返回回复内容");

  let meta: RawChatStreamMeta | null = null;
  let streamState = { ...INITIAL_CHAT_STREAM_STATE };
  let result: ChatStreamResult | null = null;

  function requireRequestId(value: Record<string, unknown>) {
    if (!meta || value.requestId !== meta.requestId) {
      throw new Error("模型回复流与当前请求不匹配");
    }
  }

  const parser = createSseParser((event) => {
    if (result || !event.data) return;
    const value = parseSseData(event);
    if (event.event === "meta") {
      if (
        meta ||
        typeof value.requestId !== "string" ||
        !value.requestId ||
        !streamIdentityMatches(value, expected)
      ) {
        throw new Error("模型回复流与当前棋局不匹配");
      }
      meta = {
        requestId: value.requestId,
        mode: expected.mode,
        gameId: expected.gameId,
        boardVersion: expected.boardVersion,
        ...(typeof value.frameIndex === "number" ? { frameIndex: value.frameIndex } : {}),
        ...(typeof value.totalFrames === "number" ? { totalFrames: value.totalFrames } : {}),
        ...(rawMessage(value.userMessage) ? { userMessage: rawMessage(value.userMessage) } : {}),
      };
      callbacks.onMeta?.({
        requestId: meta.requestId,
        mode: meta.mode,
        gameId: meta.gameId,
        boardVersion: meta.boardVersion,
        ...(meta.frameIndex === undefined ? {} : { frameIndex: meta.frameIndex }),
        ...(meta.totalFrames === undefined ? {} : { totalFrames: meta.totalFrames }),
        ...(meta.userMessage ? { userMessage: normalizeMessage(meta.userMessage) } : {}),
      });
      return;
    }

    if (event.event === "reasoning-delta") {
      requireRequestId(value);
      if (typeof value.delta !== "string") throw new Error("模型思考流格式不正确");
      const update: ChatStreamUpdate = { type: "reasoning.delta", delta: value.delta };
      streamState = reduceChatStream(streamState, update);
      callbacks.onUpdate(update);
      return;
    }

    if (event.event === "content-delta") {
      requireRequestId(value);
      if (
        typeof value.delta !== "string" ||
        (value.reset !== undefined && typeof value.reset !== "boolean")
      ) {
        throw new Error("模型正文流格式不正确");
      }
      const update: ChatStreamUpdate = {
        type: "content.delta",
        delta: value.delta,
        ...(value.reset === true ? { reset: true } : {}),
      };
      streamState = reduceChatStream(streamState, update);
      callbacks.onUpdate(update);
      return;
    }

    if (event.event === "error") {
      requireRequestId(value);
      const message = typeof value.message === "string" ? value.message : "模型回复中断了";
      const code = typeof value.code === "string" ? value.code : undefined;
      callbacks.onUpdate({ type: "message.error", message });
      throw new ApiError(502, message, code);
    }

    if (event.event !== "done") return;
    requireRequestId(value);
    if (
      !streamIdentityMatches(value, expected) ||
      typeof value.content !== "string" ||
      typeof value.expression !== "string" ||
      typeof value.usedFallback !== "boolean" ||
      typeof value.reasoningTruncated !== "boolean" ||
      typeof value.upstreamComplete !== "boolean"
    ) {
      throw new Error("模型完成消息与当前棋局不匹配");
    }
    const doneCompanion = rawMessage(value.companionMessage);
    if (
      (value.stale !== undefined && typeof value.stale !== "boolean") ||
      value.stale === true ||
      doneCompanion?.stale === true
    ) {
      throw new ApiError(409, "棋局已经变化，这条回复已替你收起。", "STALE_CHAT_REPLY");
    }
    const expression = normalizeExpression(value.expression);
    const complete: ChatStreamUpdate = {
      type: "message.complete",
      content: value.content,
      reasoning: value.usedFallback ? "" : streamState.reasoning,
      expression,
      usedFallback: value.usedFallback,
    };
    streamState = reduceChatStream(streamState, complete);
    callbacks.onUpdate(complete);

    const user = rawMessage(value.userMessage) ?? meta?.userMessage;
    const companion = doneCompanion;
    const companionMessage: TimelineMessage = companion
      ? {
          ...normalizeMessage(companion),
          text: value.content,
          expression,
          reasoning: streamState.reasoning || undefined,
          localFallback: value.usedFallback,
        }
      : {
          id: `stream-companion-${meta!.requestId}`,
          role: "companion",
          text: value.content,
          expression,
          reasoning: streamState.reasoning || undefined,
          localFallback: value.usedFallback,
          createdAt: new Date().toISOString(),
        };
    result = {
      requestId: meta!.requestId,
      mode: expected.mode,
      gameId: expected.gameId,
      boardVersion: expected.boardVersion,
      content: value.content,
      reasoning: streamState.reasoning,
      expression,
      usedFallback: value.usedFallback,
      reasoningTruncated: value.reasoningTruncated,
      upstreamComplete: value.upstreamComplete,
      ...(typeof value.frameIndex === "number" ? { frameIndex: value.frameIndex } : {}),
      ...(typeof value.totalFrames === "number" ? { totalFrames: value.totalFrames } : {}),
      ...(typeof value.fen === "string" ? { fen: value.fen } : {}),
      ...(value.turn === "red" || value.turn === "black" ? { turn: value.turn } : {}),
      ...(user ? { userMessage: normalizeMessage(user) } : {}),
      ...(companionMessage ? { companionMessage } : {}),
    };
  });

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      parser.push(decoder.decode(chunk.value, { stream: true }));
    }
    parser.push(decoder.decode());
    parser.finish();
  } catch (error) {
    await reader.cancel().catch(() => undefined);
    throw error;
  } finally {
    reader.releaseLock();
  }

  if (signal?.aborted) throw new DOMException("The operation was aborted", "AbortError");
  if (!result) throw new Error(meta ? "模型回复没有完整结束" : "模型回复没有开始");
  return result;
}

async function legacyChat(
  gameId: string,
  text: string,
  signal?: AbortSignal,
) {
  const response = await request<{ usedFallback?: boolean }>(`/api/games/${gameId}/chat`, {
    method: "POST",
    signal,
    body: JSON.stringify({ message: text }),
  });
  const snapshot = await getGame(gameId, signal);
  if (response.usedFallback !== true) return snapshot;
  const lastCompanionIndex = snapshot.messages.findLastIndex(
    (message) => message.role === "companion",
  );
  if (lastCompanionIndex < 0) return snapshot;
  return {
    ...snapshot,
    messages: snapshot.messages.map((message, index) =>
      index === lastCompanionIndex ? { ...message, localFallback: true } : message,
    ),
  };
}

async function legacyReplayChat(
  gameId: string,
  frameIndex: number,
  message: string,
  recentDiscussion: ReplayDiscussionTurn[],
  signal?: AbortSignal,
): Promise<ReplayChatReply> {
  const result = await request<Omit<ReplayChatReply, "expression"> & {
    expression: string;
  }>(`/api/games/${gameId}/replay/chat`, {
    method: "POST",
    signal,
    body: JSON.stringify({
      frameIndex,
      message,
      recentDiscussion: recentDiscussion.slice(-12),
    }),
  });
  return {
    ...result,
    expression: normalizeExpression(result.expression),
  };
}

export const api = {
  lanStatus: getLanAccessStatus,

  pairLan: pairLanDevice,

  health: () =>
    request<{ ok: boolean; apiKeyConfigured: boolean }>("/health"),

  currentGame: async () =>
    normalizeView(await request<RawGameView>("/api/games/latest")),

  getGame,

  gameArchive: async (limit = 30) => {
    const safeLimit = Math.max(1, Math.min(50, Math.trunc(limit)));
    return request<{ games: GameArchiveItem[] }>(`/api/games?limit=${safeLimit}`);
  },

  createGame: async () =>
    normalizeView(
      await request<RawGameView>("/api/games", {
        method: "POST",
        body: JSON.stringify({ userColor: "red" }),
      }),
    ),

  move: async (gameId: string, move: string, boardVersion: number) => {
    await request(`/api/games/${gameId}/moves`, {
      method: "POST",
      body: JSON.stringify({ move, expectedBoardVersion: boardVersion }),
    });
    return getGame(gameId);
  },

  undo: async (gameId: string, boardVersion: number) =>
    normalizeView(
      await request<RawGameView>(`/api/games/${gameId}/undo`, {
        method: "POST",
        body: JSON.stringify({ expectedBoardVersion: boardVersion }),
      }),
    ),

  resign: async (gameId: string, boardVersion: number) =>
    normalizeView(
      await request<RawGameView>(`/api/games/${gameId}/resign`, {
        method: "POST",
        body: JSON.stringify({ expectedBoardVersion: boardVersion }),
      }),
    ),

  restart: async (gameId: string) =>
    normalizeView(
      await request<RawGameView>(`/api/games/${gameId}/restart`, {
        method: "POST",
        body: "{}",
      }),
    ),

  chat: legacyChat,

  chatStream: async (
    gameId: string,
    text: string,
    boardVersion: number,
    callbacks: ChatStreamCallbacks,
    signal?: AbortSignal,
  ): Promise<ChatStreamResult> => {
    try {
      return await consumeChatEventStream(
        `/api/games/${gameId}/chat/stream`,
        { message: text, expectedBoardVersion: boardVersion },
        { mode: "active", gameId, boardVersion },
        callbacks,
        signal,
      );
    } catch (error) {
      if (!(error instanceof ApiError) || (error.status !== 404 && error.status !== 406)) {
        throw error;
      }
      const snapshot = await legacyChat(gameId, text, signal);
      const companion = [...snapshot.messages]
        .reverse()
        .find((message) => message.role === "companion");
      const user = [...snapshot.messages]
        .reverse()
        .find((message) => message.role === "user");
      if (!companion) throw new Error("本地陪伴回复没有生成");
      const usedFallback = companion.localFallback === true;
      callbacks.onUpdate({ type: "content.delta", delta: companion.text, reset: true });
      callbacks.onUpdate({
        type: "message.complete",
        content: companion.text,
        reasoning: "",
        expression: companion.expression ?? snapshot.expression,
        usedFallback,
      });
      return {
        requestId: `legacy-active-${Date.now()}`,
        mode: "active",
        gameId,
        boardVersion: snapshot.boardVersion,
        content: companion.text,
        reasoning: "",
        expression: companion.expression ?? snapshot.expression,
        usedFallback,
        reasoningTruncated: false,
        upstreamComplete: true,
        ...(user ? { userMessage: user } : {}),
        companionMessage: companion,
        legacySnapshot: snapshot,
      };
    }
  },

  replayChat: legacyReplayChat,

  replayChatStream: async (
    gameId: string,
    frameIndex: number,
    message: string,
    recentDiscussion: ReplayDiscussionTurn[],
    boardVersion: number,
    callbacks: ChatStreamCallbacks,
    signal?: AbortSignal,
  ): Promise<ChatStreamResult> => {
    try {
      return await consumeChatEventStream(
        `/api/games/${gameId}/replay/chat/stream`,
        {
          frameIndex,
          message,
          recentDiscussion: recentDiscussion.slice(-12),
        },
        { mode: "replay", gameId, boardVersion, frameIndex },
        callbacks,
        signal,
      );
    } catch (error) {
      if (!(error instanceof ApiError) || (error.status !== 404 && error.status !== 406)) {
        throw error;
      }
      const reply = await legacyReplayChat(
        gameId,
        frameIndex,
        message,
        recentDiscussion,
        signal,
      );
      callbacks.onUpdate({ type: "content.delta", delta: reply.content, reset: true });
      callbacks.onUpdate({
        type: "message.complete",
        content: reply.content,
        reasoning: "",
        expression: reply.expression,
        usedFallback: reply.usedFallback,
      });
      return {
        requestId: `legacy-replay-${Date.now()}`,
        mode: "replay",
        gameId,
        boardVersion: reply.boardVersion,
        frameIndex: reply.frameIndex,
        totalFrames: reply.totalFrames,
        fen: reply.fen,
        turn: reply.turn,
        content: reply.content,
        reasoning: "",
        expression: reply.expression,
        usedFallback: reply.usedFallback,
        reasoningTruncated: false,
        upstreamComplete: true,
      };
    }
  },

  replayAnalysis: (gameId: string, signal?: AbortSignal) =>
    request<ReplayAnalysisReport>(`/api/games/${gameId}/replay/analysis`, {
      signal,
      cache: "no-store",
    }),

  startReplayAnalysis: (
    gameId: string,
    options: { force?: boolean } = {},
    signal?: AbortSignal,
  ) =>
    request<ReplayAnalysisReport>(`/api/games/${gameId}/replay/analysis`, {
      method: "POST",
      signal,
      cache: "no-store",
      body: JSON.stringify(options.force ? { force: true } : {}),
    }),

  cancelReplayAnalysis: (gameId: string, analysisId: string) =>
    request<{ gameId: string; analysisId: string; cancelled: true }>(
      `/api/games/${gameId}/replay/analysis/${analysisId}`,
      {
        method: "DELETE",
        cache: "no-store",
      },
    ),

  replayVariationPosition: (
    gameId: string,
    input: {
      rootFrameIndex: number;
      expectedBoardVersion: number;
      moves: string[];
    },
    signal?: AbortSignal,
  ) =>
    request<ReplayVariationPosition>(
      `/api/games/${gameId}/replay/variation/position`,
      {
        method: "POST",
        signal,
        cache: "no-store",
        body: JSON.stringify(input),
      },
    ),

  replayVariationHint: (
    gameId: string,
    input: {
      rootFrameIndex: number;
      expectedBoardVersion: number;
      moves: string[];
      powerProfile: ReplayVariationPowerProfile;
    },
    signal?: AbortSignal,
  ) =>
    request<ReplayVariationHint>(
      `/api/games/${gameId}/replay/variation/hint`,
      {
        method: "POST",
        signal,
        cache: "no-store",
        body: JSON.stringify(input),
      },
    ),

  memories: async () => {
    const result = await request<{ memories: RawMemory[] }>("/api/memories");
    return { items: result.memories };
  },

  updateMemory: (id: string, content: string) =>
    request<MemoryItem>(`/api/memories/${id}`, {
      method: "PATCH",
      body: JSON.stringify({ content }),
    }),

  deleteMemory: async (id: string) => {
    await request<void>(`/api/memories/${id}`, { method: "DELETE" });
    return { ok: true as const };
  },

  clearMemories: async () => {
    await request<{ deleted: number }>("/api/memories", { method: "DELETE" });
    return { ok: true as const };
  },

  clearAllData: async () => {
    await request<void>("/api/data", {
      method: "DELETE",
      body: JSON.stringify({ confirm: "CLEAR_ALL_LOCAL_DATA" }),
    });
    return { ok: true as const };
  },

  importOpenings: (input: {
    format: OpeningImportFormat;
    content: string;
    sourceName?: string;
  }) =>
    request<OpeningImportResult>("/api/openings/import", {
      method: "POST",
      body: JSON.stringify(input),
    }),

  openingImports: () =>
    request<{ imports: OpeningImportRecord[] }>("/api/openings/imports"),

  providerCredential: () =>
    request<ProviderCredentialStatus>("/api/settings/provider/credential", {
      cache: "no-store",
    }),

  updateProviderCredential: (baseUrl: string, apiKey: string) =>
    request<ProviderCredentialStatus>("/api/settings/provider/credential", {
      method: "PUT",
      cache: "no-store",
      body: JSON.stringify({ baseUrl, apiKey }),
    }),

  deleteProviderCredential: () =>
    request<ProviderCredentialStatus>("/api/settings/provider/credential", {
      method: "DELETE",
      cache: "no-store",
    }),

  discoverProviderModels: (
    input: { baseUrl: string; apiKey?: string; timeoutMs?: number },
    signal?: AbortSignal,
  ) =>
    request<ProviderModelCatalog>("/api/settings/provider/models", {
      method: "POST",
      cache: "no-store",
      signal,
      body: JSON.stringify(input),
    }),

  settings: async (): Promise<ProviderSettings> => {
    const [provider, companion, credential] = await Promise.all([
      request<RawProviderSettings>("/api/settings/provider"),
      request<{ empathyEnabled: boolean }>("/api/settings/companion"),
      request<ProviderCredentialStatus>("/api/settings/provider/credential", {
        cache: "no-store",
      }),
    ]);
    return {
      ...provider,
      empathyEnabled: companion.empathyEnabled,
      credential,
    };
  },

  updateSettings: async (
    settings: Omit<ProviderSettings, "credential">,
  ): Promise<ProviderSettings> => {
    const [provider] = await Promise.all([
      request<RawProviderSettings>("/api/settings/provider", {
        method: "PUT",
        body: JSON.stringify({
          baseUrl: settings.baseUrl,
          model: settings.model,
          timeoutMs: settings.timeoutMs,
        }),
      }),
      request<{ empathyEnabled: boolean }>("/api/settings/companion", {
        method: "PUT",
        body: JSON.stringify({ empathyEnabled: settings.empathyEnabled }),
      }),
    ]);
    const credential = await request<ProviderCredentialStatus>(
      "/api/settings/provider/credential",
      { cache: "no-store" },
    );
    return {
      ...provider,
      empathyEnabled: settings.empathyEnabled,
      credential,
    };
  },

  pikafishSettings: () =>
    request<PikafishSettings>("/api/settings/pikafish", { cache: "no-store" }),

  pikafishStatus: async (): Promise<PikafishStatus> => {
    const status = await request<PikafishStatus>("/api/settings/pikafish/status", {
      cache: "no-store",
    });
    return { state: status.state, available: status.available };
  },

  updatePikafishSettings: (settings: PikafishSettings) =>
    request<PikafishSettings>("/api/settings/pikafish", {
      method: "PUT",
      cache: "no-store",
      body: JSON.stringify(settings),
    }),
};

export function subscribeToGame(
  gameId: string,
  onEvent: (event: ServerEvent) => void,
  onConnectionChange: (connected: boolean) => void,
) {
  const protocol = window.location.protocol === "https:" ? "wss:" : "ws:";
  const url = `${protocol}//${window.location.host}/ws?gameId=${gameId}`;
  let socket: WebSocket | null = null;
  let reconnectTimer: number | undefined;
  let heartbeatTimer: number | undefined;
  let retry = 0;
  let disposed = false;

  const clearHeartbeat = () => {
    if (heartbeatTimer !== undefined) window.clearInterval(heartbeatTimer);
    heartbeatTimer = undefined;
  };

  const connect = () => {
    if (disposed) return;
    socket = new WebSocket(url);
    socket.addEventListener("open", () => {
      retry = 0;
      onConnectionChange(true);
      clearHeartbeat();
      heartbeatTimer = window.setInterval(() => {
        if (socket?.readyState === WebSocket.OPEN) {
          socket.send(JSON.stringify({ type: "ping" }));
        }
      }, 20_000);
    });
    socket.addEventListener("close", () => {
      clearHeartbeat();
      onConnectionChange(false);
      if (disposed) return;
      const delay = Math.min(10_000, 600 * 2 ** Math.min(retry, 4));
      retry += 1;
      reconnectTimer = window.setTimeout(connect, delay);
    });
    socket.addEventListener("error", () => onConnectionChange(false));
    socket.addEventListener("message", (message) => {
      try {
        onEvent(JSON.parse(String(message.data)) as ServerEvent);
      } catch {
        // A malformed optional event must never break a game.
      }
    });
  };

  connect();
  return () => {
    disposed = true;
    if (reconnectTimer !== undefined) window.clearTimeout(reconnectTimer);
    clearHeartbeat();
    socket?.close();
  };
}
