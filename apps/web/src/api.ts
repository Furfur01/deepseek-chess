import type {
  AffectState,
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
  ReplayDiscussionTurn,
  ServerEvent,
  TimelineMessage,
} from "./types";

const jsonHeaders = { "content-type": "application/json" };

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

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(path, {
    ...init,
    headers: {
      ...jsonHeaders,
      ...(init?.headers ?? {}),
    },
  });

  if (!response.ok) {
    const body = (await response.json().catch(() => null)) as
      | { error?: string | { code?: string; message?: string } }
      | null;
    const message =
      typeof body?.error === "string" ? body.error : body?.error?.message;
    const code = typeof body?.error === "object" ? body.error.code : undefined;
    throw new ApiError(
      response.status,
      message ?? `请求失败（${response.status}）`,
      code,
    );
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

function normalizeView(view: RawGameView): GameSnapshot {
  const activeMessages = view.messages.filter((message) => !message.stale);
  const lastCompanion = [...activeMessages]
    .reverse()
    .find((message) => message.role === "companion" && message.expression);
  const expression = lastCompanion
    ? normalizeExpression(lastCompanion.expression)
    : fallbackExpression(view.game);
  const messages: TimelineMessage[] = activeMessages.map((message) => ({
    id: message.id,
    role: message.role === "system" ? "game" : message.role,
    text: message.content,
    expression:
      message.role === "companion"
        ? normalizeExpression(message.expression)
        : undefined,
    boardVersion: message.boardVersion ?? undefined,
    createdAt: message.createdAt,
  }));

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

export const api = {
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

  chat: async (gameId: string, text: string) => {
    await request(`/api/games/${gameId}/chat`, {
      method: "POST",
      body: JSON.stringify({ message: text }),
    });
    return getGame(gameId);
  },

  replayChat: async (
    gameId: string,
    frameIndex: number,
    message: string,
    recentDiscussion: ReplayDiscussionTurn[],
    signal?: AbortSignal,
  ): Promise<ReplayChatReply> => {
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
  },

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
