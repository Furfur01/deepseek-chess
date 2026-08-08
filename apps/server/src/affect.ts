import {
  type AffectState,
  type ChallengeState,
  type PersistedGame,
  DEFAULT_AFFECT,
} from "./types.ts";

function clamp(value: number): number {
  return Math.min(1, Math.max(0, Number(value.toFixed(3))));
}

function drift(value: number, target: number, factor = 0.08): number {
  return clamp(value + (target - value) * factor);
}

export interface AffectTransition {
  affect: AffectState;
  challengeState: ChallengeState;
  distressSignalCount: number;
  recoveryProgress: number;
  triggers: string[];
}

export function reduceMoveAffect(
  game: PersistedGame,
  actor: "user" | "companion",
  tags: readonly string[],
): AffectTransition {
  const triggers: string[] = [];
  const next: AffectState = {
    joy: drift(game.affect.joy, DEFAULT_AFFECT.joy),
    tension: drift(game.affect.tension, DEFAULT_AFFECT.tension),
    confidence: drift(game.affect.confidence, DEFAULT_AFFECT.confidence, 0.05),
    frustration: drift(game.affect.frustration, DEFAULT_AFFECT.frustration),
    playfulness: drift(game.affect.playfulness, DEFAULT_AFFECT.playfulness, 0.04),
    userDistressConfidence: clamp(
      game.affect.userDistressConfidence - 0.025,
    ),
  };

  if (tags.includes("capture")) {
    triggers.push(`${actor}-capture`);
    if (actor === "user") {
      next.tension = clamp(next.tension + 0.12);
      next.confidence = clamp(next.confidence - 0.06);
    } else {
      next.joy = clamp(next.joy + 0.09);
      next.confidence = clamp(next.confidence + 0.08);
      next.playfulness = clamp(next.playfulness + 0.05);
    }
  }
  if (tags.includes("check")) {
    triggers.push(`${actor}-check`);
    next.tension = clamp(next.tension + (actor === "user" ? 0.18 : 0.09));
  }
  if (tags.some((tag) => tag === "checkmate" || tag === "general-captured")) {
    triggers.push("decisive-position");
    next.tension = clamp(next.tension + 0.25);
    next.playfulness = clamp(next.playfulness - 0.18);
  }

  let challengeState = game.challengeState;
  let recoveryProgress = game.recoveryProgress;
  if (challengeState === "encouraging") {
    recoveryProgress = clamp(recoveryProgress + 0.08);
    if (
      next.userDistressConfidence < 0.35 &&
      recoveryProgress >= 0.45
    ) {
      challengeState = "recovery";
      triggers.push("distress-easing");
    }
  } else if (challengeState === "recovery") {
    recoveryProgress = clamp(recoveryProgress + 0.15);
    if (recoveryProgress >= 1) {
      challengeState = "normal";
      recoveryProgress = 0;
      triggers.push("challenge-normalized");
    }
  }

  return {
    affect: next,
    challengeState,
    distressSignalCount: game.distressSignalCount,
    recoveryProgress,
    triggers,
  };
}

const STRONG_DISTRESS = [
  /我不想下了/u,
  /总是输/u,
  /我太菜了/u,
  /好难受/u,
  /烦死了/u,
  /算了吧/u,
  /不陪你下了/u,
];

const MILD_DISTRESS = [
  /好难/u,
  /下不过/u,
  /又输了/u,
  /没意思/u,
  /不开心/u,
  /欺负我/u,
];

const RECOVERY = [/没事/u, /继续/u, /再来/u, /好多了/u, /我可以/u, /来吧/u];

export function reduceChatAffect(
  game: PersistedGame,
  message: string,
  considerateMode: boolean,
): AffectTransition {
  const strong = STRONG_DISTRESS.some((pattern) => pattern.test(message));
  const mild = MILD_DISTRESS.some((pattern) => pattern.test(message));
  const recovered = RECOVERY.some((pattern) => pattern.test(message));
  const triggers: string[] = [];
  let signals = game.distressSignalCount;
  let confidence = game.affect.userDistressConfidence;

  if (strong) {
    confidence = clamp(confidence + 0.46);
    signals += 1;
    triggers.push("explicit-user-distress");
  } else if (mild) {
    confidence = clamp(confidence + 0.24);
    signals += 1;
    triggers.push("possible-user-distress");
  } else if (recovered) {
    confidence = clamp(confidence - 0.3);
    signals = Math.max(0, signals - 1);
    triggers.push("user-recovery-language");
  } else {
    confidence = clamp(confidence - 0.06);
  }

  const affect: AffectState = {
    ...game.affect,
    joy: clamp(game.affect.joy + (recovered ? 0.08 : strong ? -0.1 : 0)),
    tension: clamp(game.affect.tension + (strong ? 0.1 : mild ? 0.04 : -0.03)),
    playfulness: clamp(
      game.affect.playfulness + (strong ? -0.24 : mild ? -0.1 : 0.02),
    ),
    userDistressConfidence: confidence,
  };

  let challengeState = game.challengeState;
  let recoveryProgress = game.recoveryProgress;
  // One isolated phrase cannot enable hidden assistance: confidence and
  // corroboration (a repeated signal or multiple undos) are both required.
  if (
    considerateMode &&
    challengeState === "normal" &&
    confidence >= 0.75 &&
    (signals >= 2 || game.undoCount >= 2)
  ) {
    challengeState = "encouraging";
    recoveryProgress = 0;
    triggers.push("encouraging-mode-entered");
  } else if (
    challengeState === "encouraging" &&
    confidence < 0.35
  ) {
    challengeState = "recovery";
    recoveryProgress = 0.25;
    triggers.push("recovery-mode-entered");
  }

  return {
    affect,
    challengeState,
    distressSignalCount: signals,
    recoveryProgress,
    triggers,
  };
}
