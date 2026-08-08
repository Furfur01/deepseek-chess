import fastifyStatic from "@fastify/static";
import websocket from "@fastify/websocket";
import Fastify, {
  LogController,
  type FastifyInstance,
  type FastifyReply,
  type FastifyRequest,
} from "fastify";

import { CompanionDatabase } from "./database.ts";
import { MemoryProviderCredentialStore } from "./credentials.ts";
import { GameEventBus } from "./event-bus.ts";
import { LanAccessController } from "./lan-auth.ts";
import {
  DEFAULT_PROVIDER_CONFIG,
  type CompanionProviderPort,
  type GameCorePort,
  type MemoryRecord,
  type PikafishGuidePort,
  type PositionEvaluatorPort,
  type ProviderCredentialStorePort,
  type ProviderModelCatalogPort,
} from "./types.ts";
import {
  OpenAICompatibleCompanion,
  OpenAICompatibleModelCatalog,
} from "./provider.ts";
import {
  type CompanionHttpStream,
  CompanionService,
  ServiceError,
} from "./service.ts";

const MEMORY_KINDS = new Set<MemoryRecord["kind"]>([
  "preference",
  "nickname",
  "shared-joke",
  "promise",
  "game-event",
  "note",
]);

function objectBody(request: FastifyRequest): Record<string, unknown> {
  if (!request.body || typeof request.body !== "object" || Array.isArray(request.body)) {
    throw new ServiceError(400, "INVALID_BODY", "Request body must be a JSON object");
  }
  return request.body as Record<string, unknown>;
}

function idParam(request: FastifyRequest): string {
  const value = (request.params as { id?: unknown }).id;
  if (typeof value !== "string" || !value) {
    throw new ServiceError(400, "INVALID_ID", "A resource id is required");
  }
  return value;
}

function gameIdParam(request: FastifyRequest): string {
  const value = (request.params as { gameId?: unknown }).gameId;
  if (typeof value !== "string" || !value) {
    throw new ServiceError(400, "INVALID_GAME_ID", "A game id is required");
  }
  return value;
}

function analysisIdParam(request: FastifyRequest): string {
  const value = (request.params as { analysisId?: unknown }).analysisId;
  if (typeof value !== "string" || !value) {
    throw new ServiceError(
      400,
      "INVALID_REPLAY_ANALYSIS_ID",
      "An analysis id is required",
    );
  }
  return value;
}

function optionalExpectedVersion(body: Record<string, unknown>): number | undefined {
  if (body.expectedBoardVersion === undefined) return undefined;
  if (!Number.isInteger(body.expectedBoardVersion)) {
    throw new ServiceError(
      400,
      "INVALID_BOARD_VERSION",
      "expectedBoardVersion must be an integer",
    );
  }
  return body.expectedBoardVersion as number;
}

function sendCreated(reply: FastifyReply, value: unknown): unknown {
  return reply.code(201).send(value);
}

function isAbortError(error: unknown): boolean {
  return error instanceof DOMException && error.name === "AbortError";
}

function requestHasSameOrigin(request: FastifyRequest): boolean {
  const origin = request.headers.origin;
  if (origin === undefined) return true;
  const host = request.headers.host;
  if (!host) return false;
  try {
    const parsed = new URL(origin);
    return (
      (parsed.protocol === "http:" || parsed.protocol === "https:") &&
      parsed.host.toLowerCase() === host.toLowerCase()
    );
  } catch {
    return false;
  }
}

function requestUsesHttps(request: FastifyRequest): boolean {
  if (request.protocol === "https") return true;
  const origin = request.headers.origin;
  if (!origin) return false;
  try {
    return new URL(origin).protocol === "https:";
  } catch {
    return false;
  }
}

function encodeSse(event: string, data: unknown): string {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}

async function writeSse(
  reply: FastifyReply,
  event: string,
  data: unknown,
): Promise<void> {
  if (reply.raw.destroyed || reply.raw.writableEnded) {
    throw new DOMException("The browser closed the stream", "AbortError");
  }
  if (reply.raw.write(encodeSse(event, data))) return;
  await new Promise<void>((resolve, reject) => {
    const cleanup = (): void => {
      reply.raw.off("drain", onDrain);
      reply.raw.off("close", onClose);
      reply.raw.off("error", onError);
    };
    const onDrain = (): void => {
      cleanup();
      resolve();
    };
    const onClose = (): void => {
      cleanup();
      reject(new DOMException("The browser closed the stream", "AbortError"));
    };
    const onError = (): void => {
      cleanup();
      reject(new DOMException("The browser closed the stream", "AbortError"));
    };
    reply.raw.once("drain", onDrain);
    reply.raw.once("close", onClose);
    reply.raw.once("error", onError);
  });
}

function safeStreamError(error: unknown): {
  code: string;
  message: string;
  retryable: boolean;
} {
  if (error instanceof ServiceError) {
    return {
      code: error.code,
      message: error.message,
      retryable:
        error.code === "REPLAY_FRAME_CHANGED" ||
        error.code === "REPLAY_ANALYSIS_CHANGED",
    };
  }
  return {
    code: "STREAM_FAILED",
    message: "The local companion service could not complete the stream",
    retryable: true,
  };
}

async function sendCompanionSse(
  request: FastifyRequest,
  reply: FastifyReply,
  createStream: (signal: AbortSignal) => CompanionHttpStream,
): Promise<void> {
  const controller = new AbortController();
  const onRequestAborted = (): void => controller.abort();
  const onResponseClosed = (): void => {
    if (!reply.raw.writableEnded) controller.abort();
  };
  request.raw.once("aborted", onRequestAborted);
  reply.raw.once("close", onResponseClosed);
  const stream = createStream(controller.signal);
  let streamStarted = false;
  let requestId: string | undefined;
  let streamClosed = false;
  const closeStream = async (): Promise<void> => {
    if (streamClosed) return;
    streamClosed = true;
    await stream.return(undefined).catch(() => undefined);
  };

  try {
    // Run validation and authoritative preparation before committing SSE
    // headers, so ordinary 4xx errors retain the existing JSON shape.
    const first = await stream.next();
    if (first.done) return;
    requestId =
      typeof first.value.data.requestId === "string"
        ? first.value.data.requestId
        : undefined;

    reply.hijack();
    streamStarted = true;
    reply.raw.writeHead(200, {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache, no-transform",
      connection: "keep-alive",
      "x-accel-buffering": "no",
    });
    await writeSse(reply, first.value.type, first.value.data);

    for (;;) {
      const next = await stream.next();
      if (next.done) break;
      await writeSse(reply, next.value.type, next.value.data);
    }
  } catch (error) {
    await closeStream();
    if (controller.signal.aborted || isAbortError(error)) return;
    if (!reply.raw.headersSent) throw error;
    await writeSse(reply, "error", {
      requestId: requestId ?? "unknown",
      ...safeStreamError(error),
    }).catch(() => undefined);
  } finally {
    await closeStream();
    request.raw.off("aborted", onRequestAborted);
    reply.raw.off("close", onResponseClosed);
    if (
      streamStarted &&
      !reply.raw.writableEnded &&
      !reply.raw.destroyed
    ) {
      reply.raw.end();
    }
  }
}

export interface AppDependencies {
  database: CompanionDatabase;
  core: GameCorePort;
  provider?: CompanionProviderPort;
  evaluator?: PositionEvaluatorPort;
  pikafishGuide?: PikafishGuidePort;
  replayPikafishGuide?: PikafishGuidePort;
  credentialStore?: ProviderCredentialStorePort;
  modelCatalog?: ProviderModelCatalogPort;
  events?: GameEventBus;
  logger?: boolean;
  considerateMode?: boolean;
  staticRoot?: string;
  /** Enables cookie pairing for all private API and WebSocket routes. */
  lanAccessToken?: string;
}

export interface CompanionApp {
  app: FastifyInstance;
  service: CompanionService;
  events: GameEventBus;
}

export async function createApp(
  dependencies: AppDependencies,
): Promise<CompanionApp> {
  const app = Fastify({
    logger: dependencies.logger ?? false,
    // Pairing secrets belong in request bodies. In LAN mode, also suppress
    // automatic access logs so even a malformed query cannot persist a token.
    logController: new LogController({
      disableRequestLogging: dependencies.lanAccessToken !== undefined,
    }),
  });
  const lanAccess = dependencies.lanAccessToken
    ? new LanAccessController(dependencies.lanAccessToken)
    : null;
  const events = dependencies.events ?? new GameEventBus();
  const configuredBaseUrl = dependencies.database.getProviderConfig().baseUrl;
  const credentialStore =
    dependencies.credentialStore ??
    new MemoryProviderCredentialStore({
      externalApiKey: process.env.OPENAI_API_KEY,
      externalBaseUrl:
        process.env.DS_COMPANION_API_KEY_BASE_URL ??
        DEFAULT_PROVIDER_CONFIG.baseUrl,
      fallbackBaseUrl: configuredBaseUrl,
    });
  const provider =
    dependencies.provider ??
    new OpenAICompatibleCompanion({
      getApiKey: (baseUrl) => credentialStore.getApiKey(baseUrl),
    });
  const modelCatalog =
    dependencies.modelCatalog ?? new OpenAICompatibleModelCatalog();
  const service = new CompanionService({
    database: dependencies.database,
    core: dependencies.core,
    provider,
    evaluator: dependencies.evaluator,
    pikafishGuide: dependencies.pikafishGuide,
    replayPikafishGuide: dependencies.replayPikafishGuide,
    credentialStore,
    modelCatalog,
    events,
    considerateMode: dependencies.considerateMode,
  });
  app.addHook("onClose", async () => service.closeReplayAnalyses());

  await app.register(websocket);

  app.addHook("onSend", async (_request, reply, payload) => {
    reply.header("x-content-type-options", "nosniff");
    reply.header("referrer-policy", "no-referrer");
    reply.header("x-frame-options", "DENY");
    return payload;
  });

  const publicLanPaths = new Set(["/api/lan/status", "/api/lan/pair"]);
  app.addHook("onRequest", async (request, reply) => {
    if (!lanAccess) return;
    const path = request.url.split("?", 1)[0] ?? request.url;
    const privateRoute = path === "/ws" || path.startsWith("/api/");
    if (!privateRoute) return;
    if (!requestHasSameOrigin(request)) {
      return reply.code(403).send({
        error: {
          code: "LAN_ORIGIN_FORBIDDEN",
          message: "Cross-origin access to the local service is not allowed",
        },
      });
    }
    if (publicLanPaths.has(path)) return;
    if (lanAccess.isPaired(request.headers.cookie)) return;
    return reply.code(401).send({
      error: {
        code: "LAN_AUTH_REQUIRED",
        message: "This device must be paired before using the local service",
      },
    });
  });

  app.setErrorHandler((error, _request, reply) => {
    if (error instanceof ServiceError) {
      return reply.code(error.statusCode).send({
        error: { code: error.code, message: error.message },
      });
    }
    if (
      typeof error === "object" &&
      error !== null &&
      "code" in error &&
      error.code === "FST_ERR_CTP_EMPTY_JSON_BODY"
    ) {
      return reply.code(400).send({
        error: {
          code: "INVALID_BODY",
          message: "JSON request body cannot be empty",
        },
      });
    }
    app.log.error(error);
    return reply.code(500).send({
      error: {
        code: "INTERNAL_ERROR",
        message: "The local companion service could not complete the request",
      },
    });
  });

  app.get("/health", async () => ({
    ok: true,
    service: "ds-companion",
    apiKeyConfigured: service.providerCredentialStatus().configured,
    apiKeyUsableForCurrentBaseUrl:
      service.providerCredentialStatus().usableForCurrentBaseUrl,
  }));

  app.get("/api/lan/status", async (request) => ({
    required: lanAccess !== null,
    paired: lanAccess?.isPaired(request.headers.cookie) ?? true,
  }));

  app.post("/api/lan/pair", async (request, reply) => {
    if (!lanAccess) return { required: false, paired: true };
    if (!request.body || typeof request.body !== "object" || Array.isArray(request.body)) {
      return reply.code(400).send({
        error: {
          code: "INVALID_LAN_PAIRING_REQUEST",
          message: "Pairing requires a JSON object containing a token",
        },
      });
    }
    const token = (request.body as { token?: unknown }).token;
    if (typeof token !== "string" || token.length > 256) {
      return reply.code(400).send({
        error: {
          code: "INVALID_LAN_PAIRING_REQUEST",
          message: "Pairing requires a string token",
        },
      });
    }
    const result = lanAccess.pair(token, request.ip);
    if (result === "rate-limited") {
      return reply.code(429).send({
        error: {
          code: "LAN_PAIRING_RATE_LIMITED",
          message: "Too many pairing attempts; wait before trying again",
        },
      });
    }
    if (result === "failed") {
      return reply.code(401).send({
        error: {
          code: "LAN_PAIRING_FAILED",
          message: "The pairing code is incorrect",
        },
      });
    }
    reply.header("set-cookie", lanAccess.sessionCookie(requestUsesHttps(request)));
    return { required: true, paired: true };
  });

  app.delete("/api/lan/session", async (request, reply) => {
    if (!lanAccess) return reply.code(204).send();
    reply.header("set-cookie", lanAccess.clearCookie(requestUsesHttps(request)));
    return reply.code(204).send();
  });

  app.get("/ws", { websocket: true }, (socket, request) => {
    let selectedGameId = (request.query as { gameId?: string }).gameId;
    const send = (value: unknown): void => {
      if (socket.readyState === 1) socket.send(JSON.stringify(value));
    };
    let unsubscribe = events.subscribe(send, selectedGameId);
    const game = selectedGameId
      ? dependencies.database.getGame(selectedGameId)
      : dependencies.database.getLatestGame();
    send({
      sequence: events.currentSequence(),
      boardVersion: game?.boardVersion ?? 0,
      gameId: selectedGameId ?? game?.id ?? null,
      type: "connection.ready",
      timestamp: new Date().toISOString(),
      payload: {
        subscribedGameId: selectedGameId ?? null,
        game: game ?? null,
      },
    });

    socket.on("message", (raw: { toString(): string }) => {
      try {
        const message = JSON.parse(raw.toString()) as {
          type?: string;
          gameId?: string;
        };
        if (message.type === "ping") {
          send({
            type: "pong",
            sequence: events.currentSequence(),
            timestamp: new Date().toISOString(),
          });
        } else if (message.type === "subscribe") {
          unsubscribe();
          selectedGameId =
            typeof message.gameId === "string" && message.gameId
              ? message.gameId
              : undefined;
          unsubscribe = events.subscribe(send, selectedGameId);
          const selected = selectedGameId
            ? dependencies.database.getGame(selectedGameId)
            : dependencies.database.getLatestGame();
          send({
            sequence: events.currentSequence(),
            boardVersion: selected?.boardVersion ?? 0,
            gameId: selected?.id ?? null,
            type: "connection.ready",
            timestamp: new Date().toISOString(),
            payload: {
              subscribedGameId: selectedGameId ?? null,
              game: selected ?? null,
            },
          });
        }
      } catch {
        send({
          sequence: events.currentSequence(),
          boardVersion: 0,
          gameId: selectedGameId ?? null,
          type: "error",
          timestamp: new Date().toISOString(),
          payload: { code: "INVALID_WEBSOCKET_MESSAGE" },
        });
      }
    });
    socket.on("close", () => unsubscribe());
  });

  app.post("/api/games", async (request, reply) => {
    const body =
      request.body && typeof request.body === "object"
        ? (request.body as Record<string, unknown>)
        : {};
    const userColor =
      body.userColor === undefined
        ? undefined
        : body.userColor === "red" || body.userColor === "black"
          ? body.userColor
          : (() => {
              throw new ServiceError(
                400,
                "INVALID_USER_COLOR",
                "userColor must be red or black",
              );
            })();
    const initialFen =
      body.initialFen === undefined
        ? undefined
        : typeof body.initialFen === "string"
          ? body.initialFen
          : (() => {
              throw new ServiceError(
                400,
                "INVALID_INITIAL_FEN",
                "initialFen must be a string",
              );
            })();
    return sendCreated(reply, await service.createGame({ userColor, initialFen }));
  });

  app.get("/api/games", async (request) => {
    const query = request.query as { limit?: string };
    const limit = query.limit === undefined ? 30 : Number(query.limit);
    if (!Number.isInteger(limit) || limit < 1 || limit > 50) {
      throw new ServiceError(
        400,
        "INVALID_LIMIT",
        "limit must be an integer between 1 and 50",
      );
    }
    return { games: service.listGames(limit) };
  });

  app.get("/api/games/latest", async () => {
    const value = service.latestGame();
    if (!value) throw new ServiceError(404, "GAME_NOT_FOUND", "No saved game exists");
    return value;
  });

  app.get("/api/games/:gameId", async (request) =>
    service.resumeGame(gameIdParam(request)),
  );

  app.get("/api/games/:gameId/history", async (request) => {
    const query = request.query as { includeUndone?: string };
    return service.history(
      gameIdParam(request),
      query.includeUndone === "true",
    );
  });

  app.post("/api/games/:gameId/moves", async (request, reply) => {
    const body = objectBody(request);
    if (typeof body.move !== "string") {
      throw new ServiceError(400, "INVALID_ICCS_MOVE", "move must be an ICCS string");
    }
    if (!Number.isInteger(body.expectedBoardVersion)) {
      throw new ServiceError(
        400,
        "INVALID_BOARD_VERSION",
        "expectedBoardVersion is required",
      );
    }
    const result = await service.submitMove({
      gameId: gameIdParam(request),
      move: body.move,
      expectedBoardVersion: body.expectedBoardVersion as number,
    });
    return reply.code(202).send(result);
  });

  app.post("/api/games/:gameId/chat", async (request) => {
    const body = objectBody(request);
    if (typeof body.message !== "string") {
      throw new ServiceError(400, "INVALID_CHAT_MESSAGE", "message must be a string");
    }
    return service.chat({
      gameId: gameIdParam(request),
      message: body.message,
    });
  });

  app.post("/api/games/:gameId/chat/stream", async (request, reply) => {
    const body = objectBody(request);
    if (typeof body.message !== "string") {
      throw new ServiceError(400, "INVALID_CHAT_MESSAGE", "message must be a string");
    }
    if (!Number.isInteger(body.expectedBoardVersion)) {
      throw new ServiceError(
        400,
        "INVALID_BOARD_VERSION",
        "expectedBoardVersion is required",
      );
    }
    await sendCompanionSse(request, reply, (signal) =>
      service.chatStream({
        gameId: gameIdParam(request),
        message: body.message as string,
        expectedBoardVersion: body.expectedBoardVersion as number,
        signal,
      })
    );
  });

  app.post("/api/games/:gameId/replay/analysis", async (request, reply) => {
    const body = objectBody(request);
    const unexpected = Object.keys(body).filter((key) => key !== "force");
    if (
      unexpected.length > 0 ||
      (body.force !== undefined && typeof body.force !== "boolean")
    ) {
      throw new ServiceError(
        400,
        "INVALID_REPLAY_ANALYSIS_REQUEST",
        "Replay analysis accepts only an optional boolean force field",
      );
    }
    return reply.code(202).send(
      service.startReplayAnalysis(
        gameIdParam(request),
        body.force === true,
      ),
    );
  });

  app.get("/api/games/:gameId/replay/analysis", async (request) =>
    service.replayAnalysisReport(gameIdParam(request)),
  );

  app.delete(
    "/api/games/:gameId/replay/analysis/:analysisId",
    async (request) =>
      service.cancelReplayAnalysis(
        gameIdParam(request),
        analysisIdParam(request),
      ),
  );

  app.post(
    "/api/games/:gameId/replay/variation/position",
    async (request) => {
      const body = objectBody(request);
      const allowed = new Set([
        "rootFrameIndex",
        "expectedBoardVersion",
        "moves",
      ]);
      const unexpected = Object.keys(body).filter((key) => !allowed.has(key));
      if (unexpected.length > 0) {
        throw new ServiceError(
          400,
          unexpected.includes("fen")
            ? "REPLAY_FEN_NOT_ACCEPTED"
            : "INVALID_REPLAY_VARIATION_FIELD",
          "Replay variation positions are derived by the server; do not send extra board fields",
        );
      }
      return service.replayVariationPosition({
        gameId: gameIdParam(request),
        rootFrameIndex: body.rootFrameIndex,
        expectedBoardVersion: body.expectedBoardVersion,
        moves: body.moves,
      });
    },
  );

  app.post(
    "/api/games/:gameId/replay/variation/hint",
    async (request, reply) => {
      const body = objectBody(request);
      const allowed = new Set([
        "rootFrameIndex",
        "expectedBoardVersion",
        "moves",
        "powerProfile",
      ]);
      const unexpected = Object.keys(body).filter((key) => !allowed.has(key));
      if (unexpected.length > 0) {
        throw new ServiceError(
          400,
          unexpected.includes("fen")
            ? "REPLAY_FEN_NOT_ACCEPTED"
            : "INVALID_REPLAY_VARIATION_FIELD",
          "Replay variation hints are derived by the server; do not send extra board fields",
        );
      }

      const controller = new AbortController();
      const onRequestAborted = (): void => controller.abort();
      const onResponseClosed = (): void => {
        if (!reply.raw.writableEnded) controller.abort();
      };
      request.raw.once("aborted", onRequestAborted);
      reply.raw.once("close", onResponseClosed);
      try {
        return await service.replayVariationHint({
          gameId: gameIdParam(request),
          rootFrameIndex: body.rootFrameIndex,
          expectedBoardVersion: body.expectedBoardVersion,
          moves: body.moves,
          powerProfile: body.powerProfile,
          signal: controller.signal,
        });
      } finally {
        request.raw.off("aborted", onRequestAborted);
        reply.raw.off("close", onResponseClosed);
      }
    },
  );

  app.post("/api/games/:gameId/replay/chat", async (request) => {
    const body = objectBody(request);
    const allowed = new Set(["message", "frameIndex", "recentDiscussion"]);
    const unexpected = Object.keys(body).filter((key) => !allowed.has(key));
    if (unexpected.length > 0) {
      throw new ServiceError(
        400,
        unexpected.includes("fen")
          ? "REPLAY_FEN_NOT_ACCEPTED"
          : "INVALID_REPLAY_CHAT_FIELD",
        "Replay board context is derived by the server; do not send board fields",
      );
    }
    return service.replayChat({
      gameId: gameIdParam(request),
      message: body.message,
      frameIndex: body.frameIndex,
      recentDiscussion: body.recentDiscussion,
    });
  });

  app.post("/api/games/:gameId/replay/chat/stream", async (request, reply) => {
    const body = objectBody(request);
    const allowed = new Set(["message", "frameIndex", "recentDiscussion"]);
    const unexpected = Object.keys(body).filter((key) => !allowed.has(key));
    if (unexpected.length > 0) {
      throw new ServiceError(
        400,
        unexpected.includes("fen")
          ? "REPLAY_FEN_NOT_ACCEPTED"
          : "INVALID_REPLAY_CHAT_FIELD",
        "Replay board context is derived by the server; do not send board fields",
      );
    }
    await sendCompanionSse(request, reply, (signal) =>
      service.replayChatStream({
        gameId: gameIdParam(request),
        message: body.message,
        frameIndex: body.frameIndex,
        recentDiscussion: body.recentDiscussion,
        signal,
      })
    );
  });

  app.post("/api/games/:gameId/undo", async (request) => {
    const body =
      request.body && typeof request.body === "object"
        ? (request.body as Record<string, unknown>)
        : {};
    return service.undo({
      gameId: gameIdParam(request),
      expectedBoardVersion: optionalExpectedVersion(body),
    });
  });

  app.post("/api/games/:gameId/resign", async (request) => {
    const body =
      request.body && typeof request.body === "object"
        ? (request.body as Record<string, unknown>)
        : {};
    return service.resign({
      gameId: gameIdParam(request),
      expectedBoardVersion: optionalExpectedVersion(body),
    });
  });

  app.post("/api/games/:gameId/restart", async (request) => {
    const body =
      request.body && typeof request.body === "object"
        ? (request.body as Record<string, unknown>)
        : {};
    return service.restart({
      gameId: gameIdParam(request),
      expectedBoardVersion: optionalExpectedVersion(body),
    });
  });

  app.get("/api/memories", async (request) => {
    const query = request.query as { kind?: string; limit?: string };
    const kind =
      query.kind && MEMORY_KINDS.has(query.kind as MemoryRecord["kind"])
        ? (query.kind as MemoryRecord["kind"])
        : undefined;
    if (query.kind && !kind) {
      throw new ServiceError(400, "INVALID_MEMORY_KIND", "Unknown memory kind");
    }
    const limit =
      query.limit === undefined ? undefined : Number.parseInt(query.limit, 10);
    if (limit !== undefined && !Number.isFinite(limit)) {
      throw new ServiceError(400, "INVALID_LIMIT", "limit must be a number");
    }
    return { memories: service.listMemories({ kind, limit }) };
  });

  app.get("/api/memories/:id", async (request) =>
    service.getMemory(idParam(request)),
  );

  app.post("/api/memories", async (request, reply) => {
    const body = objectBody(request);
    if (
      typeof body.kind !== "string" ||
      !MEMORY_KINDS.has(body.kind as MemoryRecord["kind"])
    ) {
      throw new ServiceError(400, "INVALID_MEMORY_KIND", "Unknown memory kind");
    }
    if (
      typeof body.content !== "string" ||
      !body.content.trim() ||
      body.content.length > 1000
    ) {
      throw new ServiceError(
        400,
        "INVALID_MEMORY_CONTENT",
        "content must contain 1 to 1000 characters",
      );
    }
    if (
      body.importance !== undefined &&
      (typeof body.importance !== "number" ||
        body.importance < 0 ||
        body.importance > 1)
    ) {
      throw new ServiceError(
        400,
        "INVALID_MEMORY_IMPORTANCE",
        "importance must be between 0 and 1",
      );
    }
    return sendCreated(
      reply,
      service.createMemory({
        kind: body.kind as MemoryRecord["kind"],
        content: body.content.trim(),
        sourceGameId:
          typeof body.sourceGameId === "string" ? body.sourceGameId : null,
        importance:
          typeof body.importance === "number" ? body.importance : undefined,
      }),
    );
  });

  app.patch("/api/memories/:id", async (request) => {
    const body = objectBody(request);
    if (
      body.kind !== undefined &&
      (typeof body.kind !== "string" ||
        !MEMORY_KINDS.has(body.kind as MemoryRecord["kind"]))
    ) {
      throw new ServiceError(400, "INVALID_MEMORY_KIND", "Unknown memory kind");
    }
    if (
      body.content !== undefined &&
      (typeof body.content !== "string" ||
        !body.content.trim() ||
        body.content.length > 1000)
    ) {
      throw new ServiceError(400, "INVALID_MEMORY_CONTENT", "Invalid memory content");
    }
    if (
      body.importance !== undefined &&
      (typeof body.importance !== "number" ||
        body.importance < 0 ||
        body.importance > 1)
    ) {
      throw new ServiceError(
        400,
        "INVALID_MEMORY_IMPORTANCE",
        "importance must be between 0 and 1",
      );
    }
    return service.updateMemory(idParam(request), {
      ...(typeof body.kind === "string"
        ? { kind: body.kind as MemoryRecord["kind"] }
        : {}),
      ...(typeof body.content === "string"
        ? { content: body.content.trim() }
        : {}),
      ...(typeof body.importance === "number"
        ? { importance: body.importance }
        : {}),
    });
  });

  app.delete("/api/memories/:id", async (request, reply) => {
    service.deleteMemory(idParam(request));
    return reply.code(204).send();
  });

  app.delete("/api/memories", async (_request, reply) => {
    const deleted = service.clearMemories();
    return reply.send({ deleted });
  });

  app.post("/api/openings/import", async (request, reply) =>
    sendCreated(reply, service.importOpenings(objectBody(request))),
  );

  app.get("/api/openings/imports", async (request) => {
    const query = request.query as { limit?: string };
    const limit = query.limit === undefined ? 50 : Number.parseInt(query.limit, 10);
    if (!Number.isFinite(limit)) {
      throw new ServiceError(400, "INVALID_LIMIT", "limit must be a number");
    }
    return { imports: service.listOpeningImports(limit) };
  });

  app.get("/api/settings/provider", async () => service.providerConfig());

  app.put("/api/settings/provider", async (request) =>
    service.setProviderConfig(objectBody(request)),
  );

  app.get("/api/settings/pikafish", async () => service.pikafishConfig());

  app.get("/api/settings/pikafish/status", async () =>
    service.pikafishRuntimeStatus(),
  );

  app.put("/api/settings/pikafish", async (request) =>
    service.setPikafishConfig(objectBody(request)),
  );

  app.get("/api/settings/provider/credential", async () =>
    service.providerCredentialStatus(),
  );

  app.put("/api/settings/provider/credential", async (request) =>
    service.setProviderCredential(objectBody(request)),
  );

  app.delete("/api/settings/provider/credential", async () =>
    service.clearProviderCredential(),
  );

  app.post("/api/settings/provider/models", async (request) =>
    service.providerModels(objectBody(request)),
  );

  app.get("/api/settings/companion", async () => service.companionSettings());

  app.put("/api/settings/companion", async (request) =>
    service.setCompanionSettings(objectBody(request)),
  );

  app.delete("/api/data", async (request, reply) => {
    const body = objectBody(request);
    if (body.confirm !== "CLEAR_ALL_LOCAL_DATA") {
      throw new ServiceError(
        400,
        "CONFIRMATION_REQUIRED",
        "Set confirm to CLEAR_ALL_LOCAL_DATA",
      );
    }
    await service.clearAllData();
    return reply.code(204).send();
  });

  if (dependencies.staticRoot) {
    await app.register(fastifyStatic, {
      root: dependencies.staticRoot,
      prefix: "/",
      index: ["index.html"],
      cacheControl: false,
    });
  }

  return { app, service, events };
}
