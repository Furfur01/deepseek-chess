import type { PikafishSettings, PikafishStatus } from "./types";

export const DEFAULT_PIKAFISH_SETTINGS: PikafishSettings = {
  enabled: true,
  threads: 2,
  hashMb: 128,
  moveTimeMs: 500,
  multiPv: 4,
  guidePlies: 6,
};

export const PIKAFISH_LIMITS = {
  threads: { min: 1, max: 16 },
  hashMb: { min: 16, max: 2_048 },
  moveTimeMs: { min: 50, max: 5_000 },
  multiPv: { min: 2, max: 8 },
  guidePlies: { min: 1, max: 16 },
} as const;

export function isPikafishSettingsValid(settings: PikafishSettings) {
  return (Object.keys(PIKAFISH_LIMITS) as Array<keyof typeof PIKAFISH_LIMITS>)
    .every((key) => {
      const value = settings[key];
      const limits = PIKAFISH_LIMITS[key];
      return Number.isInteger(value) && value >= limits.min && value <= limits.max;
    });
}

export function withPikafishEnabled(
  settings: PikafishSettings,
  enabled: boolean,
): PikafishSettings {
  return { ...settings, enabled };
}

export function pikafishStatusLabel(
  status: PikafishStatus,
  enabled: boolean,
): string {
  if (!enabled) return "已关闭";
  if (status.state === "ready" || status.state === "searching") {
    return "皮卡鱼已就绪";
  }
  if (status.state === "starting") return "正在启动";
  if (status.state === "idle") return "将在需要时自动启动";
  if (status.state === "unavailable") {
    return "当前不可用，将自动使用原棋手";
  }
  return status.available ? "皮卡鱼已就绪" : "状态待确认，将自动使用原棋手";
}
