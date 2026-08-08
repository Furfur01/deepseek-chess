import type { AffectState, ChallengeState } from "./types.ts";

export const DEFAULT_AFFECT_STATE: Readonly<AffectState> = {
  joy: 0.58,
  tension: 0.2,
  confidence: 0.56,
  frustration: 0.08,
  playfulness: 0.62,
  userDistressConfidence: 0,
};

export type AffectEvent =
  | {
      type: "move";
      actor: "companion" | "user";
      tags: readonly (
        | "capture"
        | "check"
        | "blunder"
        | "good-move"
        | "reversal"
        | "quiet"
      )[];
      evaluationDelta?: number;
    }
  | { type: "user-distress"; confidence: number }
  | { type: "undo"; recentUndoCount: number }
  | { type: "game-end"; result: "win" | "loss" | "draw" | "resign" }
  | { type: "calm-turn" };

export interface RelationshipState {
  familiarity: number;
  trust: number;
  sharedGames: number;
}

export interface DistressContext {
  consecutiveLosses?: number;
  recentUndoCount?: number;
  recentNegativeMessages?: number;
  resignedSoon?: boolean;
}

export interface DistressSignal {
  confidence: number;
  evidence: string[];
  explicit: boolean;
}

export interface ChallengeTrackerState {
  state: ChallengeState;
  stableTurns: number;
  recoveryProgress: number;
}

export const DEFAULT_CHALLENGE_TRACKER: Readonly<ChallengeTrackerState> = {
  state: "normal",
  stableTurns: 0,
  recoveryProgress: 1,
};

function clamp01(value: number): number {
  return Math.max(0, Math.min(1, value));
}

function approach(value: number, baseline: number, amount: number): number {
  return value + (baseline - value) * amount;
}

function decayed(state: AffectState): AffectState {
  return {
    joy: approach(state.joy, 0.56, 0.055),
    tension: approach(state.tension, 0.2, 0.09),
    confidence: approach(state.confidence, 0.54, 0.045),
    frustration: approach(state.frustration, 0.08, 0.075),
    playfulness: approach(state.playfulness, 0.58, 0.04),
    userDistressConfidence: approach(state.userDistressConfidence, 0, 0.14),
  };
}

function finish(state: AffectState): AffectState {
  return {
    joy: clamp01(state.joy),
    tension: clamp01(state.tension),
    confidence: clamp01(state.confidence),
    frustration: clamp01(state.frustration),
    playfulness: clamp01(state.playfulness),
    userDistressConfidence: clamp01(state.userDistressConfidence),
  };
}

/**
 * Deterministic affect reducer. LLM output never feeds values back into this
 * state, so prose cannot cause abrupt or untraceable personality changes.
 */
export function reduceAffect(
  previous: Readonly<AffectState>,
  event: AffectEvent,
): AffectState {
  const state = decayed({ ...previous });
  if (event.type === "move") {
    const direction = event.actor === "companion" ? 1 : -1;
    if (event.tags.includes("capture")) {
      state.joy += 0.075 * direction;
      state.confidence += 0.085 * direction;
      state.tension -= 0.025 * direction;
    }
    if (event.tags.includes("check")) {
      state.confidence += 0.09 * direction;
      state.tension -= 0.055 * direction;
      state.playfulness += 0.04 * direction;
    }
    if (event.tags.includes("blunder")) {
      if (event.actor === "companion") {
        state.frustration += 0.16;
        state.confidence -= 0.13;
        state.tension += 0.11;
      } else {
        state.joy += 0.07;
        state.playfulness += 0.07;
      }
    }
    if (event.tags.includes("good-move")) {
      if (event.actor === "user") {
        state.tension += 0.075;
        state.playfulness += 0.025;
      } else {
        state.confidence += 0.06;
      }
    }
    if (event.tags.includes("reversal")) {
      state.tension += 0.16;
      state.playfulness += 0.06;
    }
    const boundedDelta = Math.max(-500, Math.min(500, event.evaluationDelta ?? 0));
    const normalized = boundedDelta / 500;
    const companionDelta = event.actor === "companion" ? normalized : -normalized;
    state.confidence += companionDelta * 0.08;
    state.tension -= companionDelta * 0.05;
  } else if (event.type === "user-distress") {
    const confidence = clamp01(event.confidence);
    state.userDistressConfidence = Math.max(
      state.userDistressConfidence,
      confidence,
    );
    state.playfulness -= 0.24 * confidence;
    state.tension += 0.08 * confidence;
    state.frustration -= 0.05 * confidence;
    state.joy -= 0.04 * confidence;
  } else if (event.type === "undo") {
    const weight = Math.min(1, event.recentUndoCount / 3);
    state.tension += 0.045 * weight;
    state.playfulness -= 0.035 * weight;
  } else if (event.type === "game-end") {
    if (event.result === "win") {
      state.joy += 0.2;
      state.confidence += 0.16;
      state.playfulness += 0.1;
    } else if (event.result === "loss" || event.result === "resign") {
      state.joy -= 0.13;
      state.confidence -= 0.14;
      state.frustration += 0.12;
      state.tension -= 0.06;
    } else {
      state.joy += 0.035;
      state.tension -= 0.08;
    }
  }
  return finish(state);
}

/**
 * Conservative distress classifier. One vague negative word is deliberately
 * capped below the challenge-state threshold; explicit statements or converging
 * behavioral signals are required.
 */
export function detectUserDistress(
  text: string,
  context: DistressContext = {},
): DistressSignal {
  const normalized = text.trim().toLowerCase();
  const evidence: string[] = [];
  let confidence = 0;

  const negated =
    /(?:没|没有|并不|不是|别担心).{0,4}(?:难过|沮丧|生气|不开心|想放弃)/.test(
      normalized,
    );
  const explicitPatterns = [
    /我(?:真的)?不想下了/,
    /我(?:也)?太菜了/,
    /怎么(?:又|总是)输/,
    /我(?:根本)?赢不了/,
    /一点意思都没有/,
    /不下了/,
    /我想放弃/,
    /越下越难受/,
    /好(?:挫败|沮丧)/,
  ];
  const explicit = !negated && explicitPatterns.some((pattern) => pattern.test(normalized));
  if (explicit) {
    confidence += 0.76;
    evidence.push("明确表达沮丧或想停止");
  } else if (!negated && /(?:烦|菜|难受|没劲|输惨|打不过|太难)/.test(normalized)) {
    confidence += 0.24;
    evidence.push("单次轻度负面措辞");
  }

  const losses = Math.max(0, context.consecutiveLosses ?? 0);
  if (losses >= 2) {
    confidence += Math.min(0.34, 0.14 + (losses - 2) * 0.08);
    evidence.push(`连续输棋 ${losses} 局`);
  }
  const undos = Math.max(0, context.recentUndoCount ?? 0);
  if (undos >= 2) {
    confidence += Math.min(0.24, 0.12 + (undos - 2) * 0.05);
    evidence.push(`近期悔棋 ${undos} 次`);
  }
  const negatives = Math.max(0, context.recentNegativeMessages ?? 0);
  if (negatives >= 2) {
    confidence += Math.min(0.22, 0.11 + (negatives - 2) * 0.05);
    evidence.push("连续负面表达");
  }
  if (context.resignedSoon) {
    confidence += 0.28;
    evidence.push("较早认输");
  }

  // Without explicit language, require at least two independent signals before
  // confidence may cross into encouraging mode.
  if (!explicit && evidence.length < 2) {
    confidence = Math.min(confidence, 0.32);
  }
  return {
    confidence: clamp01(confidence),
    evidence,
    explicit,
  };
}

/**
 * Hidden normal → encouraging → recovery state machine.
 */
export function reduceChallenge(
  previous: Readonly<ChallengeTrackerState>,
  signal: DistressSignal,
): ChallengeTrackerState {
  const confidence = clamp01(signal.confidence);
  const strong =
    confidence >= 0.72 ||
    (confidence >= 0.58 && signal.evidence.length >= 2);

  if (previous.state === "normal") {
    return strong
      ? { state: "encouraging", stableTurns: 0, recoveryProgress: 0 }
      : { state: "normal", stableTurns: 0, recoveryProgress: 1 };
  }

  if (previous.state === "encouraging") {
    if (confidence >= 0.5) {
      return { state: "encouraging", stableTurns: 0, recoveryProgress: 0 };
    }
    const stableTurns = previous.stableTurns + 1;
    if (stableTurns >= 3) {
      return { state: "recovery", stableTurns: 0, recoveryProgress: 0 };
    }
    return { state: "encouraging", stableTurns, recoveryProgress: 0 };
  }

  if (strong || confidence >= 0.65) {
    return { state: "encouraging", stableTurns: 0, recoveryProgress: 0 };
  }
  const stableTurns = previous.stableTurns + 1;
  if (stableTurns >= 4) {
    return { state: "normal", stableTurns: 0, recoveryProgress: 1 };
  }
  return {
    state: "recovery",
    stableTurns,
    recoveryProgress: stableTurns / 4,
  };
}

export function expressionForAffect(
  state: Readonly<AffectState>,
): "ready" | "happy" | "smug" | "thinking" | "tense" | "hurt" | "comfort" {
  if (state.userDistressConfidence >= 0.62) {
    return "comfort";
  }
  if (state.frustration >= 0.58) {
    return "hurt";
  }
  if (state.tension >= 0.66) {
    return "tense";
  }
  if (state.confidence >= 0.72 && state.playfulness >= 0.57) {
    return "smug";
  }
  if (state.joy >= 0.69) {
    return "happy";
  }
  if (state.tension >= 0.43) {
    return "thinking";
  }
  return "ready";
}

export function reduceRelationship(
  previous: Readonly<RelationshipState>,
  event: { type: "game-finished" } | { type: "supportive-conversation" },
): RelationshipState {
  if (event.type === "game-finished") {
    return {
      sharedGames: previous.sharedGames + 1,
      familiarity: clamp01(previous.familiarity + 0.018),
      trust: clamp01(previous.trust + 0.008),
    };
  }
  return {
    ...previous,
    familiarity: clamp01(previous.familiarity + 0.006),
    trust: clamp01(previous.trust + 0.012),
  };
}
