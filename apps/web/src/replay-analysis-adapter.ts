import type {
  ReplayAnalysisReport,
  ReplayAnalysisScore,
  ReplayAnalysisWdl,
} from "./types";
import type {
  AnalysisCandidateView,
  AnalysisMoveView,
  ReplayAnalysisView,
} from "./components/ReplayAnalysisWorkbench";

function scoreParts(score: ReplayAnalysisScore | null | undefined) {
  return {
    scoreCp: score && "cp" in score ? score.cp : null,
    mate: score && "mate" in score ? score.mate : null,
  };
}

export function redExpectedPoints(wdl: ReplayAnalysisWdl | null | undefined) {
  if (!wdl) return null;
  const total = wdl.win + wdl.draw + wdl.loss;
  if (!Number.isFinite(total) || total <= 0) return null;
  return (wdl.win + wdl.draw * 0.5) / total;
}

export function replayAnalysisReportMatches(
  report: ReplayAnalysisReport,
  expected: { gameId: string; boardVersion: number; analysisId?: string },
) {
  return (
    report.gameId === expected.gameId &&
    report.boardVersion === expected.boardVersion &&
    (expected.analysisId === undefined || report.analysisId === expected.analysisId)
  );
}

export type ReplayAnalysisResponseDecision = "accept" | "retry" | "reject" | "ignore";

export function replayAnalysisResponseDecision({
  report,
  requestGeneration,
  currentGeneration,
  expected,
  latestRevision,
}: {
  report: ReplayAnalysisReport;
  requestGeneration: number;
  currentGeneration: number;
  expected: { gameId: string; boardVersion: number; analysisId?: string };
  latestRevision: number;
}): ReplayAnalysisResponseDecision {
  if (requestGeneration !== currentGeneration) return "ignore";
  if (!replayAnalysisReportMatches(report, expected)) return "reject";
  if (report.revision < latestRevision) return "retry";
  return "accept";
}

export function replayAnalysisError(report: ReplayAnalysisReport): string | null {
  if (report.state === "complete" || report.state === "queued" || report.state === "running") {
    return null;
  }
  if (report.reason === "PIKAFISH_DISABLED") return "皮卡鱼已关闭";
  if (report.reason === "PIKAFISH_UNAVAILABLE") return "皮卡鱼当前不可用";
  if (report.reason === "MAINLINE_CHANGED") return "棋谱已经变化，旧分析已停止";
  if (report.reason === "SHUTDOWN") return "本地分析服务已经停止";
  return "这次专业分析没有完成";
}

function candidateView(line: ReplayAnalysisReport["positions"][number]["lines"][number]): AnalysisCandidateView {
  return {
    rank: line.rank,
    move: line.move,
    notation: line.moveNotation,
    ...scoreParts(line.score),
    line: line.pv.map((move) => ({ move: move.iccs, notation: move.notation })),
  };
}

export function replayAnalysisToView(report: ReplayAnalysisReport): ReplayAnalysisView {
  const positions = [...report.positions].sort((a, b) => a.frameIndex - b.frameIndex);
  const positionByFrame = new Map(positions.map((position) => [position.frameIndex, position]));
  const visibleMoves = report.state === "queued" || report.state === "running"
    ? report.moves.filter((move) => positionByFrame.has(Math.max(0, move.frameIndex - 1)))
    : report.moves;
  const moves: AnalysisMoveView[] = visibleMoves.map((move) => {
    const before = positionByFrame.get(Math.max(0, move.frameIndex - 1));
    const after = positionByFrame.get(move.frameIndex);
    return {
      frameIndex: move.frameIndex,
      side: move.side,
      playedMove: move.iccs,
      playedNotation: move.notation,
      bestMove: move.bestMove,
      bestNotation: move.bestMoveNotation,
      classification: move.classification,
      lossCp: move.lossCp,
      expectedLoss: move.lossExpectedPoints,
      ...scoreParts(after?.score),
      redExpected: redExpectedPoints(after?.wdl),
      depth: before?.depth,
      nodes: before?.nodes,
      candidates: (before?.lines ?? []).map(candidateView),
    };
  });

  const runningStats = {
    red: { best: 0, excellent: 0, good: 0, inaccuracy: 0, mistake: 0, blunder: 0 },
    black: { best: 0, excellent: 0, good: 0, inaccuracy: 0, mistake: 0, blunder: 0 },
  };
  for (const move of visibleMoves) {
    runningStats[move.side][move.classification] += 1;
  }
  const stats = report.state === "queued" || report.state === "running"
    ? runningStats
    : report.summary;

  return {
    state: report.state,
    progress:
      report.totalFrames > 0
        ? Math.max(0, Math.min(1, report.analyzedFrames / report.totalFrames))
        : 0,
    totalFrames: report.totalFrames,
    points: positions.map((position) => ({
      frameIndex: position.frameIndex,
      ...scoreParts(position.score),
      redExpected: redExpectedPoints(position.wdl),
    })),
    positions: positions.map((position) => ({
      frameIndex: position.frameIndex,
      turn: position.turn,
      ...scoreParts(position.score),
      redExpected: redExpectedPoints(position.wdl),
      depth: position.depth,
      nodes: position.nodes,
      candidates: position.lines.map(candidateView),
    })),
    moves,
    red: stats.red,
    black: stats.black,
    powerProfile: report.powerProfile,
    threadsUsed: report.threadsUsed,
    threadsAvailable: report.threadsAvailable,
  };
}
