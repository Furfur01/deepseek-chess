import { availableParallelism } from "node:os";

import type { PikafishConfig, ReplayPowerProfile } from "./types.ts";

const MAX_PIKAFISH_THREADS = 128;

export interface EffectiveReplayPower {
  config: PikafishConfig;
  powerProfile: ReplayPowerProfile;
  threadsUsed: number;
  threadsAvailable: number;
}

export function resolveReplayPower(
  config: PikafishConfig,
  powerProfile: ReplayPowerProfile,
  available = availableParallelism(),
): EffectiveReplayPower {
  const threadsAvailable = Math.max(1, Math.trunc(available));
  const configuredThreads = Math.max(
    1,
    Math.min(MAX_PIKAFISH_THREADS, Math.trunc(config.threads)),
  );
  const threadsUsed =
    powerProfile === "max"
      ? Math.min(MAX_PIKAFISH_THREADS, threadsAvailable)
      : Math.min(configuredThreads, threadsAvailable);
  return {
    config: { ...config, threads: threadsUsed },
    powerProfile,
    threadsUsed,
    threadsAvailable,
  };
}
