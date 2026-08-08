import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, test, vi } from "vitest";

import { ReplayControls } from "../src/components/ReplayControls";
import { ReplayVariationPanel } from "../src/components/ReplayVariationPanel";
import { canSelectBoardPiece } from "../src/components/Board";
import type {
  ReplayVariationHint,
  ReplayVariationPosition,
} from "../src/types";

const position: ReplayVariationPosition = {
  gameId: "game-a",
  rootFrameIndex: 5,
  mainlineBoardVersion: 18,
  positionKey: "position-a",
  rootFen: "root-fen",
  fen: "branch-fen",
  turn: "black",
  phase: "middle",
  status: { state: "active", check: false },
  legalMoves: ["a9a8"],
  moves: [],
};

const hint: ReplayVariationHint = {
  gameId: "game-a",
  rootFrameIndex: 5,
  mainlineBoardVersion: 18,
  positionKey: "position-a",
  fen: "branch-fen",
  turn: "black",
  powerProfile: "max",
  threadsUsed: 16,
  threadsAvailable: 16,
  state: "complete",
  depth: 21,
  nodes: 1_250_000,
  score: { cp: -42 },
  wdl: { win: 260, draw: 340, loss: 400 },
  lines: [
    {
      rank: 1,
      move: "a9a8",
      moveNotation: "车１进１",
      score: { cp: -42 },
      wdl: { win: 260, draw: 340, loss: 400 },
      pv: [{ iccs: "a9a8", notation: "车１进１" }],
    },
  ],
};

describe("replay variation controls", () => {
  test("allows the side to move in a branch instead of hard-coding Red", () => {
    expect(canSelectBoardPiece("black", "black", "black")).toBe(true);
    expect(canSelectBoardPiece("red", "black", "black")).toBe(false);
    expect(canSelectBoardPiece("black", "black", "red")).toBe(false);
  });

  test("makes the original-frame boundary and reversible branch actions explicit", () => {
    const html = renderToStaticMarkup(
      <ReplayControls
        index={5}
        total={20}
        playing={false}
        moveLabel="炮二平五"
        sourceLabel="本局复盘"
        onSeek={vi.fn()}
        onTogglePlay={vi.fn()}
        onOpenRecord={vi.fn()}
        variation={{ rootIndex: 5, branchPly: 0, pending: false }}
        onStartVariation={vi.fn()}
        onUndoVariation={vi.fn()}
        onExitVariation={vi.fn()}
        onExit={vi.fn()}
      />,
    );

    expect(html).toContain("试走分支 · 源自第 5 手");
    expect(html).toContain("原谱未改动");
    expect(html).toContain("返回原谱");
    expect(html).toContain("撤回一步");
    expect(html).toContain("disabled");
    expect(html).not.toContain("自动播放棋谱");
  });

  test("shows full-thread engine metadata and the current candidates", () => {
    const html = renderToStaticMarkup(
      <ReplayVariationPanel
        position={position}
        hint={hint}
        pending={false}
        error={null}
        powerProfile="max"
        onPowerProfileChange={vi.fn()}
        onRetry={vi.fn()}
      />,
    );

    expect(html).toContain("试走提示");
    expect(html).toContain("16/16 线程");
    expect(html).toContain('aria-pressed="true">拉满');
    expect(html).toContain("车１进１");
    expect(html).toContain("A9A8");
  });
});
