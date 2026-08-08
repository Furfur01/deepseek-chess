import { afterEach, describe, expect, test, vi } from "vitest";

import { api } from "../src/api";
import {
  INITIAL_CHAT_STREAM_STATE,
  reduceChatStream,
  type ChatStreamState,
} from "../src/chat-stream";

function jsonResponse(value: unknown, status = 200) {
  return new Response(JSON.stringify(value), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function sseResponse(chunks: string[]) {
  const encoder = new TextEncoder();
  return new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
        controller.close();
      },
    }),
    { headers: { "content-type": "text/event-stream; charset=utf-8" } },
  );
}

function sseEvent(event: string, value: unknown) {
  return `event: ${event}\ndata: ${JSON.stringify(value)}\n\n`;
}

function rawGameView(messages: unknown[]) {
  return {
    game: {
      id: "game-stream",
      status: "active",
      fen: "chat-fen",
      initialFen: "initial-fen",
      boardVersion: 4,
      userColor: "red",
      turn: "red",
      coreStatus: { state: "active" },
      outcome: null,
      challengeState: "normal",
      affect: {
        joy: 0.6,
        tension: 0.2,
        confidence: 0.5,
        frustration: 0.1,
        playfulness: 0.6,
        userDistressConfidence: 0,
      },
      createdAt: "2026-08-09T00:00:00.000Z",
      updatedAt: "2026-08-09T00:01:00.000Z",
    },
    moves: [],
    messages,
    legalMoves: [],
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("provider credential API boundary", () => {
  test("sends a new key only to the local credential PUT body", async () => {
    const apiKey = "sk-local-secret?with=symbols";
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      jsonResponse({
        configured: true,
        usableForCurrentBaseUrl: true,
        source: "local-file",
      }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const status = await api.updateProviderCredential(
      "https://api.example.test/v1",
      apiKey,
    );

    expect(status).toEqual({
      configured: true,
      usableForCurrentBaseUrl: true,
      source: "local-file",
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe("/api/settings/provider/credential");
    expect(String(url)).not.toContain(apiKey);
    expect(String(url)).not.toContain("api.example.test");
    expect(init?.method).toBe("PUT");
    expect(init?.cache).toBe("no-store");
    expect(JSON.parse(String(init?.body))).toEqual({
      baseUrl: "https://api.example.test/v1",
      apiKey,
    });
    expect(JSON.stringify(status)).not.toContain(apiKey);
  });

  test("keeps discovery key and provider address out of the request URL", async () => {
    const apiKey = "sk-discovery-secret";
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      jsonResponse({
        baseUrl: "https://api.example.test/v1",
        models: ["model-a", "model-b"],
        fetchedAt: "2026-08-08T10:00:00.000Z",
      }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const controller = new AbortController();

    const catalog = await api.discoverProviderModels(
      {
        baseUrl: "https://api.example.test/v1",
        apiKey,
        timeoutMs: 5500,
      },
      controller.signal,
    );

    expect(catalog.models).toEqual(["model-a", "model-b"]);
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe("/api/settings/provider/models");
    expect(String(url)).not.toContain(apiKey);
    expect(String(url)).not.toContain("api.example.test");
    expect(init?.method).toBe("POST");
    expect(init?.cache).toBe("no-store");
    expect(init?.signal).toBe(controller.signal);
    expect(JSON.parse(String(init?.body))).toEqual({
      baseUrl: "https://api.example.test/v1",
      apiKey,
      timeoutMs: 5500,
    });
  });

  test("uses credential GET and DELETE without putting secrets in URLs", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockImplementation(async () =>
      jsonResponse({
        configured: false,
        usableForCurrentBaseUrl: false,
        source: "none",
      }),
    );
    vi.stubGlobal("fetch", fetchMock);

    await api.providerCredential();
    await api.deleteProviderCredential();

    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
      "/api/settings/provider/credential",
      "/api/settings/provider/credential",
    ]);
    expect(fetchMock.mock.calls[0]![1]?.method).toBeUndefined();
    expect(fetchMock.mock.calls[1]![1]?.method).toBe("DELETE");
    expect(fetchMock.mock.calls.every(([, init]) => init?.body === undefined)).toBe(true);
  });

  test("preserves a safe provider error code for actionable discovery feedback", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>().mockResolvedValue(
        jsonResponse(
          {
            error: {
              code: "PROVIDER_AUTH_FAILED",
              message: "The model service rejected the credential",
            },
          },
          502,
        ),
      ),
    );

    await expect(
      api.discoverProviderModels({
        baseUrl: "https://api.example.test/v1",
        apiKey: "invalid-test-key",
        timeoutMs: 1000,
      }),
    ).rejects.toMatchObject({
      status: 502,
      code: "PROVIDER_AUTH_FAILED",
    });
  });
});

describe("game archive API boundary", () => {
  test("requests a bounded archive list without mutating a game", async () => {
    const games = [
      {
        id: "game-old",
        status: "finished",
        userColor: "red",
        coreStatus: { state: "checkmate", winner: "red" },
        outcome: { state: "checkmate" },
        moveCount: 18,
        lastMoveNotation: "车一进一",
        createdAt: "2026-08-08T10:00:00.000Z",
        updatedAt: "2026-08-08T10:12:00.000Z",
      },
    ];
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(jsonResponse({ games }));
    vi.stubGlobal("fetch", fetchMock);

    await expect(api.gameArchive(999)).resolves.toEqual({ games });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe("/api/games?limit=50");
    expect(init?.method).toBeUndefined();
    expect(init?.body).toBeUndefined();
  });
});

describe("live chat fallback visibility", () => {
  test("marks only the last companion message when the local reply fallback was used", async () => {
    const rawView = {
      game: {
        id: "game-chat",
        status: "active",
        fen: "chat-fen",
        initialFen: "initial-fen",
        boardVersion: 4,
        userColor: "red",
        turn: "red",
        coreStatus: { state: "active" },
        outcome: null,
        challengeState: "normal",
        affect: {
          joy: 0.6,
          tension: 0.2,
          confidence: 0.5,
          frustration: 0.1,
          playfulness: 0.6,
          userDistressConfidence: 0,
        },
        createdAt: "2026-08-08T10:00:00.000Z",
        updatedAt: "2026-08-08T10:01:00.000Z",
      },
      moves: [],
      messages: [
        {
          id: "message-user",
          role: "user",
          kind: "chat",
          content: "在吗？",
          boardVersion: 4,
          expression: null,
          stale: false,
          createdAt: "2026-08-08T10:00:30.000Z",
        },
        {
          id: "message-companion",
          role: "companion",
          kind: "chat",
          content: "在呀，我还守着棋盘呢。",
          boardVersion: 4,
          expression: "happy",
          stale: false,
          createdAt: "2026-08-08T10:00:31.000Z",
        },
        {
          id: "message-system",
          role: "system",
          kind: "system",
          content: "对局已保存",
          boardVersion: 4,
          expression: null,
          stale: false,
          createdAt: "2026-08-08T10:00:32.000Z",
        },
      ],
      legalMoves: [],
    };
    const fetchMock = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse({ usedFallback: true }))
      .mockResolvedValueOnce(jsonResponse(rawView));
    vi.stubGlobal("fetch", fetchMock);

    const snapshot = await api.chat("game-chat", "在吗？");

    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
      "/api/games/game-chat/chat",
      "/api/games/game-chat",
    ]);
    expect(fetchMock.mock.calls[0]![1]?.method).toBe("POST");
    expect(JSON.parse(String(fetchMock.mock.calls[0]![1]?.body))).toEqual({ message: "在吗？" });
    expect(snapshot.messages.find((message) => message.id === "message-user")?.localFallback).toBeUndefined();
    expect(snapshot.messages.find((message) => message.id === "message-companion")?.localFallback).toBe(true);
    expect(snapshot.messages.at(-1)?.role).toBe("game");
  });
});

describe("dual-channel chat stream API boundary", () => {
  test("streams reasoning and content, then replaces the draft with authoritative done content", async () => {
    const userMessage = {
      id: "user-stream-1",
      role: "user",
      kind: "chat",
      content: "这一手怎么样？",
      boardVersion: 4,
      expression: null,
      stale: false,
      createdAt: "2026-08-09T00:00:00.000Z",
    };
    const companionMessage = {
      id: "companion-stream-1",
      role: "companion",
      kind: "chat",
      content: "这一步挺有想法，我会先盯住你的中路。",
      boardVersion: 4,
      expression: "thinking",
      stale: false,
      createdAt: "2026-08-09T00:00:01.000Z",
    };
    const stream = [
      sseEvent("meta", {
        requestId: "stream-1",
        mode: "active",
        gameId: "game-stream",
        boardVersion: 4,
        userMessage,
      }),
      sseEvent("reasoning-delta", { requestId: "stream-1", delta: "先看中路" }),
      sseEvent("content-delta", { requestId: "stream-1", delta: "这一步挺有想法" }),
      sseEvent("done", {
        requestId: "stream-1",
        mode: "active",
        gameId: "game-stream",
        boardVersion: 4,
        content: "这一步挺有想法，我会先盯住你的中路。",
        expression: "thinking",
        usedFallback: false,
        reasoningTruncated: false,
        upstreamComplete: true,
        userMessage,
        companionMessage,
      }),
    ].join("");
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      sseResponse([stream.slice(0, 73), stream.slice(73, 191), stream.slice(191)]),
    );
    vi.stubGlobal("fetch", fetchMock);
    const controller = new AbortController();
    const onMeta = vi.fn();
    let state: ChatStreamState = { ...INITIAL_CHAT_STREAM_STATE };

    const result = await api.chatStream(
      "game-stream",
      "这一手怎么样？",
      4,
      {
        onMeta,
        onUpdate(update) {
          state = reduceChatStream(state, update);
        },
      },
      controller.signal,
    );

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe("/api/games/game-stream/chat/stream");
    expect(init?.method).toBe("POST");
    expect(init?.signal).toBe(controller.signal);
    expect(init?.headers).toEqual(expect.objectContaining({ accept: "text/event-stream" }));
    expect(JSON.parse(String(init?.body))).toEqual({
      message: "这一手怎么样？",
      expectedBoardVersion: 4,
    });
    expect(onMeta).toHaveBeenCalledWith(expect.objectContaining({
      requestId: "stream-1",
      gameId: "game-stream",
      userMessage: expect.objectContaining({ id: "user-stream-1", text: "这一手怎么样？" }),
    }));
    expect(state).toMatchObject({
      content: "这一步挺有想法，我会先盯住你的中路。",
      reasoning: "先看中路",
      pending: false,
    });
    expect(result).toMatchObject({
      requestId: "stream-1",
      content: "这一步挺有想法，我会先盯住你的中路。",
      reasoning: "先看中路",
      companionMessage: {
        id: "companion-stream-1",
        reasoning: "先看中路",
      },
    });
  });

  test("clears provisional reasoning when the stream switches to local fallback", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      sseResponse([
        sseEvent("meta", {
          requestId: "stream-fallback",
          mode: "active",
          gameId: "game-stream",
          boardVersion: 4,
        }),
        sseEvent("reasoning-delta", {
          requestId: "stream-fallback",
          delta: "没有完成的推理",
        }),
        sseEvent("content-delta", {
          requestId: "stream-fallback",
          delta: "半句话",
        }),
        sseEvent("content-delta", {
          requestId: "stream-fallback",
          delta: "本地陪伴模式完整回复。",
          reset: true,
        }),
        sseEvent("done", {
          requestId: "stream-fallback",
          mode: "active",
          gameId: "game-stream",
          boardVersion: 4,
          content: "本地陪伴模式完整回复。",
          expression: "comfort",
          usedFallback: true,
          reasoningTruncated: false,
          upstreamComplete: false,
        }),
      ]),
    );
    vi.stubGlobal("fetch", fetchMock);
    let state: ChatStreamState = { ...INITIAL_CHAT_STREAM_STATE };

    const result = await api.chatStream("game-stream", "累了", 4, {
      onUpdate(update) {
        state = reduceChatStream(state, update);
      },
    });

    expect(state).toMatchObject({
      content: "本地陪伴模式完整回复。",
      reasoning: "",
      usedFallback: true,
      pending: false,
    });
    expect(result.reasoning).toBe("");
    expect(result.companionMessage?.reasoning).toBeUndefined();
  });

  test("falls back to the legacy replay endpoint only on an explicit pre-meta 404", async () => {
    const legacyReply = {
      gameId: "game-review",
      frameIndex: 7,
      totalFrames: 22,
      boardVersion: 9,
      fen: "replay-fen",
      turn: "black",
      content: "旧接口也能陪你复盘。",
      expression: "happy",
      usedFallback: false,
    };
    const fetchMock = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse({ error: "not found" }, 404))
      .mockResolvedValueOnce(jsonResponse(legacyReply));
    vi.stubGlobal("fetch", fetchMock);
    const updates = vi.fn();
    const discussion = [{ role: "user" as const, content: "上一句", frameIndex: 6 }];

    await expect(api.replayChatStream(
      "game-review",
      7,
      "继续说",
      discussion,
      9,
      { onUpdate: updates },
    )).resolves.toMatchObject({
      mode: "replay",
      content: "旧接口也能陪你复盘。",
      reasoning: "",
    });

    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
      "/api/games/game-review/replay/chat/stream",
      "/api/games/game-review/replay/chat",
    ]);
    expect(JSON.parse(String(fetchMock.mock.calls[0]![1]?.body))).toEqual({
      frameIndex: 7,
      message: "继续说",
      recentDiscussion: discussion,
    });
    expect(updates).toHaveBeenLastCalledWith(expect.objectContaining({
      type: "message.complete",
      content: "旧接口也能陪你复盘。",
    }));
  });

  test("uses the legacy active chat and snapshot only for an explicit pre-meta 406", async () => {
    const user = {
      id: "legacy-user",
      role: "user",
      kind: "chat",
      content: "旧版也要聊天",
      boardVersion: 4,
      expression: null,
      stale: false,
      createdAt: "2026-08-09T00:00:00.000Z",
    };
    const companion = {
      id: "legacy-companion",
      role: "companion",
      kind: "chat",
      content: "我还在这里呀。",
      boardVersion: 4,
      expression: "happy",
      stale: false,
      createdAt: "2026-08-09T00:00:01.000Z",
    };
    const fetchMock = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse({ error: "stream not acceptable" }, 406))
      .mockResolvedValueOnce(jsonResponse({ usedFallback: false }))
      .mockResolvedValueOnce(jsonResponse(rawGameView([user, companion])));
    vi.stubGlobal("fetch", fetchMock);
    const updates = vi.fn();

    const result = await api.chatStream(
      "game-stream",
      "旧版也要聊天",
      4,
      { onUpdate: updates },
    );

    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
      "/api/games/game-stream/chat/stream",
      "/api/games/game-stream/chat",
      "/api/games/game-stream",
    ]);
    expect(result).toMatchObject({
      mode: "active",
      content: "我还在这里呀。",
      legacySnapshot: { id: "game-stream" },
    });
    expect(updates).toHaveBeenLastCalledWith(expect.objectContaining({
      type: "message.complete",
      reasoning: "",
    }));
  });

  test("rejects mismatched request ids after meta without retrying the legacy endpoint", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      sseResponse([
        sseEvent("meta", {
          requestId: "request-a",
          mode: "active",
          gameId: "game-stream",
          boardVersion: 4,
        }),
        sseEvent("content-delta", { requestId: "request-b", delta: "迟到内容" }),
      ]),
    );
    vi.stubGlobal("fetch", fetchMock);

    await expect(api.chatStream("game-stream", "hello", 4, {
      onUpdate: vi.fn(),
    })).rejects.toThrow("当前请求不匹配");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  test("never commits a done message that the server marked stale", async () => {
    const updates = vi.fn();
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      sseResponse([
        sseEvent("meta", {
          requestId: "request-stale",
          mode: "active",
          gameId: "game-stream",
          boardVersion: 4,
        }),
        sseEvent("content-delta", {
          requestId: "request-stale",
          delta: "这段仍然只是临时草稿",
        }),
        sseEvent("done", {
          requestId: "request-stale",
          mode: "active",
          gameId: "game-stream",
          boardVersion: 4,
          content: "不应进入最终时间线",
          expression: "thinking",
          usedFallback: false,
          reasoningTruncated: false,
          upstreamComplete: true,
          stale: true,
          companionMessage: {
            id: "stale-companion",
            role: "companion",
            kind: "chat",
            content: "不应进入最终时间线",
            boardVersion: 4,
            expression: "thinking",
            stale: true,
            createdAt: "2026-08-09T00:00:01.000Z",
          },
        }),
      ]),
    );
    vi.stubGlobal("fetch", fetchMock);

    await expect(api.chatStream("game-stream", "hello", 4, {
      onUpdate: updates,
    })).rejects.toMatchObject({ code: "STALE_CHAT_REPLY", status: 409 });
    expect(updates).not.toHaveBeenCalledWith(expect.objectContaining({
      type: "message.complete",
    }));
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe("replay chat API boundary", () => {
  test("keeps replay discussion ephemeral and forwards the abort signal", async () => {
    const response = {
      gameId: "game-review",
      frameIndex: 7,
      totalFrames: 22,
      boardVersion: 7,
      fen: "replay-fen",
      turn: "black",
      content: "这一步你是在试探我的中路吗？",
      expression: "smug",
      usedFallback: false,
    };
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(jsonResponse(response));
    vi.stubGlobal("fetch", fetchMock);
    const controller = new AbortController();
    const discussion = Array.from({ length: 13 }, (_, index) => ({
      role: index % 2 === 0 ? "user" as const : "companion" as const,
      content: `turn-${index}`,
      frameIndex: index,
    }));

    await expect(
      api.replayChat(
        "game-review",
        7,
        "你觉得我这一步怎么样？",
        discussion,
        controller.signal,
      ),
    ).resolves.toEqual(response);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe("/api/games/game-review/replay/chat");
    expect(init?.method).toBe("POST");
    expect(init?.signal).toBe(controller.signal);
    expect(JSON.parse(String(init?.body))).toEqual({
      frameIndex: 7,
      message: "你觉得我这一步怎么样？",
      recentDiscussion: discussion.slice(-12),
    });
  });
});

describe("Pikafish settings API boundary", () => {
  test("reads and writes only the bounded local Pikafish settings endpoint", async () => {
    const settings = {
      enabled: true,
      threads: 2,
      hashMb: 128,
      moveTimeMs: 500,
      multiPv: 4,
      guidePlies: 6,
    };
    const fetchMock = vi.fn<typeof fetch>().mockImplementation(async () =>
      jsonResponse(settings),
    );
    vi.stubGlobal("fetch", fetchMock);

    await expect(api.pikafishSettings()).resolves.toEqual(settings);
    await expect(api.updatePikafishSettings(settings)).resolves.toEqual(settings);

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[0]).toEqual([
      "/api/settings/pikafish",
      expect.objectContaining({ cache: "no-store" }),
    ]);
    const [url, init] = fetchMock.mock.calls[1]!;
    expect(url).toBe("/api/settings/pikafish");
    expect(init?.method).toBe("PUT");
    expect(init?.cache).toBe("no-store");
    expect(JSON.parse(String(init?.body))).toEqual(settings);
  });

  test("reads only the safe Pikafish runtime status fields", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      jsonResponse({
        state: "ready",
        available: true,
        lastError: "C:/private/path/pikafish.exe failed once",
        executablePath: "C:/private/path/pikafish.exe",
      }),
    );
    vi.stubGlobal("fetch", fetchMock);

    await expect(api.pikafishStatus()).resolves.toEqual({
      state: "ready",
      available: true,
    });
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/settings/pikafish/status",
      expect.objectContaining({ cache: "no-store" }),
    );
  });
});

describe("professional replay analysis API boundary", () => {
  test("starts, polls and force-restarts analysis without sending board facts", async () => {
    const report = {
      gameId: "game-analysis",
      analysisId: "analysis-1",
      revision: 0,
      boardVersion: 12,
      powerProfile: "max",
      threadsUsed: 16,
      threadsAvailable: 16,
      state: "queued",
      analyzedFrames: 0,
      totalFrames: 13,
      positions: [],
      moves: [],
      summary: {
        red: { best: 0, excellent: 0, good: 0, inaccuracy: 0, mistake: 0, blunder: 0 },
        black: { best: 0, excellent: 0, good: 0, inaccuracy: 0, mistake: 0, blunder: 0 },
      },
    };
    const fetchMock = vi.fn<typeof fetch>().mockImplementation(async () =>
      jsonResponse(report),
    );
    vi.stubGlobal("fetch", fetchMock);
    const controller = new AbortController();

    await api.startReplayAnalysis("game-analysis", {}, controller.signal);
    await api.replayAnalysis("game-analysis", controller.signal);
    await api.startReplayAnalysis("game-analysis", { force: true }, controller.signal);

    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
      "/api/games/game-analysis/replay/analysis",
      "/api/games/game-analysis/replay/analysis",
      "/api/games/game-analysis/replay/analysis",
    ]);
    expect(fetchMock.mock.calls[0]![1]).toEqual(expect.objectContaining({
      method: "POST",
      signal: controller.signal,
      body: "{}",
    }));
    expect(fetchMock.mock.calls[1]![1]).toEqual(expect.objectContaining({
      signal: controller.signal,
      cache: "no-store",
    }));
    expect(fetchMock.mock.calls[2]![1]?.body).toBe('{"force":true}');
    expect(String(fetchMock.mock.calls[0]![1]?.body)).not.toContain("fen");
    expect(String(fetchMock.mock.calls[0]![1]?.body)).not.toContain("boardVersion");
  });

  test("cancels one precisely identified remote analysis without a request body", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      jsonResponse({
        gameId: "game-analysis",
        analysisId: "analysis-old",
        cancelled: true,
      }),
    );
    vi.stubGlobal("fetch", fetchMock);

    await api.cancelReplayAnalysis("game-analysis", "analysis-old");

    expect(fetchMock).toHaveBeenCalledOnce();
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/games/game-analysis/replay/analysis/analysis-old",
      expect.objectContaining({
        method: "DELETE",
        cache: "no-store",
      }),
    );
    const init = fetchMock.mock.calls[0]![1];
    expect(init?.body).toBeUndefined();
    expect(new Headers(init?.headers).has("content-type")).toBe(false);
  });
});

describe("replay variation API boundary", () => {
  test("sends only the immutable replay root and branch move list", async () => {
    const position = {
      gameId: "game-analysis",
      rootFrameIndex: 6,
      mainlineBoardVersion: 12,
      positionKey: "variation-position",
      rootFen: "root-fen",
      fen: "branch-fen",
      turn: "black",
      phase: "middle",
      status: { state: "active", check: false },
      legalMoves: ["a9a8"],
      moves: [],
    };
    const hint = {
      gameId: "game-analysis",
      rootFrameIndex: 6,
      mainlineBoardVersion: 12,
      positionKey: "variation-position",
      fen: "branch-fen",
      turn: "black",
      powerProfile: "max",
      threadsUsed: 16,
      threadsAvailable: 16,
      state: "complete",
      depth: 18,
      score: { cp: 15 },
      wdl: { win: 400, draw: 350, loss: 250 },
      lines: [],
    };
    const fetchMock = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse(position))
      .mockResolvedValueOnce(jsonResponse(hint));
    vi.stubGlobal("fetch", fetchMock);
    const controller = new AbortController();

    await api.replayVariationPosition(
      "game-analysis",
      { rootFrameIndex: 6, expectedBoardVersion: 12, moves: ["h2e2"] },
      controller.signal,
    );
    await api.replayVariationHint(
      "game-analysis",
      {
        rootFrameIndex: 6,
        expectedBoardVersion: 12,
        moves: ["h2e2"],
        powerProfile: "max",
      },
      controller.signal,
    );

    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
      "/api/games/game-analysis/replay/variation/position",
      "/api/games/game-analysis/replay/variation/hint",
    ]);
    expect(fetchMock.mock.calls[0]![1]).toEqual(expect.objectContaining({
      method: "POST",
      signal: controller.signal,
      cache: "no-store",
      body: '{"rootFrameIndex":6,"expectedBoardVersion":12,"moves":["h2e2"]}',
    }));
    expect(fetchMock.mock.calls[1]![1]?.body).toBe(
      '{"rootFrameIndex":6,"expectedBoardVersion":12,"moves":["h2e2"],"powerProfile":"max"}',
    );
    expect(String(fetchMock.mock.calls[0]![1]?.body)).not.toContain("fen");
  });
});
