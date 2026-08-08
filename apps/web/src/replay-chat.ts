import type {
  ReplayChatReply,
  ReplayDiscussionTurn,
  TimelineMessage,
} from "./types";

export function toReplayDiscussionTurns(
  messages: TimelineMessage[],
  fallbackFrameIndex: number,
): ReplayDiscussionTurn[] {
  return messages
    .filter(
      (message) =>
        message.replayDiscussion &&
        (message.role === "user" || message.role === "companion"),
    )
    .slice(-12)
    .map((message) => ({
      role: message.role as "user" | "companion",
      content: message.text,
      frameIndex: message.replayFrameIndex ?? fallbackFrameIndex,
    }));
}

export function replayReplyMatches(
  reply: ReplayChatReply,
  expected: { gameId: string; frameIndex: number },
) {
  return (
    reply.gameId === expected.gameId &&
    reply.frameIndex === expected.frameIndex
  );
}
