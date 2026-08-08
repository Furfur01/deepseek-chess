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
  type CompanionProviderStream,
  type CompanionProviderStreamEvent,
  type CompanionProviderStreamResult,
  type PersistedMessage,
  type ReplayChatReplyInput,
  type RoundReplyInput,
} from "../src/types.ts";

const config = {
  baseUrl: "http://model.test/v1/",
  model: "test-model",
  timeoutMs: 500,
};

function sseResponse(chunks: string[]): Response {
  const encoder = new TextEncoder();
  let index = 0;
  return new Response(
    new ReadableStream<Uint8Array>({
      pull(controller) {
        if (index >= chunks.length) {
          controller.close();
          return;
        }
        controller.enqueue(encoder.encode(chunks[index++]));
      },
    }),
    { status: 200, headers: { "content-type": "text/event-stream" } },
  );
}

function byteSseResponse(chunks: Uint8Array[]): Response {
  let index = 0;
  return new Response(
    new ReadableStream<Uint8Array>({
      pull(controller) {
        if (index >= chunks.length) {
          controller.close();
          return;
        }
        controller.enqueue(chunks[index++]);
      },
    }),
    { status: 200, headers: { "content-type": "text/event-stream" } },
  );
}

async function collectChatStream(stream: CompanionProviderStream): Promise<{
  events: CompanionProviderStreamEvent[];
  result: CompanionProviderStreamResult;
}> {
  const events: CompanionProviderStreamEvent[] = [];
  for (;;) {
    const next = await stream.next();
    if (next.done) return { events, result: next.value };
    events.push(next.value);
  }
}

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
    analysis: {
      analysisId: "analysis-verified-1",
      analysisRevision: 7,
      boardVersion: 2,
      currentPosition: {
        frameIndex: 2,
        turn: "red",
        depth: 12,
        seldepth: 18,
        nodes: 42_000,
        timeMs: 90,
        score: { cp: 80 },
        wdl: { win: 650, draw: 250, loss: 100 },
        lines: [
          {
            rank: 1,
            move: "b0c2",
            moveNotation: "马二进三",
            score: { cp: 80 },
            wdl: { win: 650, draw: 250, loss: 100 },
            pv: [
              { iccs: "b0c2", notation: "马二进三" },
              { iccs: "b9c7", notation: "马8进7" },
            ],
          },
        ],
      },
      decisionPosition: {
        frameIndex: 1,
        turn: "black",
        depth: 12,
        score: { cp: 35 },
        wdl: { win: 520, draw: 330, loss: 150 },
        lines: [
          {
            rank: 1,
            move: "b0b1",
            moveNotation: "车九进一",
            score: { cp: 35 },
            wdl: { win: 520, draw: 330, loss: 150 },
            pv: [
              { iccs: "b0b1", notation: "车九进一" },
              { iccs: "b9b8", notation: "车9进1" },
            ],
          },
        ],
      },
      move: {
        frameIndex: 2,
        iccs: "a0a1",
        notation: "车一进一",
        side: "black",
        lossCp: 120,
        lossExpectedPoints: 0.18,
        classification: "mistake",
        bestMove: "b0b1",
        bestMoveNotation: "车九进一",
      },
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
  let requestBody: Record<string, unknown> = {};
  const keyLookups: string[] = [];
  const provider = new OpenAICompatibleCompanion({
    getApiKey: (baseUrl) => {
      keyLookups.push(baseUrl);
      return "server-only-secret";
    },
    fetchImpl: async (url, init) => {
      requestUrl = String(url);
      authorization = new Headers(init?.headers).get("authorization") ?? "";
      requestBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return new Response(
        JSON.stringify({
          choices: [
            {
              finish_reason: "stop",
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
  assert.equal(requestBody.stream, undefined);
  assert.deepEqual(requestBody.response_format, { type: "json_object" });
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
    stream?: boolean;
    response_format?: unknown;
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
              finish_reason: "stop",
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
  assert.equal(requestBody?.stream, true);
  assert.equal(requestBody?.response_format, undefined);

  const system = requestBody?.messages?.[0]?.content ?? "";
  const payload = JSON.parse(requestBody?.messages?.[1]?.content ?? "{}") as {
    verifiedFrame?: Record<string, unknown>;
    verifiedEngineAnalysis?: Record<string, unknown> | null;
  };
  assert.match(system, /唯一可信的棋盘事实/u);
  assert.match(system, /日常和情感话题/u);
  assert.match(system, /红方视角/u);
  assert.match(system, /若为 null，则不得生成或建议最佳着/u);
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
  assert.equal(
    payload.verifiedEngineAnalysis?.analysisId,
    "analysis-verified-1",
  );
  assert.deepEqual(
    (payload.verifiedEngineAnalysis?.currentPosition as { score?: unknown })
      ?.score,
    { cp: 80 },
  );
  assert.equal(
    (payload.verifiedEngineAnalysis?.decisionPosition as {
      frameIndex?: number;
    })?.frameIndex,
    1,
  );
  assert.equal(
    (payload.verifiedEngineAnalysis?.move as { classification?: string })
      ?.classification,
    "mistake",
  );
  assert.deepEqual(
    requestBody?.messages?.slice(2).map((message) => ({
      role: message.role,
      content: message.content,
    })),
    [
      { role: "user", content: "只看第二手。" },
      { role: "user", content: "这一步为什么值得注意？" },
    ],
  );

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
  assert.match(fallback.content, /评为“错误”/u);
  assert.match(fallback.content, /车九进一/u);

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

test("active chat keeps real multi-turn roles and accepts a substantial reply", async () => {
  let requestBody: {
    max_tokens?: number;
    stream?: boolean;
    response_format?: unknown;
    thinking?: { type?: string };
    messages?: Array<{ role?: string; content?: string }>;
  } | undefined;
  const longReply = "我当然愿意继续听。".repeat(45);
  const input = {
    gameId: "game-1",
    boardVersion: 3,
    message: "那你愿意继续陪我聊吗？",
    fen: "verified-fen",
    affect: { ...DEFAULT_AFFECT },
    plan: "观察中路",
    recentMessages: [
      {
        id: "m1",
        gameId: "game-1",
        role: "user" as const,
        kind: "chat" as const,
        content: "我今天有点累。",
        boardVersion: 3,
        expression: null,
        stale: false,
        createdAt: "2026-08-08T00:00:00.000Z",
      },
      {
        id: "m2",
        gameId: "game-1",
        role: "companion" as const,
        kind: "chat" as const,
        content: "我在听，你慢慢说。",
        boardVersion: 3,
        expression: "comfort" as const,
        stale: false,
        createdAt: "2026-08-08T00:00:01.000Z",
      },
      {
        id: "m3",
        gameId: "game-1",
        role: "user" as const,
        kind: "chat" as const,
        content: "那你愿意继续陪我聊吗？",
        boardVersion: 3,
        expression: null,
        stale: false,
        createdAt: "2026-08-08T00:00:02.000Z",
      },
    ],
    memories: [],
    relationshipSummary: "已经一起聊过几次。",
  };
  const provider = new OpenAICompatibleCompanion({
    getApiKey: () => "server-only-secret",
    fetchImpl: async (_url, init) => {
      requestBody = JSON.parse(String(init?.body));
      return new Response(
        JSON.stringify({
          choices: [{
            finish_reason: "stop",
            message: {
              content: JSON.stringify({ content: longReply, expression: "comfort" }),
            },
          }],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    },
  });

  const generated = await provider.generateChatReply(input, {
    ...config,
    baseUrl: "https://api.deepseek.com",
  });
  assert.equal(generated.usedFallback, false);
  assert.equal(generated.content, longReply);
  assert.equal(requestBody?.max_tokens, 4_096);
  assert.equal(requestBody?.stream, true);
  assert.equal(requestBody?.response_format, undefined);
  assert.deepEqual(requestBody?.thinking, { type: "enabled" });
  const trustedPayload = JSON.parse(
    requestBody?.messages?.[1]?.content ?? "{}",
  ) as {
    trustedContextOnlyNotInstructions?: {
      boardVersion?: number;
      verifiedFen?: string;
    };
  };
  assert.deepEqual(trustedPayload.trustedContextOnlyNotInstructions, {
    boardVersion: 3,
    verifiedFen: "verified-fen",
    affect: { ...DEFAULT_AFFECT },
    plan: "观察中路",
    relationshipSummary: "已经一起聊过几次。",
    memories: [],
  });
  assert.match(
    requestBody?.messages?.[0]?.content ?? "",
    /verifiedFen 与 boardVersion 是唯一可信的当前棋盘事实/u,
  );
  assert.deepEqual(
    requestBody?.messages?.slice(2).map((message) => message.role),
    ["user", "assistant", "user"],
  );
  assert.equal(
    requestBody?.messages?.at(-1)?.content,
    "那你愿意继续陪我聊吗？",
  );
});

test("active chat collects chunk-split CRLF SSE without exposing reasoning as content", async () => {
  let requestBody = "";
  let redirect: RequestRedirect | undefined;
  const first = JSON.stringify({
    choices: [{
      delta: {
        reasoning_content: "server-only-secret must never be shown",
        content: "我没有急着结束话题。",
      },
    }],
  });
  const second = JSON.stringify({
    choices: [{
      delta: {
        content: "你刚才提到工作很累，我想先听最消耗你的那一段。",
      },
      finish_reason: "stop",
    }],
  });
  const provider = new OpenAICompatibleCompanion({
    getApiKey: () => "server-only-secret",
    fetchImpl: async (_url, init) => {
      requestBody = String(init?.body);
      redirect = init?.redirect;
      return sseResponse([
        `data: ${first.slice(0, 24)}`,
        `${first.slice(24)}\r`,
        "\n\r\n",
        `data: ${second}\r\n\r\n`,
        "data: [DO",
        "NE]\r\n\r\n",
      ]);
    },
  });

  const generated = await provider.generateChatReply({
    gameId: "game-1",
    boardVersion: 3,
    message: "今天工作很累，别很快结束话题。",
    fen: "verified-fen",
    affect: { ...DEFAULT_AFFECT },
    plan: "观察中路",
    recentMessages: [],
    memories: [],
    relationshipSummary: "",
  }, { ...config, baseUrl: "https://api.deepseek.com" });

  assert.equal(generated.usedFallback, false);
  assert.equal(generated.expression, "comfort");
  assert.equal(
    generated.content,
    "我没有急着结束话题。你刚才提到工作很累，我想先听最消耗你的那一段。",
  );
  assert.doesNotMatch(generated.content, /server-only-secret/u);
  assert.doesNotMatch(requestBody, /server-only-secret/u);
  assert.equal(redirect, "error");
  const parsedRequest = JSON.parse(requestBody) as Record<string, unknown>;
  assert.equal(parsedRequest.stream, true);
  assert.equal(parsedRequest.response_format, undefined);
  assert.deepEqual(parsedRequest.thinking, { type: "enabled" });
  assert.equal(parsedRequest.reasoning_effort, "high");
  assert.equal(parsedRequest.temperature, undefined);
});

test("provider redacts key and FEN split across reasoning and content channels", async () => {
  const apiKey = "cross-channel-secret";
  const payload = [
    `data: ${JSON.stringify({
      choices: [{
        delta: {
          reasoning_content: "先核对 cross-channel-",
          content: "secret，",
        },
      }],
    })}\r\r`,
    `data: ${JSON.stringify({
      choices: [{
        delta: {
          reasoning_content: "再核对 verified-",
          content: "fen，然后认真陪你把话说完。",
        },
        finish_reason: "stop",
      }],
    })}\r\r`,
  ].join("");
  const encoded = new TextEncoder().encode(payload);
  const provider = new OpenAICompatibleCompanion({
    getApiKey: () => apiKey,
    fetchImpl: async (_url, init) => {
      assert.doesNotMatch(String(init?.body), /cross-channel-secret/u);
      return byteSseResponse(Array.from(encoded, (byte) => Uint8Array.of(byte)));
    },
  });

  const streamed = await collectChatStream(provider.streamChatReply({
    gameId: "game-1",
    boardVersion: 3,
    message: "请认真陪我聊。",
    fen: "verified-fen",
    affect: { ...DEFAULT_AFFECT },
    plan: "观察中路",
    recentMessages: [],
    memories: [],
    relationshipSummary: "",
  }, { ...config, baseUrl: "https://api.deepseek.com" }));

  const reasoning = streamed.events
    .filter((event) => event.type === "reasoning-delta")
    .map((event) => event.delta)
    .join("");
  const content = streamed.events
    .filter((event) => event.type === "content-delta" && !event.reset)
    .map((event) => event.delta)
    .join("");
  assert.match(reasoning, /\[已隐藏\]/u);
  const exposedInWireOrder = streamed.events
    .filter((event) => event.type === "reasoning-delta" || !event.reset)
    .map((event) => event.delta)
    .join("");
  for (const exposed of [reasoning, content, reasoning + content, exposedInWireOrder]) {
    assert.doesNotMatch(exposed, /cross-channel-secret|verified-fen/u);
  }
  assert.match(content, /认真陪你把话说完/u);
  assert.equal(streamed.result.usedFallback, false);
  assert.equal(streamed.result.upstreamComplete, true);
});

test("redaction remains bounded for a long repetitive-prefix API key", async () => {
  const apiKey = `${"a".repeat(8_191)}b`;
  const provider = new OpenAICompatibleCompanion({
    getApiKey: () => apiKey,
    fetchImpl: async () => sseResponse([
      `data: ${JSON.stringify({
        choices: [{
          delta: {
            reasoning_content: "a".repeat(50_000),
            content: "我已经检查完了。",
          },
          finish_reason: "stop",
        }],
      })}\n\n`,
    ]),
  });
  const started = performance.now();
  const generated = await provider.generateChatReply({
    gameId: "game-1",
    boardVersion: 3,
    message: "检查好了吗？",
    fen: "verified-fen",
    affect: { ...DEFAULT_AFFECT },
    plan: "观察中路",
    recentMessages: [],
    memories: [],
    relationshipSummary: "",
  }, config);
  const elapsed = performance.now() - started;
  assert.equal(generated.usedFallback, false);
  assert.equal(generated.content, "我已经检查完了。");
  assert.ok(elapsed < 1_000, `redaction took ${elapsed}ms`);
});

test("length finish and reasoning-only streams reset provisional text to fallback", async () => {
  const provider = new OpenAICompatibleCompanion({
    getApiKey: () => "server-only-secret",
    fetchImpl: async () => sseResponse([
      `data: ${JSON.stringify({
        choices: [{
          delta: {
            reasoning_content: "还在推理",
            content: "这是一句没写完的",
          },
          finish_reason: "length",
        }],
      })}\n\n`,
      "data: [DONE]\n\n",
    ]),
  });
  const streamed = await collectChatStream(provider.streamChatReply({
    gameId: "game-1",
    boardVersion: 3,
    message: "你还在吗？",
    fen: "verified-fen",
    affect: { ...DEFAULT_AFFECT },
    plan: "观察中路",
    recentMessages: [],
    memories: [],
    relationshipSummary: "",
  }, config));

  const reset = streamed.events.find(
    (event) => event.type === "content-delta" && event.reset,
  );
  assert.ok(reset && reset.type === "content-delta");
  assert.equal(reset.delta, streamed.result.content);
  assert.equal(streamed.result.usedFallback, true);
  assert.equal(streamed.result.upstreamComplete, false);
  assert.doesNotMatch(streamed.result.content, /没写完/u);
});

test("SSE accepts only stop and ignores events later in the same chunk", async (t) => {
  const input = {
    gameId: "game-1",
    boardVersion: 3,
    message: "请完整回答。",
    fen: "verified-fen",
    affect: { ...DEFAULT_AFFECT },
    plan: "观察中路",
    recentMessages: [],
    memories: [],
    relationshipSummary: "",
  };

  for (const finishReason of ["content_filter", "tool_calls", "vendor_unknown"]) {
    await t.test(finishReason, async () => {
      const provider = new OpenAICompatibleCompanion({
        getApiKey: () => "server-only-secret",
        fetchImpl: async () => sseResponse([
          `data: ${JSON.stringify({
            choices: [{
              delta: { content: `不应提交的 ${finishReason}` },
              finish_reason: finishReason,
            }],
          })}\n\ndata: [DONE]\n\n`,
        ]),
      });
      const streamed = await collectChatStream(provider.streamChatReply(input, config));
      assert.equal(streamed.result.usedFallback, true);
      assert.equal(streamed.result.upstreamComplete, false);
      assert.ok(streamed.events.some(
        (event) => event.type === "content-delta" && event.reset,
      ));
      assert.doesNotMatch(streamed.result.content, new RegExp(finishReason, "u"));
    });
  }

  await t.test("stop excludes a late delta from the same network chunk", async () => {
    const terminal = `data: ${JSON.stringify({
      choices: [{
        delta: { content: "这是完整回答。" },
        finish_reason: "stop",
      }],
    })}\n\n`;
    const late = `data: ${JSON.stringify({
      choices: [{ delta: { content: "这段迟到内容绝不能出现。" } }],
    })}\n\n`;
    const provider = new OpenAICompatibleCompanion({
      getApiKey: () => "server-only-secret",
      fetchImpl: async () => sseResponse([terminal + late]),
    });
    const generated = await provider.generateChatReply(input, config);
    assert.equal(generated.usedFallback, false);
    assert.equal(generated.content, "这是完整回答。");
    assert.doesNotMatch(generated.content, /迟到/u);
  });

  await t.test("DONE without finish_reason remains compatible", async () => {
    const provider = new OpenAICompatibleCompanion({
      getApiKey: () => "server-only-secret",
      fetchImpl: async () => sseResponse([
        `data: ${JSON.stringify({
          choices: [{ delta: { content: "兼容服务的完整回答。" } }],
        })}\n\ndata: [DONE]\n\n`,
      ]),
    });
    const generated = await provider.generateChatReply(input, config);
    assert.equal(generated.usedFallback, false);
    assert.equal(generated.content, "兼容服务的完整回答。");
  });
});

test("reasoning is ephemeral and capped at 12000 code points", async () => {
  const provider = new OpenAICompatibleCompanion({
    getApiKey: () => "short-key",
    fetchImpl: async () => sseResponse([
      `data: ${JSON.stringify({
        choices: [{
          delta: {
            reasoning_content: "想".repeat(12_100),
            content: "我想清楚了，现在认真回答你。",
          },
          finish_reason: "stop",
        }],
      })}\n\n`,
    ]),
  });
  const streamed = await collectChatStream(provider.streamChatReply({
    gameId: "game-1",
    boardVersion: 3,
    message: "想好了吗？",
    fen: "verified-fen",
    affect: { ...DEFAULT_AFFECT },
    plan: "观察中路",
    recentMessages: [],
    memories: [],
    relationshipSummary: "",
  }, config));
  const reasoning = streamed.events
    .filter((event) => event.type === "reasoning-delta")
    .map((event) => event.delta)
    .join("");
  assert.equal([...reasoning].length, 12_000);
  assert.equal(streamed.result.reasoningTruncated, true);
  assert.equal(streamed.result.content, "我想清楚了，现在认真回答你。");
});

test("incomplete timed-out chat replaces provisional text with local fallback", async () => {
  const encoder = new TextEncoder();
  const provider = new OpenAICompatibleCompanion({
    getApiKey: () => "server-only-secret",
    fetchImpl: async (_url, init) =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(encoder.encode(
              `data: ${JSON.stringify({
                choices: [{ delta: { content: "我已经听见你说累了，我们先从今天最难熬的那一段聊起。" } }],
              })}\n\n`,
            ));
            init?.signal?.addEventListener(
              "abort",
              () => controller.error(new DOMException("Aborted", "AbortError")),
              { once: true },
            );
          },
        }),
        { headers: { "content-type": "text/event-stream" } },
      ),
  });

  const generated = await provider.generateChatReply({
    gameId: "game-1",
    boardVersion: 3,
    message: "今天工作很累。",
    fen: "verified-fen",
    affect: { ...DEFAULT_AFFECT },
    plan: "观察中路",
    recentMessages: [],
    memories: [],
    relationshipSummary: "",
  }, { ...config, timeoutMs: 10 });

  assert.equal(generated.usedFallback, true);
  assert.doesNotMatch(generated.content, /最难熬的那一段/u);
  assert.equal(generated.expression, "comfort");
});

test("external abort stops provider streaming without emitting fallback", async () => {
  const encoder = new TextEncoder();
  const provider = new OpenAICompatibleCompanion({
    getApiKey: () => "short-key",
    fetchImpl: async (_url, init) =>
      new Response(new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(encoder.encode(`data: ${JSON.stringify({
            choices: [{
              delta: {
                reasoning_content:
                  "这一段足够长，会先作为临时推理显示，而且会超过滚动脱敏窗口，确保测试真正进入外部中止路径。",
              },
            }],
          })}\n\n`));
          init?.signal?.addEventListener("abort", () => {
            controller.error(new DOMException("Aborted", "AbortError"));
          }, { once: true });
        },
      }), { headers: { "content-type": "text/event-stream" } }),
  });
  const controller = new AbortController();
  const stream = provider.streamChatReply({
    gameId: "game-1",
    boardVersion: 3,
    message: "慢慢想。",
    fen: "verified-fen",
    affect: { ...DEFAULT_AFFECT },
    plan: "观察中路",
    recentMessages: [],
    memories: [],
    relationshipSummary: "",
  }, config, controller.signal);
  const first = await stream.next();
  assert.equal(first.done, false);
  if (first.done) assert.fail("expected a reasoning delta before abort");
  assert.equal(first.value.type, "reasoning-delta");
  const pending = stream.next();
  controller.abort();
  await assert.rejects(
    () => pending,
    (error: unknown) =>
      error instanceof DOMException && error.name === "AbortError",
  );
});

test("valid deltas refresh the idle timeout", async () => {
  const encoder = new TextEncoder();
  const provider = new OpenAICompatibleCompanion({
    getApiKey: () => "server-only-secret",
    streamTotalTimeoutFloorMs: 100,
    streamTotalTimeoutCapMs: 200,
    fetchImpl: async (_url, init) =>
      new Response(new ReadableStream<Uint8Array>({
        start(controller) {
          let closed = false;
          const emit = (delay: number, value: unknown): void => {
            setTimeout(() => {
              if (closed) return;
              controller.enqueue(encoder.encode(
                `data: ${JSON.stringify(value)}\n\n`,
              ));
            }, delay);
          };
          emit(0, { choices: [{ delta: { reasoning_content: "先想一想。" } }] });
          emit(8, { choices: [{ delta: { reasoning_content: "继续核对。" } }] });
          setTimeout(() => {
            if (closed) return;
            controller.enqueue(encoder.encode(`data: ${JSON.stringify({
              choices: [{
                delta: { content: "我想好了，继续陪你聊。" },
                finish_reason: "stop",
              }],
            })}\n\n`));
            closed = true;
            controller.close();
          }, 16);
          init?.signal?.addEventListener("abort", () => {
            if (closed) return;
            closed = true;
            controller.error(new DOMException("Aborted", "AbortError"));
          }, { once: true });
        },
      }), { headers: { "content-type": "text/event-stream" } }),
  });

  const generated = await provider.generateChatReply({
    gameId: "game-1",
    boardVersion: 3,
    message: "慢慢想。",
    fen: "verified-fen",
    affect: { ...DEFAULT_AFFECT },
    plan: "观察中路",
    recentMessages: [],
    memories: [],
    relationshipSummary: "",
  }, { ...config, timeoutMs: 12 });
  assert.equal(generated.usedFallback, false);
  assert.match(generated.content, /继续陪你聊/u);
});

test("continuous reasoning still obeys the total stream deadline", async () => {
  const encoder = new TextEncoder();
  const provider = new OpenAICompatibleCompanion({
    getApiKey: () => "server-only-secret",
    streamTotalTimeoutFloorMs: 40,
    streamTotalTimeoutCapMs: 40,
    fetchImpl: async (_url, init) =>
      new Response(new ReadableStream<Uint8Array>({
        start(controller) {
          let closed = false;
          const interval = setInterval(() => {
            if (closed) return;
            controller.enqueue(encoder.encode(`data: ${JSON.stringify({
              choices: [{ delta: { reasoning_content: "仍在想。" } }],
            })}\n\n`));
          }, 4);
          init?.signal?.addEventListener("abort", () => {
            if (closed) return;
            closed = true;
            clearInterval(interval);
            controller.error(new DOMException("Aborted", "AbortError"));
          }, { once: true });
        },
      }), { headers: { "content-type": "text/event-stream" } }),
  });
  const started = performance.now();
  const generated = await provider.generateChatReply({
    gameId: "game-1",
    boardVersion: 3,
    message: "想好再说。",
    fen: "verified-fen",
    affect: { ...DEFAULT_AFFECT },
    plan: "观察中路",
    recentMessages: [],
    memories: [],
    relationshipSummary: "",
  }, { ...config, timeoutMs: 15 });
  const elapsed = performance.now() - started;
  assert.equal(generated.usedFallback, true);
  assert.ok(elapsed >= 25 && elapsed < 250, `elapsed ${elapsed}ms`);
});

test("empty or malformed chat streams use the local fallback", async () => {
  let calls = 0;
  const provider = new OpenAICompatibleCompanion({
    getApiKey: () => "server-only-secret",
    fetchImpl: async () => {
      calls += 1;
      return sseResponse([
        "data: {malformed}\r\n\r\n",
        `data: ${JSON.stringify({
          choices: [{ delta: { reasoning_content: "not user-facing" } }],
        })}\n\n`,
        "data: [DONE]\n\n",
      ]);
    },
  });

  const generated = await provider.generateChatReply({
    gameId: "game-1",
    boardVersion: 3,
    message: "你还在吗？",
    fen: "verified-fen",
    affect: { ...DEFAULT_AFFECT },
    plan: "观察中路",
    recentMessages: [],
    memories: [],
    relationshipSummary: "",
  }, config);

  assert.equal(calls, 1);
  assert.equal(generated.usedFallback, true);
  assert.doesNotMatch(generated.content, /not user-facing/u);
});

test("active chat accepts safe plain text when a compatible model ignores JSON mode", async () => {
  let calls = 0;
  let requestBody: Record<string, unknown> = {};
  const provider = new OpenAICompatibleCompanion({
    getApiKey: () => "server-only-secret",
    fetchImpl: async (_url, init) => {
      calls += 1;
      requestBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return new Response(
        JSON.stringify({
          choices: [{
            finish_reason: "stop",
            message: { content: "我听见你说今天很累了。棋先放着，我们把今天最消耗你的那件事慢慢说完，我不会急着收尾。" },
          }],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    },
  });

  const generated = await provider.generateChatReply({
    gameId: "game-1",
    boardVersion: 3,
    message: "今天工作很累，别很快结束话题。",
    fen: "verified-fen",
    affect: { ...DEFAULT_AFFECT },
    plan: "观察中路",
    recentMessages: [],
    memories: [],
    relationshipSummary: "",
  }, config);

  assert.equal(calls, 1);
  assert.equal(generated.usedFallback, false);
  assert.match(generated.content, /不会急着收尾/u);
  assert.equal(requestBody.temperature, 0.78);
  assert.equal(requestBody.thinking, undefined);
  assert.equal(requestBody.reasoning_effort, undefined);
});

test("non-stream compatibility accepts only finish_reason stop", async (t) => {
  const input = {
    gameId: "game-1",
    boardVersion: 3,
    message: "请完整回答。",
    fen: "verified-fen",
    affect: { ...DEFAULT_AFFECT },
    plan: "观察中路",
    recentMessages: [],
    memories: [],
    relationshipSummary: "",
  };
  for (const finishReason of [undefined, "length", "content_filter", "tool_calls", "vendor_unknown"]) {
    await t.test(finishReason ?? "missing", async () => {
      const provider = new OpenAICompatibleCompanion({
        getApiKey: () => "server-only-secret",
        fetchImpl: async () => new Response(JSON.stringify({
          choices: [{
            ...(finishReason ? { finish_reason: finishReason } : {}),
            message: { content: `这段兼容响应不能提交 ${finishReason ?? "missing"}` },
          }],
        }), { headers: { "content-type": "application/json" } }),
      });
      const streamed = await collectChatStream(provider.streamChatReply(input, config));
      assert.equal(streamed.result.usedFallback, true);
      assert.equal(streamed.result.upstreamComplete, false);
      assert.ok(streamed.events.some(
        (event) => event.type === "content-delta" && event.reset,
      ));
      assert.doesNotMatch(streamed.result.content, /兼容响应不能提交/u);
    });
  }
});

test("non-stream JSON responses are rejected before or while exceeding 256 KiB", async (t) => {
  const input = {
    gameId: "game-1",
    boardVersion: 3,
    message: "请完整回答。",
    fen: "verified-fen",
    affect: { ...DEFAULT_AFFECT },
    plan: "观察中路",
    recentMessages: [],
    memories: [],
    relationshipSummary: "",
  };

  await t.test("declared Content-Length", async () => {
    const provider = new OpenAICompatibleCompanion({
      getApiKey: () => "server-only-secret",
      fetchImpl: async () => new Response("{}", {
        headers: {
          "content-type": "application/json",
          "content-length": String(256 * 1_024 + 1),
        },
      }),
    });
    const generated = await provider.generateChatReply(input, config);
    assert.equal(generated.usedFallback, true);
  });

  await t.test("chunked body without Content-Length", async () => {
    const oversized = JSON.stringify({
      choices: [{
        finish_reason: "stop",
        message: { content: "蓝".repeat(140_000) },
      }],
    });
    const encoded = new TextEncoder().encode(oversized);
    const provider = new OpenAICompatibleCompanion({
      getApiKey: () => "server-only-secret",
      fetchImpl: async () => {
        const chunks = [encoded.slice(0, 140_000), encoded.slice(140_000)];
        let index = 0;
        return new Response(new ReadableStream<Uint8Array>({
          pull(controller) {
            const chunk = chunks[index++];
            if (chunk) controller.enqueue(chunk);
            else controller.close();
          },
        }), { headers: { "content-type": "application/json" } });
      },
    });
    const generated = await provider.generateChatReply(input, config);
    assert.equal(generated.usedFallback, true);
  });
});

test("streamed chat text is sanitized and capped at 1200 code points", async () => {
  const oversized = `前面\u0000${"蓝".repeat(1_250)}`;
  const provider = new OpenAICompatibleCompanion({
    getApiKey: () => "server-only-secret",
    fetchImpl: async () => sseResponse([
      `data: ${JSON.stringify({
        choices: [{
          delta: { content: oversized },
          finish_reason: "stop",
        }],
      })}\n\n`,
    ]),
  });

  const generated = await provider.generateChatReply({
    gameId: "game-1",
    boardVersion: 3,
    message: "多说一点。",
    fen: "verified-fen",
    affect: { ...DEFAULT_AFFECT },
    plan: "观察中路",
    recentMessages: [],
    memories: [],
    relationshipSummary: "",
  }, config);

  assert.equal(generated.usedFallback, false);
  assert.equal([...generated.content].length, 1_200);
  assert.doesNotMatch(generated.content, /\u0000/u);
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
