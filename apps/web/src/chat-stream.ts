import type { Expression } from "./types";

export type ChatStreamState = {
  content: string;
  reasoning: string;
  expression?: Expression;
  usedFallback: boolean;
  pending: boolean;
  error?: string;
};

export type ChatStreamUpdate =
  | { type: "content.delta"; delta: string; reset?: boolean }
  | { type: "reasoning.delta"; delta: string }
  | {
      type: "message.complete";
      content?: string;
      reasoning?: string;
      expression?: Expression;
      usedFallback?: boolean;
    }
  | { type: "message.error"; message: string };

export const INITIAL_CHAT_STREAM_STATE: ChatStreamState = {
  content: "",
  reasoning: "",
  usedFallback: false,
  pending: true,
};

export type ChatRequestIdentity = {
  gameId: string;
  boardVersion: number;
  sessionId?: number;
  frameIndex?: number;
};

export function chatRequestIdentityMatches(
  expected: ChatRequestIdentity,
  current: ChatRequestIdentity | null,
) {
  return (
    current !== null &&
    current.gameId === expected.gameId &&
    current.boardVersion === expected.boardVersion &&
    (expected.sessionId === undefined || current.sessionId === expected.sessionId) &&
    (expected.frameIndex === undefined || current.frameIndex === expected.frameIndex)
  );
}

export function reduceChatStream(
  state: ChatStreamState,
  update: ChatStreamUpdate,
): ChatStreamState {
  if (update.type === "content.delta") {
    if (!state.pending || (!update.delta && !update.reset)) return state;
    return {
      ...state,
      content: update.reset ? update.delta : state.content + update.delta,
      reasoning: update.reset ? "" : state.reasoning,
    };
  }
  if (update.type === "reasoning.delta") {
    if (!update.delta || !state.pending) return state;
    return { ...state, reasoning: state.reasoning + update.delta };
  }
  if (update.type === "message.error") {
    return { ...state, pending: false, error: update.message };
  }
  return {
    ...state,
    content: update.content ?? state.content,
    reasoning: update.reasoning ?? state.reasoning,
    expression: update.expression ?? state.expression,
    usedFallback: update.usedFallback ?? state.usedFallback,
    pending: false,
    error: undefined,
  };
}

export type ReasoningDisclosureState = {
  expanded: boolean;
  userControlled: boolean;
};

export type ReasoningDisclosureAction =
  | { type: "toggle" }
  | { type: "streaming.changed"; streaming: boolean };

export function createReasoningDisclosureState(
  streaming: boolean,
): ReasoningDisclosureState {
  return { expanded: streaming, userControlled: false };
}

export function reduceReasoningDisclosure(
  state: ReasoningDisclosureState,
  action: ReasoningDisclosureAction,
): ReasoningDisclosureState {
  if (action.type === "toggle") {
    return { expanded: !state.expanded, userControlled: true };
  }
  if (state.userControlled) return state;
  return { ...state, expanded: action.streaming };
}

export type ParsedSseEvent = {
  event: string;
  data: string;
  id?: string;
};

export function createSseParser(onEvent: (event: ParsedSseEvent) => void) {
  let buffer = "";
  let eventName = "message";
  let eventId: string | undefined;
  let dataLines: string[] = [];

  function dispatch() {
    if (dataLines.length === 0) {
      eventName = "message";
      return;
    }
    onEvent({
      event: eventName || "message",
      data: dataLines.join("\n"),
      ...(eventId === undefined ? {} : { id: eventId }),
    });
    eventName = "message";
    dataLines = [];
  }

  function processLine(line: string) {
    if (line === "") {
      dispatch();
      return;
    }
    if (line.startsWith(":")) return;
    const colon = line.indexOf(":");
    const field = colon < 0 ? line : line.slice(0, colon);
    let value = colon < 0 ? "" : line.slice(colon + 1);
    if (value.startsWith(" ")) value = value.slice(1);
    if (field === "event") eventName = value;
    else if (field === "data") dataLines.push(value);
    else if (field === "id" && !value.includes("\0")) eventId = value;
  }

  function push(chunk: string) {
    buffer += chunk;
    while (buffer.length > 0) {
      const lineEnd = buffer.search(/[\r\n]/);
      if (lineEnd < 0) return;
      const marker = buffer[lineEnd];
      if (marker === "\r" && lineEnd === buffer.length - 1) return;
      const markerLength = marker === "\r" && buffer[lineEnd + 1] === "\n" ? 2 : 1;
      const line = buffer.slice(0, lineEnd);
      buffer = buffer.slice(lineEnd + markerLength);
      processLine(line);
    }
  }

  function finish() {
    if (buffer.endsWith("\r")) buffer = buffer.slice(0, -1);
    if (buffer) processLine(buffer);
    buffer = "";
    dispatch();
  }

  return { push, finish };
}
