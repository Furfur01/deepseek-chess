import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, test, vi } from "vitest";

import {
  ReplayAnalysisWorkbench,
  type ReplayAnalysisView,
} from "../src/components/ReplayAnalysisWorkbench";
import { replayAnalysisCancellationMatches } from "../src/components/ReplayAnalysisPanel";
import {
  buildAnalysisChartPoints,
  analysisClassificationSymbol,
  formatAnalysisScore,
  redAdvantagePercent,
  scoreAtFrame,
} from "../src/replay-analysis";
import {
  redExpectedPoints,
  replayAnalysisError,
  replayAnalysisReportMatches,
  replayAnalysisResponseDecision,
  replayAnalysisToView,
} from "../src/replay-analysis-adapter";
import type { ReplayAnalysisReport } from "../src/types";

const view: ReplayAnalysisView = {
  state: "complete",
  progress: 1,
  totalFrames: 3,
  points: [
    { frameIndex: 0, scoreCp: 0 },
    { frameIndex: 1, scoreCp: 85 },
    { frameIndex: 2, scoreCp: -120 },
  ],
  positions: [
    {
      frameIndex: 0,
      turn: "red",
      scoreCp: 0,
      candidates: [
        {
          rank: 1,
          move: "h2e2",
          notation: "马二进三",
          scoreCp: 12,
          line: [{ move: "h2e2", notation: "马二进三" }],
        },
      ],
    },
    { frameIndex: 1, turn: "black", scoreCp: 85, candidates: [] },
    { frameIndex: 2, turn: "red", scoreCp: -120, candidates: [] },
  ],
  moves: [
    {
      frameIndex: 2,
      side: "black",
      playedMove: "b2b6",
      playedNotation: "炮二进四",
      bestMove: "h2e2",
      bestNotation: "马二进三",
      scoreCp: -120,
      expectedLoss: 0.12,
      classification: "mistake",
      candidates: [
        {
          rank: 1,
          move: "h2e2",
          notation: "马二进三",
          scoreCp: 12,
          line: [
            { move: "h2e2", notation: "马二进三" },
            { move: "h9g7", notation: "马８进７" },
          ],
        },
      ],
    },
  ],
  red: { best: 1, excellent: 2, good: 3, inaccuracy: 1, mistake: 1, blunder: 0 },
  black: { best: 2, excellent: 1, good: 2, inaccuracy: 0, mistake: 0, blunder: 1 },
};

describe("professional replay analysis helpers", () => {
  test("only cancels the analysis bound to the exact replay session identity", () => {
    const identity = {
      gameId: "game-a",
      boardVersion: 9,
      analysisId: "analysis-old",
    };

    expect(replayAnalysisCancellationMatches(identity, {
      gameId: "game-a",
      boardVersion: 9,
    })).toBe(true);
    expect(replayAnalysisCancellationMatches(identity, {
      gameId: "game-b",
      boardVersion: 9,
    })).toBe(false);
    expect(replayAnalysisCancellationMatches(identity, {
      gameId: "game-a",
      boardVersion: 10,
    })).toBe(false);
    expect(replayAnalysisCancellationMatches({ ...identity, analysisId: "" }, {
      gameId: "game-a",
      boardVersion: 9,
    })).toBe(false);
    expect(replayAnalysisCancellationMatches(null, {
      gameId: "game-a",
      boardVersion: 9,
    })).toBe(false);
  });
  test("formats red/black scores without leaking engine internals", () => {
    expect(formatAnalysisScore(125)).toBe("红方 +1.25");
    expect(formatAnalysisScore(-80)).toBe("黑方 +0.80");
    expect(formatAnalysisScore(null, 3)).toBe("红方杀3");
    expect(formatAnalysisScore(null, -2)).toBe("黑方杀2");
    expect(formatAnalysisScore(2)).toBe("均势");
    expect(analysisClassificationSymbol("inaccuracy")).toBe("?!");
    expect(analysisClassificationSymbol("blunder")).toBe("??");
    expect(redAdvantagePercent(10_000)).toBe(92);
    expect(redAdvantagePercent(-10_000)).toBe(8);
  });

  test("builds bounded clickable chart geometry and resolves the active score", () => {
    const points = buildAnalysisChartPoints(view.points, 320, 54);
    expect(points[0]).toMatchObject({ x: 0, y: 27 });
    expect(points.at(-1)?.x).toBe(320);
    expect(points.every((point) => point.y >= 4 && point.y <= 50)).toBe(true);
    expect(scoreAtFrame(view.points, 1)).toBe(85);
  });

  test("does not turn unknown frames into an even score and gives mate priority over WDL", () => {
    expect(buildAnalysisChartPoints([{ frameIndex: 0, scoreCp: null }])).toEqual([]);
    expect(redAdvantagePercent(0, -3, 0.92)).toBe(8);
    expect(redAdvantagePercent(0, 4, 0.08)).toBe(92);

    const [blackMate, redMate] = buildAnalysisChartPoints([
      { frameIndex: 1, scoreCp: null, mate: -3, redExpected: 0.92 },
      { frameIndex: 2, scoreCp: null, mate: 4, redExpected: 0.08 },
    ]);
    expect(blackMate?.y).toBe(50);
    expect(redMate?.y).toBe(4);
  });

  test("keeps the running chart x-axis stable against the report frame count", () => {
    const partial = buildAnalysisChartPoints(
      [{ frameIndex: 0, scoreCp: 0 }, { frameIndex: 2, scoreCp: 40 }],
      320,
      54,
      10,
    );
    expect(partial.at(-1)?.x).toBe(64);
  });

  test("normalizes WDL reports and binds candidates to the position before a move", () => {
    const report: ReplayAnalysisReport = {
      gameId: "game-a",
      analysisId: "analysis-a",
      revision: 3,
      boardVersion: 9,
      powerProfile: "max",
      threadsUsed: 16,
      threadsAvailable: 16,
      state: "running",
      analyzedFrames: 2,
      totalFrames: 4,
      positions: [
        {
          frameIndex: 0,
          turn: "red",
          depth: 18,
          nodes: 1_250_000,
          score: { cp: 30 },
          wdl: { win: 500, draw: 300, loss: 200 },
          lines: [
            {
              rank: 1,
              move: "h2e2",
              moveNotation: "马二进三",
              score: { cp: 30 },
              wdl: { win: 500, draw: 300, loss: 200 },
              pv: [{ iccs: "h2e2", notation: "马二进三" }],
            },
          ],
        },
        {
          frameIndex: 1,
          turn: "black",
          depth: 17,
          score: { cp: -80 },
          wdl: { win: 200, draw: 200, loss: 600 },
          lines: [],
        },
      ],
      moves: [
        {
          frameIndex: 1,
          iccs: "b2b6",
          notation: "炮二进四",
          side: "red",
          lossExpectedPoints: 0.12,
          classification: "inaccuracy",
          bestMove: "h2e2",
          bestMoveNotation: "马二进三",
        },
        {
          frameIndex: 3,
          iccs: "a0a1",
          notation: "车九进一",
          side: "red",
          lossCp: 180,
          classification: "mistake",
        },
      ],
      summary: {
        red: { best: 0, excellent: 0, good: 0, inaccuracy: 1, mistake: 0, blunder: 0 },
        black: { best: 0, excellent: 0, good: 0, inaccuracy: 0, mistake: 0, blunder: 0 },
      },
    };

    const normalized = replayAnalysisToView(report);
    expect(redExpectedPoints(report.positions[0]?.wdl)).toBe(0.65);
    expect(normalized.progress).toBe(0.5);
    expect(normalized.moves[0]).toMatchObject({
      scoreCp: -80,
      expectedLoss: 0.12,
      depth: 18,
      nodes: 1_250_000,
      bestNotation: "马二进三",
    });
    expect(normalized.moves[0]?.candidates[0]?.move).toBe("h2e2");
    expect(normalized.moves).toHaveLength(1);
    expect(replayAnalysisReportMatches(report, {
      gameId: "game-a",
      boardVersion: 9,
      analysisId: "analysis-a",
    })).toBe(true);
    expect(replayAnalysisReportMatches(report, {
      gameId: "game-a",
      boardVersion: 10,
    })).toBe(false);
    expect(normalized.totalFrames).toBe(4);
    expect(normalized).toMatchObject({
      powerProfile: "max",
      threadsUsed: 16,
      threadsAvailable: 16,
    });
    expect(normalized.positions[0]?.candidates[0]?.move).toBe("h2e2");

    const degraded = replayAnalysisToView({
      ...report,
      state: "degraded",
      reason: "PIKAFISH_UNAVAILABLE",
    });
    expect(degraded.points).toHaveLength(2);
    expect(degraded.moves).toHaveLength(2);
  });

  test("rejects late or mismatched analysis responses and retries older revisions", () => {
    const report = {
      gameId: "game-a",
      analysisId: "analysis-a",
      revision: 3,
      boardVersion: 9,
    } as ReplayAnalysisReport;
    const base = {
      report,
      requestGeneration: 4,
      currentGeneration: 4,
      expected: { gameId: "game-a", boardVersion: 9, analysisId: "analysis-a" },
      latestRevision: 3,
    };

    expect(replayAnalysisResponseDecision(base)).toBe("accept");
    expect(replayAnalysisResponseDecision({ ...base, currentGeneration: 5 })).toBe("ignore");
    expect(replayAnalysisResponseDecision({
      ...base,
      expected: { ...base.expected, gameId: "game-b" },
    })).toBe("reject");
    expect(replayAnalysisResponseDecision({
      ...base,
      expected: { ...base.expected, boardVersion: 10 },
    })).toBe("reject");
    expect(replayAnalysisResponseDecision({
      ...base,
      expected: { ...base.expected, analysisId: "analysis-b" },
    })).toBe("reject");
    expect(replayAnalysisResponseDecision({ ...base, latestRevision: 4 })).toBe("retry");
  });

  test("turns engine failure reasons into non-technical fallback copy", () => {
    const failed = {
      gameId: "game-a",
      analysisId: "analysis-a",
      revision: 1,
      boardVersion: 9,
      powerProfile: "max",
      threadsUsed: 16,
      threadsAvailable: 16,
      state: "degraded",
      analyzedFrames: 0,
      totalFrames: 1,
      positions: [],
      moves: [],
      summary: {
        red: { best: 0, excellent: 0, good: 0, inaccuracy: 0, mistake: 0, blunder: 0 },
        black: { best: 0, excellent: 0, good: 0, inaccuracy: 0, mistake: 0, blunder: 0 },
      },
      reason: "PIKAFISH_UNAVAILABLE",
    } satisfies ReplayAnalysisReport;
    expect(replayAnalysisError(failed)).toBe("皮卡鱼当前不可用");
  });
});

describe("ReplayAnalysisWorkbench", () => {
  test("keeps the compact 720p surface focused on score, chart and controls", () => {
    const html = renderToStaticMarkup(
      <ReplayAnalysisWorkbench
        view={view}
        index={2}
        expanded={false}
        loading={false}
        onToggleExpanded={vi.fn()}
        onSeek={vi.fn()}
        onAnalyze={vi.fn()}
        userColor="red"
        onAskDs={vi.fn()}
      />,
    );

    expect(html).toContain("局势分析");
    expect(html).toContain("黑方 +1.20");
    expect(html).toContain("整局优势变化，可点击或用方向键跳转");
    expect(html).toContain("重分析");
    expect(html).toContain("DS · 黑");
    expect(html).toContain("问 DS");
    expect(html).toContain("预期得分下降 12 个百分点");
    expect(html).toContain('role="slider"');
    expect(html.match(/tabindex="0"/g)).toHaveLength(1);
    expect(html).not.toContain("候选变化");
  });

  test("renders unknown and running states without a fake even curve", () => {
    const unknownHtml = renderToStaticMarkup(
      <ReplayAnalysisWorkbench
        view={null}
        index={3}
        expanded={false}
        loading={false}
        onToggleExpanded={vi.fn()}
        onSeek={vi.fn()}
        onAnalyze={vi.fn()}
        userColor="red"
        onAskDs={vi.fn()}
      />,
    );
    expect(unknownHtml).toContain("等待首个分析点");
    expect(unknownHtml).toContain("等待分析");
    expect(unknownHtml).not.toContain("analysis-score-line");
    expect(unknownHtml).not.toContain("advantage-red");

    const runningHtml = renderToStaticMarkup(
      <ReplayAnalysisWorkbench
        view={{ ...view, state: "running", progress: 0.42 }}
        index={2}
        expanded={false}
        loading={false}
        onToggleExpanded={vi.fn()}
        onSeek={vi.fn()}
        onAnalyze={vi.fn()}
        userColor="red"
        onAskDs={vi.fn()}
      />,
    );
    expect(runningHtml).toContain('role="progressbar"');
    expect(runningHtml).toContain('aria-valuenow="42"');

    const stoppedHtml = renderToStaticMarkup(
      <ReplayAnalysisWorkbench
        view={{ ...view, state: "running", progress: 0.42 }}
        index={2}
        expanded={false}
        loading={false}
        error="专业分析暂时没有接通"
        onToggleExpanded={vi.fn()}
        onSeek={vi.fn()}
        onAnalyze={vi.fn()}
        userColor="red"
        onAskDs={vi.fn()}
      />,
    );
    expect(stoppedHtml).toContain("分析已停止，可重新尝试");
    expect(stoppedHtml).toContain(">开始分析</button>");
    expect(stoppedHtml).not.toContain('role="progressbar"');
  });

  test("keeps a future unanalyzed selection consistent for assistive technology", () => {
    const partialView: ReplayAnalysisView = {
      ...view,
      state: "running",
      progress: 1 / 3,
      points: [view.points[0]!],
      positions: [view.positions[0]!],
      moves: [],
    };
    const html = renderToStaticMarkup(
      <ReplayAnalysisWorkbench
        view={partialView}
        index={2}
        expanded={false}
        loading={false}
        onToggleExpanded={vi.fn()}
        onSeek={vi.fn()}
        onAnalyze={vi.fn()}
        userColor="red"
        onAskDs={vi.fn()}
      />,
    );

    expect(html).toContain('aria-valuemax="2"');
    expect(html).toContain('aria-valuenow="2"');
    expect(html).toContain('aria-valuetext="第 2 手，等待该手分析"');
  });

  test("expanded mode includes both-side statistics and move comparison", () => {
    const html = renderToStaticMarkup(
      <ReplayAnalysisWorkbench
        view={view}
        index={2}
        expanded
        loading={false}
        onToggleExpanded={vi.fn()}
        onSeek={vi.fn()}
        onAnalyze={vi.fn()}
        userColor="red"
        onAskDs={vi.fn()}
      />,
    );

    expect(html).toContain("着法分类");
    expect(html).toContain("当前着法");
    expect(html).toContain("炮二进四");
    expect(html).toContain("失误 ?");
    expect(html).toContain("最佳");
    expect(html).toContain("马二进三");
    expect(html).toContain("候选变化");
    expect(html).toContain('class="analysis-details" role="region" tabindex="0" aria-label="引擎详情"');
  });

  test("labels the expanded initial frame as an opening position without a played move", () => {
    const html = renderToStaticMarkup(
      <ReplayAnalysisWorkbench
        view={view}
        index={0}
        expanded
        loading={false}
        onToggleExpanded={vi.fn()}
        onSeek={vi.fn()}
        onAnalyze={vi.fn()}
        userColor="red"
        onAskDs={vi.fn()}
      />,
    );

    expect(html).toContain("开局位置");
    expect(html).toContain("尚无已走着，右侧可查看开局候选。");
    expect(html).not.toContain("当前着法");
  });
});
