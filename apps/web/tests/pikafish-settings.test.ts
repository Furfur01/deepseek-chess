import { describe, expect, test } from "vitest";

import {
  DEFAULT_PIKAFISH_SETTINGS,
  isPikafishSettingsValid,
  pikafishStatusLabel,
  withPikafishEnabled,
} from "../src/pikafish-settings";

describe("Pikafish settings UI state", () => {
  test("uses the product defaults and accepts their bounded values", () => {
    expect(DEFAULT_PIKAFISH_SETTINGS).toEqual({
      enabled: true,
      threads: 2,
      hashMb: 128,
      moveTimeMs: 500,
      multiPv: 4,
      guidePlies: 6,
    });
    expect(isPikafishSettingsValid(DEFAULT_PIKAFISH_SETTINGS)).toBe(true);
  });

  test("disabling guidance preserves every numeric control value", () => {
    const disabled = withPikafishEnabled(DEFAULT_PIKAFISH_SETTINGS, false);

    expect(disabled).toEqual({ ...DEFAULT_PIKAFISH_SETTINGS, enabled: false });
    expect(isPikafishSettingsValid(disabled)).toBe(true);
  });

  test("rejects fractional and out-of-range resource controls", () => {
    expect(
      isPikafishSettingsValid({ ...DEFAULT_PIKAFISH_SETTINGS, threads: 1.5 }),
    ).toBe(false);
    expect(
      isPikafishSettingsValid({ ...DEFAULT_PIKAFISH_SETTINGS, multiPv: 17 }),
    ).toBe(false);
    expect(
      isPikafishSettingsValid({ ...DEFAULT_PIKAFISH_SETTINGS, multiPv: 1 }),
    ).toBe(false);
    expect(
      isPikafishSettingsValid({ ...DEFAULT_PIKAFISH_SETTINGS, moveTimeMs: 9 }),
    ).toBe(false);
  });

  test("maps runtime states to safe Chinese summaries and lets disabled win", () => {
    expect(pikafishStatusLabel({ state: "ready", available: true }, true)).toBe(
      "皮卡鱼已就绪",
    );
    expect(pikafishStatusLabel({ state: "searching", available: true }, true)).toBe(
      "皮卡鱼已就绪",
    );
    expect(pikafishStatusLabel({ state: "idle", available: false }, true)).toBe(
      "将在需要时自动启动",
    );
    expect(pikafishStatusLabel({ state: "starting", available: false }, true)).toBe(
      "正在启动",
    );
    expect(pikafishStatusLabel({ state: "unavailable", available: false }, true)).toBe(
      "当前不可用，将自动使用原棋手",
    );
    expect(pikafishStatusLabel({ state: "ready", available: true }, false)).toBe(
      "已关闭",
    );
  });
});
