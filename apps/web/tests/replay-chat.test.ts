import { describe, expect, test } from "vitest";

import {
  replayReplyMatches,
  toReplayDiscussionTurns,
} from "../src/replay-chat";
import type { ReplayChatReply, TimelineMessage } from "../src/types";

function message(
  id: string,
  role: TimelineMessage["role"],
  frameIndex: number | undefined,
  replayDiscussion = true,
): TimelineMessage {
  return {
    id,
    role,
    text: `内容-${id}`,
    replayDiscussion,
    replayFrameIndex: frameIndex,
    createdAt: "2026-08-08T10:00:00.000Z",
  };
}

describe("replay discussion helpers", () => {
  test("keeps the latest twelve replay turns with their original frame labels", () => {
    const messages = [
      message("historic", "companion", 1, false),
      ...Array.from({ length: 13 }, (_, index) =>
        message(String(index), index % 2 ? "companion" : "user", index),
      ),
      message("event", "game", 13),
    ];

    const turns = toReplayDiscussionTurns(messages, 99);

    expect(turns).toHaveLength(12);
    expect(turns[0]).toEqual({
      role: "companion",
      content: "内容-1",
      frameIndex: 1,
    });
    expect(turns.at(-1)?.frameIndex).toBe(12);
    expect(turns.some((turn) => turn.content === "内容-historic")).toBe(false);
  });

  test("uses the active frame only when a local replay message lacks a label", () => {
    expect(toReplayDiscussionTurns([message("draft", "user", undefined)], 8)).toEqual([
      { role: "user", content: "内容-draft", frameIndex: 8 },
    ]);
  });

  test("rejects replies from another game or frame", () => {
    const reply: ReplayChatReply = {
      gameId: "game-a",
      frameIndex: 4,
      totalFrames: 20,
      boardVersion: 4,
      fen: "fen",
      turn: "red",
      content: "reply",
      expression: "thinking",
      usedFallback: false,
    };

    expect(replayReplyMatches(reply, { gameId: "game-a", frameIndex: 4 })).toBe(true);
    expect(replayReplyMatches(reply, { gameId: "game-b", frameIndex: 4 })).toBe(false);
    expect(replayReplyMatches(reply, { gameId: "game-a", frameIndex: 5 })).toBe(false);
  });
});
