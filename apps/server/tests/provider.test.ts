import assert from "node:assert/strict";
import test from "node:test";

import {
  normalizeProviderBaseUrl,
  OpenAICompatibleCompanion,
  OpenAICompatibleModelCatalog,
  ProviderCatalogError,
  validateProviderConfig,
} from "../src/provider.ts";
import {
  DEFAULT_AFFECT,
  type PersistedMessage,
  type ReplayChatReplyInput,
  type RoundReplyInput,
} from "../src/types.ts";

const config = {
  baseUrl: "http://model.test/v1/",
  model: "test-model",
  timeoutMs: 500,
};

function roundInput(): RoundReplyInput {
  return {
    gameId: "game-1",
    boardVersion: 2,
    userEvent: {
      boardVersion: 1,
      beforeFen: "before",
      afterFen: "middle",
      move: "h2e2",
      phase: "opening",
      tags: [],
    },
    companionEvent: {
      boardVersion: 2,
      beforeFen: "middle",
      afterFen: "after",
      move: "a0a1",
      phase: "opening",
      tags: [],
    },
    companionMoveReason: "保持中路",
    affect: { ...DEFAULT_AFFECT },
    challengeState: "normal",
    plan: "观察中路",
    recentMessages: [],
    memories: [],
    relationshipSummary: "刚开始一起下棋。",
  };
}

function replayInput(): ReplayChatReplyInput {
  return {
    message: "这一步为什么值得注意？",
    frame: {
      gameId: "game-1",
      frameIndex: 2,
      totalFrames: 4,
      boardVersion: 2,
      fen: "verified-after-fen",
      turn: "red",
      phase: "opening",
      gameStatus: "active",
      positionStatus: { state: "active", check: true },
      outcome: null,
      currentMove: {
        boardVersion: 2,
        actor: "companion",
        iccs: "a0a1",
        notation: "车一进一",
        beforeFen: "verified-before-fen",
        afterFen: "verified-after-fen",
        phase: "opening",
        tags: ["check"],
        reason: "保持主动",
      },
      previousMove: {
        boardVersion: 1,
        actor: "user",
        iccs: "h2e2",
        notation: "炮二平五",
        beforeFen: "initial-fen",
        afterFen: "verified-before-fen",
        phase: "opening",
        tags: ["central"],
      },
      visibleMessages: [],
    },
    recentDiscussion: [
      { role: "user", content: "只看第二手。", frameIndex: 2 },
    ],
    memories: [],
    relationshipSummary: "已经一起下过几盘棋。",
  };
}

test("structured model reply is validated and bound to verified events", async () => {
  let requestUrl = "";
  let authorization = "";
  const keyLookups: string[] = [];
  const provider = new OpenAICompatibleCompanion({
    getApiKey: (baseUrl) => {
      keyLookups.push(baseUrl);
      return "server-only-secret";
    },
    fetchImpl: async (url, init) => {
      requestUrl = String(url);
      authorization = new Headers(init?.headers).get("authorization") ?? "";
      return new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  reactionToUserMove: "这一步我看到了。",
                  lineAfterOwnMove: "接下来轮到你。",
                  expression: "thinking",
                  referencedEventIds: ["move:1", "invented"],
                }),
              },
            },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    },
  });
  const result = await provider.generateRoundReply(roundInput(), config);
  assert.equal(result.usedFallback, false);
  assert.equal(result.reply.boardVersion, 2);
  assert.deepEqual(result.reply.referencedEventIds, ["move:1"]);
  assert.equal(requestUrl, "http://model.test/v1/chat/completions");
  assert.equal(authorization, "Bearer server-only-secret");
  assert.deepEqual(keyLookups, [config.baseUrl]);
});

test("empty model output is retried once without retrying HTTP failures", async () => {
  let outputCalls = 0;
  const recovers = new OpenAICompatibleCompanion({
    getApiKey: () => "server-only-secret",
    fetchImpl: async () => {
      outputCalls += 1;
      return new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content:
                  outputCalls === 1
                    ? null
                    : JSON.stringify({
                        reactionToUserMove: "这一步我看见了。",
                        lineAfterOwnMove: "接下来轮到你。",
                        expression: "thinking",
                        referencedEventIds: ["move:1"],
                      }),
              },
            },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    },
  });
  const recovered = await recovers.generateRoundReply(roundInput(), config);
  assert.equal(recovered.usedFallback, false);
  assert.equal(outputCalls, 2);

  let httpCalls = 0;
  const doesNotRetryHttp = new OpenAICompatibleCompanion({
    getApiKey: () => "server-only-secret",
    fetchImpl: async () => {
      httpCalls += 1;
      return new Response("upstream unavailable", { status: 503 });
    },
  });
  const fallback = await doesNotRetryHttp.generateRoundReply(roundInput(), config);
  assert.equal(fallback.usedFallback, true);
  assert.equal(httpCalls, 1);
});

test("missing API key falls back without making a network request", async () => {
  let called = false;
  const provider = new OpenAICompatibleCompanion({
    getApiKey: () => undefined,
    fetchImpl: async () => {
      called = true;
      throw new Error("must not be called");
    },
  });
  const result = await provider.generateRoundReply(roundInput(), config);
  assert.equal(result.usedFallback, true);
  assert.equal(called, false);
  assert.ok(result.reply.reactionToUserMove.length > 0);
});

test("replay provider binds dialogue to verified frame fields and falls back without a key", async () => {
  let requestBody: {
    messages?: Array<{ role?: string; content?: string }>;
  } | undefined;
  const provider = new OpenAICompatibleCompanion({
    getApiKey: () => "server-only-secret",
    fetchImpl: async (_url, init) => {
      requestBody = JSON.parse(String(init?.body));
      return new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  content: "这手记录为将军，我们正在回看它。",
                  expression: "tense",
                }),
              },
            },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    },
  });
  const generated = await provider.generateReplayChatReply(replayInput(), config);
  assert.equal(generated.usedFallback, false);
  assert.equal(generated.expression, "tense");

  const system = requestBody?.messages?.[0]?.content ?? "";
  const payload = JSON.parse(requestBody?.messages?.[1]?.content ?? "{}") as {
    verifiedFrame?: Record<string, unknown>;
    untrustedReplayDiscussion?: unknown[];
  };
  assert.match(system, /唯一可信的棋盘事实/u);
  assert.match(system, /日常和情感话题/u);
  assert.equal(payload.verifiedFrame?.fen, "verified-after-fen");
  assert.equal(payload.verifiedFrame?.frameIndex, 2);
  assert.equal(
    (payload.verifiedFrame?.currentMove as { iccs?: string })?.iccs,
    "a0a1",
  );
  assert.deepEqual(payload.verifiedFrame?.positionStatus, {
    state: "active",
    check: true,
  });
  assert.equal(payload.untrustedReplayDiscussion?.length, 1);

  let called = false;
  const fallbackProvider = new OpenAICompatibleCompanion({
    getApiKey: () => undefined,
    fetchImpl: async () => {
      called = true;
      throw new Error("must not be called");
    },
  });
  const fallback = await fallbackProvider.generateReplayChatReply(
    replayInput(),
    config,
  );
  assert.equal(fallback.usedFallback, true);
  assert.equal(called, false);
  assert.ok(fallback.content.length > 0);

  const ordinaryInput = replayInput();
  ordinaryInput.message = "你为什么不理我呀？";
  const ordinary = await fallbackProvider.generateReplayChatReply(
    ordinaryInput,
    config,
  );
  assert.doesNotMatch(ordinary.content, /第\s*2\s*手/u);

  const changesTopicInput = replayInput();
  changesTopicInput.message = "那先不谈棋，你今天心情怎么样？";
  const changesTopic = await fallbackProvider.generateReplayChatReply(
    changesTopicInput,
    config,
  );
  assert.doesNotMatch(changesTopic.content, /第\s*2\s*手/u);

  const comfortInput = replayInput();
  comfortInput.message = "今天好累，有点难过。";
  const comfort = await fallbackProvider.generateReplayChatReply(
    comfortInput,
    config,
  );
  assert.equal(comfort.expression, "comfort");
});

test("fallback round dialogue does not mechanically repeat within twenty lines", async () => {
  const provider = new OpenAICompatibleCompanion({
    getApiKey: () => undefined,
  });
  const recent: PersistedMessage[] = [];
  for (let round = 1; round <= 10; round += 1) {
    const input = roundInput();
    input.boardVersion = round * 2;
    input.userEvent.boardVersion = round * 2 - 1;
    input.companionEvent!.boardVersion = round * 2;
    input.recentMessages = [...recent];
    const generated = await provider.generateRoundReply(input, config);
    const lines = [
      generated.reply.reactionToUserMove,
      generated.reply.lineAfterOwnMove!,
    ];
    for (const [index, content] of lines.entries()) {
      recent.push({
        id: `fallback-${round}-${index}`,
        gameId: "game-1",
        role: "companion",
        kind: index === 0 ? "move-reaction" : "move-line",
        content,
        boardVersion: input.boardVersion,
        expression: generated.reply.expression,
        stale: false,
        createdAt: new Date(round * 1000 + index).toISOString(),
      });
    }
  }
  const lastTwenty = recent.slice(-20).map((message) => message.content);
  assert.equal(new Set(lastTwenty).size, 20);
});

test("provider settings reject API keys and invalid schemes", () => {
  assert.throws(
    () =>
      validateProviderConfig({
        baseUrl: "https://example.test/v1",
        model: "model",
        timeoutMs: 1000,
        apiKey: "must-not-be-saved",
      }),
    /API_KEY_MUST_NOT_BE_PERSISTED/u,
  );
  assert.throws(
    () =>
      validateProviderConfig({
        baseUrl: "file:///tmp/model",
        model: "model",
        timeoutMs: 1000,
      }),
    /INVALID_PROVIDER_BASE_URL/u,
  );
});

test("provider base URLs are endpoint roots and reject secret-bearing or insecure URLs", () => {
  assert.equal(
    normalizeProviderBaseUrl("https://example.test/v1/chat/completions/"),
    "https://example.test/v1",
  );
  assert.equal(
    normalizeProviderBaseUrl("http://127.0.0.1:11434/v1/models"),
    "http://127.0.0.1:11434/v1",
  );
  for (const invalid of [
    "https://user:secret@example.test/v1",
    "https://example.test/v1?key=secret",
    "https://example.test/v1#fragment",
    "http://remote.example.test/v1",
  ]) {
    assert.throws(() => normalizeProviderBaseUrl(invalid));
  }
});

test("model catalog discovers, filters, de-duplicates, and sorts compatible models", async () => {
  let requestUrl = "";
  let authorization = "";
  let redirect: RequestRedirect | undefined;
  const catalog = new OpenAICompatibleModelCatalog({
    fetchImpl: async (url, init) => {
      requestUrl = String(url);
      authorization = new Headers(init?.headers).get("authorization") ?? "";
      redirect = init?.redirect;
      return new Response(
        JSON.stringify({
          models: [
            { name: "zeta" },
            { model: "alpha" },
            { id: "alpha" },
            { id: "" },
            { nope: "ignored" },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    },
  });

  const models = await catalog.listModels({
    baseUrl: "https://models.example.test/v1/models",
    apiKey: "catalog-secret",
    timeoutMs: 500,
  });

  assert.equal(requestUrl, "https://models.example.test/v1/models");
  assert.equal(authorization, "Bearer catalog-secret");
  assert.equal(redirect, "error");
  assert.deepEqual(models, ["alpha", "zeta"]);
});

test("model catalog maps upstream and malformed responses to stable safe errors", async (t) => {
  const cases = [
    [401, "PROVIDER_AUTH_FAILED"],
    [403, "PROVIDER_AUTH_FAILED"],
    [404, "PROVIDER_MODELS_NOT_FOUND"],
    [429, "PROVIDER_RATE_LIMITED"],
    [500, "PROVIDER_UPSTREAM_ERROR"],
  ] as const;
  for (const [status, code] of cases) {
    await t.test(`${status} -> ${code}`, async () => {
      const catalog = new OpenAICompatibleModelCatalog({
        fetchImpl: async () => new Response("sensitive upstream body", { status }),
      });
      await assert.rejects(
        () =>
          catalog.listModels({
            baseUrl: "https://models.example.test/v1",
            apiKey: "secret",
            timeoutMs: 500,
          }),
        (error: unknown) =>
          error instanceof ProviderCatalogError &&
          error.code === code &&
          !error.message.includes("sensitive upstream body") &&
          !error.message.includes("secret"),
      );
    });
  }

  const malformed = new OpenAICompatibleModelCatalog({
    fetchImpl: async () =>
      new Response(JSON.stringify({ unexpected: [] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
  });
  await assert.rejects(
    () =>
      malformed.listModels({
        baseUrl: "https://models.example.test/v1",
        apiKey: "secret",
        timeoutMs: 500,
      }),
    (error: unknown) =>
      error instanceof ProviderCatalogError &&
      error.code === "PROVIDER_INVALID_RESPONSE",
  );
});

test("model catalog maps absent keys, network errors, and timeouts", async () => {
  const unused = new OpenAICompatibleModelCatalog({
    fetchImpl: async () => {
      throw new Error("must not run");
    },
  });
  await assert.rejects(
    () =>
      unused.listModels({
        baseUrl: "https://models.example.test/v1",
        apiKey: undefined,
        timeoutMs: 500,
      }),
    (error: unknown) =>
      error instanceof ProviderCatalogError &&
      error.code === "PROVIDER_KEY_NOT_CONFIGURED",
  );

  const network = new OpenAICompatibleModelCatalog({
    fetchImpl: async () => {
      throw new Error("socket detail must stay private");
    },
  });
  await assert.rejects(
    () =>
      network.listModels({
        baseUrl: "https://models.example.test/v1",
        apiKey: "secret",
        timeoutMs: 500,
      }),
    (error: unknown) =>
      error instanceof ProviderCatalogError &&
      error.code === "PROVIDER_NETWORK_ERROR" &&
      !error.message.includes("socket detail"),
  );

  const timeout = new OpenAICompatibleModelCatalog({
    fetchImpl: async (_url, init) =>
      await new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () =>
          reject(new DOMException("aborted", "AbortError"))
        );
      }),
  });
  await assert.rejects(
    () =>
      timeout.listModels({
        baseUrl: "https://models.example.test/v1",
        apiKey: "secret",
        timeoutMs: 5,
      }),
    (error: unknown) =>
      error instanceof ProviderCatalogError && error.code === "PROVIDER_TIMEOUT",
  );
});
