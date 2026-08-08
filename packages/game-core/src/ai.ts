import { XiangqiGame } from "./position.ts";
import {
  sameSquare,
  type ChallengeState,
  type Color,
  type LegalMove,
  type PieceType,
} from "./types.ts";

export type PlayingPlan = "center-attack" | "king-safety" | "trade-pieces";

export interface HumanStyle {
  /** Positive capture bias. DS 娘 is intentionally a little greedy by default. */
  greed: number;
  /** Preference for checks, forward moves and central files. */
  aggression: number;
  /** Fraction of long-range rook/cannon danger discounted by the shallow evaluator. */
  remoteThreatBlindness: number;
}

export interface AiOptions {
  random?: () => number;
  style?: Partial<HumanStyle>;
  initialPlan?: PlayingPlan;
}

export interface ChallengeContext {
  state: ChallengeState;
  /** 0 starts recovery close to encouraging; 1 is nearly back to normal. */
  recoveryProgress?: number;
  /** Locally imported, legality-checked human opening frequencies. */
  openingCandidates?: readonly BookMove[];
  /** MultiPV root choices supplied by a bounded external analysis engine. */
  engineGuidance?: readonly EngineGuidanceLine[];
}

export interface EngineGuidanceLine {
  move: string;
  rank: number;
  scoreCp?: number;
  mate?: number;
  pv?: readonly string[];
}

export interface CandidateEvaluation {
  move: LegalMove;
  score: number;
  risk: number;
  immediateRecaptureRisk?: number;
  reasons: string[];
}

export interface AiSelection {
  move: LegalMove;
  plan: PlayingPlan;
  challengeState: ChallengeState;
  source: "opening-book" | "bounded-search" | "engine-guided";
  score: number;
  risk: number;
  considered: number;
  reason: string;
}

interface BookMove {
  move: string;
  weight: number;
}

const PIECE_VALUE: Record<PieceType, number> = {
  general: 10_000,
  rook: 900,
  cannon: 450,
  horse: 420,
  elephant: 210,
  advisor: 210,
  pawn: 100,
};

/**
 * A deliberately small, hand-authored opening prefix book. It is data, not an
 * engine: only moves that the authoritative rules layer confirms are considered.
 */
const OPENING_BOOK: Readonly<Record<string, readonly BookMove[]>> = {
  "": [
    { move: "h2e2", weight: 46 },
    { move: "b0c2", weight: 27 },
    { move: "h0g2", weight: 27 },
  ],
  h2e2: [
    { move: "h7e7", weight: 55 },
    { move: "b9c7", weight: 25 },
    { move: "h9g7", weight: 20 },
  ],
  "h2e2 h7e7": [
    { move: "b0c2", weight: 58 },
    { move: "h0g2", weight: 24 },
    { move: "i0h0", weight: 18 },
  ],
  "h2e2 h7e7 b0c2": [
    { move: "b9c7", weight: 62 },
    { move: "h9g7", weight: 23 },
    { move: "i9h9", weight: 15 },
  ],
  b0c2: [
    { move: "b9c7", weight: 42 },
    { move: "h7e7", weight: 36 },
    { move: "h9g7", weight: 22 },
  ],
  h0g2: [
    { move: "h9g7", weight: 43 },
    { move: "h7e7", weight: 35 },
    { move: "b9c7", weight: 22 },
  ],
};

/**
 * Sensible development moves used when the player leaves the small exact-prefix
 * book. This keeps an unfamiliar first move from turning the opening into a
 * shallow capture contest while still preserving weighted variety.
 */
const GENERIC_OPENING_BOOK: Readonly<Record<Color, readonly BookMove[]>> = {
  red: [
    { move: "h2e2", weight: 34 },
    { move: "b2e2", weight: 22 },
    { move: "b0c2", weight: 22 },
    { move: "h0g2", weight: 22 },
  ],
  black: [
    { move: "h7e7", weight: 34 },
    { move: "b7e7", weight: 22 },
    { move: "b9c7", weight: 22 },
    { move: "h9g7", weight: 22 },
  ],
};

let openingPositions: ReadonlyMap<string, readonly BookMove[]> | null = null;

function fenPositionKey(fen: string): string {
  return fen.split(/\s+/).slice(0, 2).join(" ");
}

function bookByPosition(): ReadonlyMap<string, readonly BookMove[]> {
  if (openingPositions) {
    return openingPositions;
  }
  const positions = new Map<string, readonly BookMove[]>();
  for (const [prefix, replies] of Object.entries(OPENING_BOOK)) {
    const replay = new XiangqiGame();
    let valid = true;
    for (const iccs of prefix ? prefix.split(" ") : []) {
      if (!replay.move(iccs)) {
        valid = false;
        break;
      }
    }
    if (valid) {
      positions.set(fenPositionKey(replay.fen()), replies);
    }
  }
  openingPositions = positions;
  return positions;
}

function clamp(value: number, minimum: number, maximum: number): number {
  return Math.max(minimum, Math.min(maximum, value));
}

function guidanceScore(line: EngineGuidanceLine): number {
  if (typeof line.mate === "number" && Number.isFinite(line.mate)) {
    const distancePenalty = Math.min(99, Math.abs(line.mate)) * 500;
    return line.mate > 0
      ? 100_000 - distancePenalty
      : -100_000 + distancePenalty;
  }
  if (typeof line.scoreCp === "number" && Number.isFinite(line.scoreCp)) {
    return clamp(line.scoreCp, -10_000, 10_000);
  }
  return -Math.max(1, line.rank) * 45;
}

function weightedPick<T>(
  entries: readonly T[],
  weight: (entry: T) => number,
  random: () => number,
): T {
  const total = entries.reduce((sum, entry) => sum + Math.max(0, weight(entry)), 0);
  if (total <= 0) {
    return entries[Math.floor(random() * entries.length)] ?? entries[0];
  }
  let cursor = random() * total;
  for (const entry of entries) {
    cursor -= Math.max(0, weight(entry));
    if (cursor <= 0) {
      return entry;
    }
  }
  return entries[entries.length - 1];
}

function distance(a: LegalMove["from"], b: LegalMove["from"]): number {
  return Math.abs(a.row - b.row) + Math.abs(a.col - b.col);
}

function forwardProgress(move: LegalMove, color: Color): number {
  return color === "red"
    ? move.from.row - move.to.row
    : move.to.row - move.from.row;
}

function openingKey(game: XiangqiGame): string {
  return game
    .history()
    .map((move) => move.iccs)
    .join(" ");
}

function choosePlan(random: () => number): PlayingPlan {
  const value = random();
  if (value < 0.58) {
    return "center-attack";
  }
  if (value < 0.78) {
    return "trade-pieces";
  }
  return "king-safety";
}

/**
 * Human-like move selector with limited attention and stable personality biases.
 *
 * This class never bypasses `XiangqiGame.legalMoves()`. Its shallow scoring is
 * intentionally fallible, while catastrophic random moves are excluded.
 */
export class BoundedRationalPlayer {
  readonly style: HumanStyle;
  #random: () => number;
  #plan: PlayingPlan;
  #turnsOnPlan = 0;

  constructor(options: AiOptions = {}) {
    this.#random = options.random ?? Math.random;
    this.style = {
      greed: clamp(options.style?.greed ?? 1.18, 0, 2),
      aggression: clamp(options.style?.aggression ?? 1.12, 0, 2),
      remoteThreatBlindness: clamp(
        options.style?.remoteThreatBlindness ?? 0.42,
        0,
        0.9,
      ),
    };
    this.#plan = options.initialPlan ?? choosePlan(this.#random);
  }

  get plan(): PlayingPlan {
    return this.#plan;
  }

  selectMove(
    game: XiangqiGame,
    challenge: ChallengeContext = { state: "normal" },
  ): AiSelection | null {
    if (game.status().state !== "active") {
      return null;
    }
    const legal = game.legalMoves();
    if (legal.length === 0) {
      return null;
    }

    const verifiedGuidance = (challenge.engineGuidance ?? [])
      .filter(
        (line, index, lines) =>
          Number.isInteger(line.rank) &&
          line.rank > 0 &&
          lines.findIndex((candidate) => candidate.move === line.move) === index,
      )
      .map((line) => ({
        line,
        move: legal.find((candidate) => candidate.iccs === line.move),
        guideScore: guidanceScore(line),
      }))
      .filter(
        (
          item,
        ): item is {
          line: EngineGuidanceLine;
          move: LegalMove;
          guideScore: number;
        } => Boolean(item.move),
      );
    const bestGuideScore = Math.max(
      Number.NEGATIVE_INFINITY,
      ...verifiedGuidance.map((item) => item.guideScore),
    );
    const guideSafetyBand =
      challenge.state === "encouraging"
        ? 300
        : challenge.state === "recovery"
          ? 220
          : 160;
    const safeGuidance = verifiedGuidance.filter(
      (item) => bestGuideScore - item.guideScore <= guideSafetyBand,
    );
    // A single PV would effectively turn the engine's bestmove into a command.
    // MultiPV only becomes authoritative enough to shape DS's choice when at
    // least two independently legal, reasonably close root moves survive.
    const activeGuidance = safeGuidance.length >= 2 ? safeGuidance : null;

    const bookSelection = activeGuidance
      ? null
      : this.#selectBookMove(game, legal, challenge);
    if (bookSelection) {
      this.#advancePlan();
      return bookSelection;
    }

    const attention = this.#attentionBudget(challenge);
    const consideredMoves = activeGuidance
      ? activeGuidance.map((item) => item.move)
      : this.#limitedAttention(game, legal, attention);
    const guideByMove = new Map(
      activeGuidance?.map((item) => [item.move.iccs, item] as const) ?? [],
    );
    const evaluations = consideredMoves.map((move) =>
      this.#evaluate(game, move, challenge),
    );
    if (activeGuidance) {
      const engineInfluence =
        challenge.state === "encouraging"
          ? 0.2
          : challenge.state === "recovery"
            ? 0.28
            : 0.36;
      for (const evaluation of evaluations) {
        const guidance = guideByMove.get(evaluation.move.iccs);
        if (!guidance) {
          continue;
        }
        const loss = Math.max(0, bestGuideScore - guidance.guideScore);
        evaluation.score -= loss * engineInfluence;
        const guidedPlies = Math.max(1, guidance.line.pv?.length ?? 1);
        evaluation.reasons.push(`参考了 ${guidedPlies} 个半回合的后续变化`);
      }
    }
    evaluations.sort((a, b) => b.score - a.score);

    // A little greed is part of the character, but an immediately recapturable
    // cannon-for-horse (or rook-for-cannon) exchange is not a believable lapse
    // when the recapture is local and obvious. Long-range rook/cannon threats
    // can still slip through according to remoteThreatBlindness.
    const tacticallyPlausible = evaluations.filter((entry) => {
      const movingValue = PIECE_VALUE[entry.move.piece.type];
      const capturedValue = entry.move.captured
        ? PIECE_VALUE[entry.move.captured.type]
        : 0;
      const obviousLosingExchange =
        !entry.move.givesCheck &&
        (entry.immediateRecaptureRisk ?? 0) >= movingValue * 0.9 &&
        capturedValue < movingValue;
      return !obviousLosingExchange;
    });
    const rankedPool =
      tacticallyPlausible.length > 0 ? tacticallyPlausible : evaluations;

    // Even in encouraging mode DS 娘 chooses among plausible moves rather than
    // intentionally selecting the worst legal move.
    const keepFraction = challenge.state === "normal" ? 0.58 : 0.76;
    const eligibleCount = Math.max(1, Math.ceil(rankedPool.length * keepFraction));
    const eligible = rankedPool.slice(0, eligibleCount);
    const temperature =
      challenge.state === "normal"
        ? 0.72
        : challenge.state === "encouraging"
          ? 1.42
          : 1.05 - 0.28 * clamp(challenge.recoveryProgress ?? 0.5, 0, 1);
    const best = eligible[0].score;
    const selected = weightedPick(
      eligible,
      (entry) => Math.exp((entry.score - best) / (90 * temperature)),
      this.#random,
    );

    this.#advancePlan();
    return {
      move: selected.move,
      plan: this.#plan,
      challengeState: challenge.state,
      source: activeGuidance ? "engine-guided" : "bounded-search",
      score: selected.score,
      risk: selected.risk,
      considered: evaluations.length,
      reason: selected.reasons.join("、") || "保持当前计划",
    };
  }

  #selectBookMove(
    game: XiangqiGame,
    legal: LegalMove[],
    challenge: ChallengeContext,
  ): AiSelection | null {
    if (game.phase() !== "opening") {
      return null;
    }
    const learnedEntries = challenge.openingCandidates?.filter(
      (entry) => entry.weight > 0,
    );
    const entries =
      learnedEntries && learnedEntries.length > 0
        ? learnedEntries
        : game.history().length > 0
          ? OPENING_BOOK[openingKey(game)] ?? GENERIC_OPENING_BOOK[game.turn]
          : bookByPosition().get(fenPositionKey(game.fen())) ??
            GENERIC_OPENING_BOOK[game.turn];
    if (!entries) {
      return null;
    }
    const verified = entries
      .map((entry) => ({
        entry,
        legal: legal.find((move) => move.iccs === entry.move),
      }))
      .filter(
        (item): item is { entry: BookMove; legal: LegalMove } => Boolean(item.legal),
      );
    if (verified.length === 0) {
      return null;
    }

    // In encouraging mode she sometimes leaves memorized theory earlier.
    if (challenge.state === "encouraging" && this.#random() < 0.45) {
      return null;
    }
    const selected = weightedPick(verified, (item) => item.entry.weight, this.#random);
    return {
      move: selected.legal,
      plan: this.#plan,
      challengeState: challenge.state,
      source: "opening-book",
      score: selected.entry.weight,
      risk: 0,
      considered: verified.length,
      reason: "记得我们走过的常见开局",
    };
  }

  #attentionBudget(challenge: ChallengeContext): number {
    if (challenge.state === "encouraging") {
      return 5;
    }
    if (challenge.state === "recovery") {
      return 6 + Math.round(2 * clamp(challenge.recoveryProgress ?? 0.5, 0, 1));
    }
    return 9;
  }

  #limitedAttention(
    game: XiangqiGame,
    legal: LegalMove[],
    budget: number,
  ): LegalMove[] {
    if (legal.length <= budget) {
      return legal;
    }
    const lastMove = game.history().at(-1);
    const ranked = legal
      .map((move) => {
        let priority = this.#random() * 4;
        if (move.captured) {
          priority += PIECE_VALUE[move.captured.type] / 80 + 9;
        }
        if (move.givesCheck) {
          priority += 10;
        }
        if (lastMove && distance(move.from, lastMove.to) <= 2) {
          priority += 6;
        }
        if (lastMove && distance(move.to, lastMove.to) <= 2) {
          priority += 4;
        }
        if (this.#plan === "center-attack") {
          priority += Math.max(0, 3 - Math.abs(move.to.col - 4));
        } else if (this.#plan === "trade-pieces" && move.captured) {
          priority += 4;
        } else if (
          this.#plan === "king-safety" &&
          ["advisor", "elephant", "general"].includes(move.piece.type)
        ) {
          priority += 4;
        }
        return { move, priority };
      })
      .sort((a, b) => b.priority - a.priority);
    return ranked.slice(0, budget).map((entry) => entry.move);
  }

  #evaluate(
    game: XiangqiGame,
    move: LegalMove,
    challenge: ChallengeContext,
  ): CandidateEvaluation {
    const reasons: string[] = [];
    const recovery = clamp(challenge.recoveryProgress ?? 0.5, 0, 1);
    const pressureFactor =
      challenge.state === "encouraging"
        ? 0.52
        : challenge.state === "recovery"
          ? 0.52 + 0.48 * recovery
          : 1;
    let score = this.#random() * 22;
    let risk = 0;
    let immediateRecaptureRisk = 0;

    if (move.captured) {
      const gain = PIECE_VALUE[move.captured.type] * this.style.greed;
      score += gain * (0.52 + 0.48 * pressureFactor);
      reasons.push("有点贪吃");
    }
    if (move.givesCheck) {
      score += 165 * this.style.aggression * pressureFactor;
      reasons.push("主动将军");
    }

    const advance = Math.max(0, forwardProgress(move, move.piece.color));
    const boundedAdvance = Math.min(
      advance,
      move.piece.type === "pawn" ? 1 : 2,
    );
    const advanceBonus =
      boundedAdvance * 18 * this.style.aggression * pressureFactor;
    score += advanceBonus;
    let survivalDependentBonus = advanceBonus;
    const centrality = 4 - Math.abs(move.to.col - 4);
    if (this.#plan === "center-attack") {
      const centerBonus = Math.max(0, centrality) * 14 * pressureFactor;
      score += centerBonus;
      survivalDependentBonus += centerBonus;
      if (centrality >= 3) {
        reasons.push("继续压中路");
      }
    } else if (this.#plan === "trade-pieces" && move.captured) {
      score += 62 * pressureFactor;
      reasons.push("想简化局面");
    } else if (
      this.#plan === "king-safety" &&
      ["advisor", "elephant", "general"].includes(move.piece.type)
    ) {
      score += 54;
      reasons.push("先照顾将帅安全");
    }

    const after = game.clone();
    const applied = after.move(move.iccs);
    if (!applied) {
      // Defensive invariant: this should be impossible because move came from
      // legalMoves(), but excluding it is safer than returning an illegal move.
      return { move, score: Number.NEGATIVE_INFINITY, risk: 10_000, reasons: ["无效"] };
    }
    if (after.status().state === "general-captured") {
      return { move, score: 100_000, risk: 0, reasons: ["抓住将帅"] };
    }

    const recaptures = after
      .legalMoves()
      .filter((reply) => sameSquare(reply.to, move.to) && Boolean(reply.captured));
    if (recaptures.length > 0) {
      let worstPenalty = 0;
      let discountedRemoteThreat = false;
      for (const reply of recaptures) {
        const movingValue = PIECE_VALUE[move.piece.type];
        const capturedValue = move.captured
          ? PIECE_VALUE[move.captured.type]
          : 0;
        let penalty =
          movingValue * 1.08 + Math.max(0, movingValue - capturedValue) * 0.75;
        const longRange =
          (reply.piece.type === "rook" || reply.piece.type === "cannon") &&
          distance(reply.from, reply.to) >= 5;
        if (longRange) {
          penalty *= 1 - this.style.remoteThreatBlindness;
          discountedRemoteThreat = true;
        }
        worstPenalty = Math.max(worstPenalty, penalty);
      }
      immediateRecaptureRisk = worstPenalty;
      risk += worstPenalty;
      score -= worstPenalty;
      score -= survivalDependentBonus;
      reasons.push(discountedRemoteThreat ? "没完全看清远端车炮" : "权衡了被吃风险");
    }

    const enemyForcing = after
      .legalMoves()
      .filter((reply) => reply.givesCheck || reply.captured?.type === "rook").length;
    score -= enemyForcing * 19;
    risk += enemyForcing * 9;

    // Encouraging play avoids sustained forcing sequences while remaining coherent.
    if (challenge.state === "encouraging") {
      score -= enemyForcing === 0 ? 0 : 35;
      score += risk * 0.12;
    }
    return { move, score, risk, immediateRecaptureRisk, reasons };
  }

  #advancePlan(): void {
    this.#turnsOnPlan += 1;
    if (this.#turnsOnPlan >= 8 && this.#random() < 0.22) {
      this.#plan = choosePlan(this.#random);
      this.#turnsOnPlan = 0;
    }
  }
}
