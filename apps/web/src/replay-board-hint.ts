import type { ReplayAnalysisView } from "./components/ReplayAnalysisWorkbench";
import type { ReplayMoveClassification } from "./types";

const ICCS_MOVE = /^[a-i][0-9][a-i][0-9]$/u;

const FORMAL_CLASSIFICATIONS = new Set<ReplayMoveClassification>([
  "best",
  "excellent",
  "good",
  "inaccuracy",
  "mistake",
  "blunder",
]);

const NEGATIVE_CLASSIFICATIONS = new Set<ReplayMoveClassification>([
  "inaccuracy",
  "mistake",
  "blunder",
]);

const USABLE_ANALYSIS_STATES = new Set<ReplayAnalysisView["state"]>([
  "running",
  "complete",
  "degraded",
]);

type ParsedIccsMove = {
  move: string;
  from: string;
  to: string;
};

export type BoardReviewHint = {
  frameIndex: number;
  playedMove: string | null;
  playedFrom: string | null;
  playedTo: string | null;
  bestMove: string;
  bestFrom: string;
  bestTo: string;
  classification: ReplayMoveClassification | null;
  lossCp: number | null;
  expectedLoss: number | null;
  markPlayedAsError: boolean;
};

function parseIccsMove(value: unknown): ParsedIccsMove | null {
  if (typeof value !== "string" || !ICCS_MOVE.test(value)) return null;
  const from = value.slice(0, 2);
  const to = value.slice(2, 4);
  if (from === to) return null;
  return { move: value, from, to };
}

function isFormalClassification(
  value: string,
): value is ReplayMoveClassification {
  return FORMAL_CLASSIFICATIONS.has(value as ReplayMoveClassification);
}

function isExpectedLoss(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isFinite(value) &&
    value >= 0 &&
    value <= 1
  );
}

function isOptionalLossCp(value: unknown): value is number | null | undefined {
  return (
    value === undefined ||
    value === null ||
    (typeof value === "number" && Number.isFinite(value) && value >= 0)
  );
}

/**
 * Derives board annotations exclusively from a verified same-root replay
 * analysis. `frameIndex` is the displayed position after that numbered move;
 * frame zero is the initial position and therefore has no played move.
 */
export function deriveReplayBoardHint(
  view: ReplayAnalysisView | null | undefined,
  frameIndex: number,
  actualIccs?: string | null,
): BoardReviewHint | null {
  if (
    !view ||
    !USABLE_ANALYSIS_STATES.has(view.state) ||
    !Number.isInteger(frameIndex) ||
    frameIndex < 0 ||
    frameIndex >= view.totalFrames
  ) {
    return null;
  }

  if (frameIndex === 0) {
    if (actualIccs !== undefined && actualIccs !== null) return null;
    const opening = view.positions.find((position) => position.frameIndex === 0);
    const best = parseIccsMove(
      opening?.candidates.find((candidate) => candidate.rank === 1)?.move,
    );
    if (!best) return null;
    return {
      frameIndex,
      playedMove: null,
      playedFrom: null,
      playedTo: null,
      bestMove: best.move,
      bestFrom: best.from,
      bestTo: best.to,
      classification: null,
      lossCp: null,
      expectedLoss: null,
      markPlayedAsError: false,
    };
  }

  const actual = parseIccsMove(actualIccs);
  if (!actual) return null;

  const matchingMoves = view.moves.filter((move) => move.frameIndex === frameIndex);
  if (matchingMoves.length !== 1) return null;
  const analyzed = matchingMoves[0]!;
  const played = parseIccsMove(analyzed.playedMove);
  const best = parseIccsMove(analyzed.bestMove);
  if (
    !played ||
    !best ||
    played.move !== actual.move ||
    !isFormalClassification(analyzed.classification) ||
    !isExpectedLoss(analyzed.expectedLoss) ||
    !isOptionalLossCp(analyzed.lossCp)
  ) {
    return null;
  }

  return {
    frameIndex,
    playedMove: played.move,
    playedFrom: played.from,
    playedTo: played.to,
    bestMove: best.move,
    bestFrom: best.from,
    bestTo: best.to,
    classification: analyzed.classification,
    lossCp: analyzed.lossCp ?? null,
    expectedLoss: analyzed.expectedLoss,
    markPlayedAsError:
      played.move !== best.move &&
      NEGATIVE_CLASSIFICATIONS.has(analyzed.classification),
  };
}
