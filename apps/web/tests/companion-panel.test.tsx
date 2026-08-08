import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, test } from "vitest";

import {
  CompanionPanel,
  isNearChatBottom,
  MessageBubble,
} from "../src/components/CompanionPanel";
import type { GameSnapshot } from "../src/types";
import type { TimelineMessage } from "../src/types";

function companion(values: Partial<TimelineMessage> = {}): TimelineMessage {
  return {
    id: "companion-message",
    role: "companion",
    text: "这一步我想先护住中路。",
    expression: "thinking",
    createdAt: "2026-08-09T00:00:00.000Z",
    ...values,
  };
}

describe("streaming companion message", () => {
  test("shows reasoning expanded while generating with a non-factual warning", () => {
    const html = renderToStaticMarkup(
      <MessageBubble
        message={companion({
          reasoning: "先比较两条候选路线，再回应她刚才的问题。",
          pending: true,
        })}
      />,
    );

    expect(html).toContain("脑内想法 · 模型草稿");
    expect(html).toContain('aria-expanded="true"');
    expect(html).toContain('aria-live="off"');
    expect(html).toContain('aria-label="模型推理草稿，不代表 DS 娘的真实内心"');
    expect(html).toContain("模型推理草稿，可能不准确");
    expect(html).toContain("先比较两条候选路线");
    expect(html).toContain("这一步我想先护住中路。");
  });

  test("starts completed reasoning collapsed and omits the panel entirely without reasoning", () => {
    const completed = renderToStaticMarkup(
      <MessageBubble message={companion({ reasoning: "完成的推理草稿" })} />,
    );
    expect(completed).toContain("脑内想法 · 模型草稿");
    expect(completed).toContain('aria-expanded="false"');
    expect(completed).not.toContain("完成的推理草稿");

    const noReasoning = renderToStaticMarkup(<MessageBubble message={companion()} />);
    expect(noReasoning).not.toContain("脑内想法");
    expect(noReasoning).not.toContain("模型推理草稿");
  });

  test("keeps streamed deltas silent and reserves one polite status for final replies", () => {
    const game: GameSnapshot = {
      id: "game-accessibility",
      fen: "initial",
      initialFen: "initial",
      turn: "red",
      status: "playing",
      statusText: "轮到你了",
      userColor: "red",
      boardVersion: 4,
      sequence: 1,
      expression: "thinking",
      legalMoves: [],
      moves: [],
      messages: [companion({ pending: true, streamProvisional: true })],
      affect: {
        joy: 0.5,
        tension: 0.3,
        confidence: 0.5,
        frustration: 0.1,
        playfulness: 0.5,
        userDistressConfidence: 0,
      },
      challengeState: "normal",
      createdAt: "2026-08-09T00:00:00.000Z",
      updatedAt: "2026-08-09T00:00:00.000Z",
    };
    const html = renderToStaticMarkup(
      <CompanionPanel
        game={game}
        connected
        busy
        onChat={async () => undefined}
      />,
    );

    expect(html).toContain('class="chat-timeline" aria-live="off"');
    expect(html).toContain('class="sr-only" role="status" aria-live="polite" aria-atomic="true"');
    expect(html).not.toContain("DS 娘回复：");

    const branchHtml = renderToStaticMarkup(
      <CompanionPanel
        game={game}
        connected
        busy={false}
        replayMode
        chatDisabledReason="试走分支暂不发送给 DS；返回原谱后可以继续讨论。"
        onChat={async () => undefined}
      />,
    );
    expect(branchHtml).toContain("返回原谱后可以继续讨论");
    expect(branchHtml).toContain("返回原谱后继续和 DS 讨论");
    expect(branchHtml).toContain("textarea id=\"message-input\"");
    expect(branchHtml).toContain("disabled");
  });
});

describe("chat timeline scroll following", () => {
  test("only follows a resize when the reader was already close to the latest message", () => {
    expect(isNearChatBottom({ scrollTop: 552, clientHeight: 400, scrollHeight: 1_000 })).toBe(true);
    expect(isNearChatBottom({ scrollTop: 500, clientHeight: 400, scrollHeight: 1_000 })).toBe(false);
  });
});
