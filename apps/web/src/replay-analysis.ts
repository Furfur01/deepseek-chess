export type AnalysisClassification =
  | "best"
  | "excellent"
  | "good"
  | "inaccuracy"
  | "mistake"
  | "blunder"
  | "book"
  | "forced"
  | "unknown";

export type AnalysisScorePoint = {
  frameIndex: number;
  scoreCp: number | null;
  mate?: number | null;
  redExpected?: number | null;
};

export type AnalysisChartPoint = AnalysisScorePoint & {
  x: number;
  y: number;
};

const CLASSIFICATION_LABELS: Record<AnalysisClassification, string> = {
  best: "最佳",
  excellent: "精准",
  good: "好棋",
  inaccuracy: "欠准",
  mistake: "失误",
  blunder: "严重失误",
  book: "开局库",
  forced: "唯一着",
  unknown: "待评",
};

export function analysisClassificationLabel(value: AnalysisClassification) {
  return CLASSIFICATION_LABELS[value];
}

export function analysisClassificationSymbol(value: AnalysisClassification) {
  if (value === "best" || value === "excellent" || value === "good") return "!";
  if (value === "inaccuracy") return "?!";
  if (value === "mistake") return "?";
  if (value === "blunder") return "??";
  return "";
}

export function formatAnalysisScore(
  scoreCp: number | null,
  mate?: number | null,
): string {
  if (mate !== undefined && mate !== null && Number.isFinite(mate) && mate !== 0) {
    return `${mate > 0 ? "红方" : "黑方"}杀${Math.abs(Math.trunc(mate))}`;
  }
  if (scoreCp === null || !Number.isFinite(scoreCp)) return "—";
  if (Math.abs(scoreCp) < 5) return "均势";
  const value = Math.abs(scoreCp / 100).toFixed(2);
  return `${scoreCp > 0 ? "红方" : "黑方"} +${value}`;
}

export function redAdvantagePercent(
  scoreCp: number | null,
  mate?: number | null,
  redExpected?: number | null,
): number {
  if (mate !== undefined && mate !== null && mate !== 0) return mate > 0 ? 92 : 8;
  if (redExpected !== undefined && redExpected !== null && Number.isFinite(redExpected)) {
    return Math.max(8, Math.min(92, redExpected * 100));
  }
  if (scoreCp === null || !Number.isFinite(scoreCp)) return 50;
  return Math.max(8, Math.min(92, 50 + scoreCp / 20));
}

export function buildAnalysisChartPoints(
  points: AnalysisScorePoint[],
  width = 320,
  height = 54,
  maxFrameOverride?: number,
): AnalysisChartPoint[] {
  const knownPoints = points.filter(
    (point) =>
      (point.mate !== undefined && point.mate !== null && point.mate !== 0) ||
      (point.redExpected !== undefined &&
        point.redExpected !== null &&
        Number.isFinite(point.redExpected)) ||
      (point.scoreCp !== null && Number.isFinite(point.scoreCp)),
  );
  if (knownPoints.length === 0) return [];
  const maxFrame = Math.max(
    1,
    maxFrameOverride ?? 0,
    ...points.map((point) => point.frameIndex),
  );
  const usableHeight = Math.max(1, height - 8);
  return knownPoints.map((point) => {
    const rawScore = point.mate ? Math.sign(point.mate) * 800 : (point.scoreCp ?? 0);
    const boundedScore = Math.max(-800, Math.min(800, rawScore));
    const expectedY = point.mate
      ? 4 + (point.mate > 0 ? 0 : usableHeight)
      : point.redExpected === undefined || point.redExpected === null
      ? null
      : 4 + (1 - Math.max(0, Math.min(1, point.redExpected))) * usableHeight;
    return {
      ...point,
      x: (point.frameIndex / maxFrame) * width,
      y: expectedY ?? 4 + ((800 - boundedScore) / 1600) * usableHeight,
    };
  });
}

export function scoreAtFrame(
  points: AnalysisScorePoint[],
  frameIndex: number,
): number | null {
  let current: number | null = null;
  for (const point of points) {
    if (point.frameIndex > frameIndex) break;
    current = point.scoreCp;
  }
  return current;
}
