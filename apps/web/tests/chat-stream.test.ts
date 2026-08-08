import { describe, expect, test, vi } from "vitest";

import {
  INITIAL_CHAT_STREAM_STATE,
  chatRequestIdentityMatches,
  createReasoningDisclosureState,
  createSseParser,
  reduceChatStream,
  reduceReasoningDisclosure,
} from "../src/chat-stream";

describe("chat stream state", () => {
  test("accumulates both channels and treats done content as authoritative", () => {
    let state = { ...INITIAL_CHAT_STREAM_STATE };
    state = reduceChatStream(state, { type: "reasoning.delta", delta: "先看中路" });
    state = reduceChatStream(state, { type: "content.delta", delta: "我觉得" });
    state = reduceChatStream(state, { type: "content.delta", delta: "可以走。" });
    expect(state).toMatchObject({
      reasoning: "先看中路",
      content: "我觉得可以走。",
      pending: true,
    });

    state = reduceChatStream(state, {
      type: "message.complete",
      content: "我觉得这一步可以走。",
      expression: "thinking",
      usedFallback: false,
    });
    expect(state).toMatchObject({
      content: "我觉得这一步可以走。",
      reasoning: "先看中路",
      expression: "thinking",
      pending: false,
    });
    expect(reduceChatStream(state, { type: "content.delta", delta: "迟到内容" })).toBe(state);
  });

  test("supports fallback reset and clears provisional reasoning on completion", () => {
    let state = reduceChatStream(
      { ...INITIAL_CHAT_STREAM_STATE },
      { type: "reasoning.delta", delta: "未完成推理" },
    );
    state = reduceChatStream(state, { type: "content.delta", delta: "半句话" });
    state = reduceChatStream(state, {
      type: "content.delta",
      delta: "本地陪伴模式的完整回复。",
      reset: true,
    });
    expect(state.reasoning).toBe("");
    state = reduceChatStream(state, {
      type: "message.complete",
      content: "本地陪伴模式的完整回复。",
      reasoning: "",
      usedFallback: true,
    });
    expect(state).toMatchObject({
      content: "本地陪伴模式的完整回复。",
      reasoning: "",
      usedFallback: true,
      pending: false,
    });
  });

  test("auto-collapses completed reasoning unless the user chose a state", () => {
    let disclosure = createReasoningDisclosureState(true);
    expect(disclosure).toEqual({ expanded: true, userControlled: false });
    disclosure = reduceReasoningDisclosure(disclosure, {
      type: "streaming.changed",
      streaming: false,
    });
    expect(disclosure.expanded).toBe(false);

    disclosure = reduceReasoningDisclosure(
      createReasoningDisclosureState(true),
      { type: "toggle" },
    );
    expect(disclosure).toEqual({ expanded: false, userControlled: true });
    expect(reduceReasoningDisclosure(disclosure, {
      type: "streaming.changed",
      streaming: false,
    })).toEqual(disclosure);
  });

  test("rejects late live and replay identities across games, boards, frames and sessions", () => {
    expect(chatRequestIdentityMatches(
      { gameId: "game-a", boardVersion: 4 },
      { gameId: "game-a", boardVersion: 4 },
    )).toBe(true);
    expect(chatRequestIdentityMatches(
      { gameId: "game-a", boardVersion: 4 },
      { gameId: "game-a", boardVersion: 5 },
    )).toBe(false);

    const replay = {
      gameId: "game-a",
      boardVersion: 4,
      sessionId: 8,
      frameIndex: 12,
    };
    expect(chatRequestIdentityMatches(replay, { ...replay })).toBe(true);
    expect(chatRequestIdentityMatches(replay, { ...replay, gameId: "game-b" })).toBe(false);
    expect(chatRequestIdentityMatches(replay, { ...replay, frameIndex: 13 })).toBe(false);
    expect(chatRequestIdentityMatches(replay, { ...replay, sessionId: 9 })).toBe(false);
    expect(chatRequestIdentityMatches(replay, null)).toBe(false);
  });
});

describe("SSE parser", () => {
  test("parses chunk-split CRLF, comments and multiline data", () => {
    const onEvent = vi.fn();
    const parser = createSseParser(onEvent);
    parser.push(": keep-alive\r\nevent: reasoning-delta\r");
    parser.push("\nid: req-1\r\ndata: {\"requestId\":\"req-1\",\r\n");
    parser.push("data: \"delta\":\"想法\"}\r\n\r\nevent: content-delta\n");
    parser.push("data: {\"requestId\":\"req-1\",\"delta\":\"正文\"}\n\n");
    parser.finish();

    expect(onEvent).toHaveBeenCalledTimes(2);
    expect(onEvent.mock.calls[0]?.[0]).toEqual({
      event: "reasoning-delta",
      id: "req-1",
      data: "{\"requestId\":\"req-1\",\n\"delta\":\"想法\"}",
    });
    expect(onEvent.mock.calls[1]?.[0]).toEqual({
      event: "content-delta",
      id: "req-1",
      data: "{\"requestId\":\"req-1\",\"delta\":\"正文\"}",
    });
  });
});
