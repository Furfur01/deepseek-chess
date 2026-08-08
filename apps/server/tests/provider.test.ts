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
