import { afterEach, describe, expect, test, vi } from "vitest";

import { api } from "../src/api";

function jsonResponse(value: unknown, status = 200) {
  return new Response(JSON.stringify(value), {
    status,
    headers: { "content-type": "application/json" },
  });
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
