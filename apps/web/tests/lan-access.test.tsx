import { readFileSync } from "node:fs";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, test, vi } from "vitest";

import { ApiError, api } from "../src/api";
import {
  LanAccessGate,
  LanPairingScreen,
  gateStateFor,
  lanPairingErrorMessage,
} from "../src/components/LanAccessGate";

function jsonResponse(value: unknown, status = 200) {
  return new Response(JSON.stringify(value), {
    status,
    headers: { "content-type": "application/json" },
  });
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("LAN access API boundary", () => {
  test("checks the public status endpoint without caching and includes credentials", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      jsonResponse({ required: false, paired: true }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const controller = new AbortController();

    await expect(api.lanStatus(controller.signal)).resolves.toEqual({
      required: false,
      paired: true,
    });
    expect(fetchMock).toHaveBeenCalledWith("/api/lan/status", {
      signal: controller.signal,
      cache: "no-store",
      credentials: "include",
    });
  });

  test("sends a pairing token only in the JSON body", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      jsonResponse({ required: true, paired: true }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const secret = "731904";

    await expect(api.pairLan(secret)).resolves.toEqual({
      required: true,
      paired: true,
    });

    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe("/api/lan/pair");
    expect(String(url)).not.toContain(secret);
    expect(init).toEqual(expect.objectContaining({
      method: "POST",
      cache: "no-store",
      credentials: "include",
      body: JSON.stringify({ token: secret }),
    }));
  });

  test("does not surface a server response that echoes credential material", async () => {
    const secret = "731904";
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      jsonResponse({
        error: {
          code: "LAN_PAIRING_FAILED",
          message: `invalid token ${secret}`,
        },
      }, 401),
    );
    vi.stubGlobal("fetch", fetchMock);

    const error = await api.pairLan(secret).catch((reason: unknown) => reason);
    expect(error).toBeInstanceOf(ApiError);
    expect((error as ApiError).code).toBe("LAN_PAIRING_FAILED");
    expect((error as Error).message).toBe("配对码不正确或已经失效，请查看主机终端。");
    expect((error as Error).message).not.toContain(secret);
  });

  test("separates an offline failure from an invalid pairing code", () => {
    expect(lanPairingErrorMessage(new TypeError("Failed to fetch"))).toContain("没有连接到主机");
    expect(lanPairingErrorMessage(
      new ApiError(429, "尝试次数太多，请稍等片刻再试。", "LAN_PAIRING_RATE_LIMITED"),
    )).toContain("尝试次数太多");
  });
});

describe("LAN pairing screen", () => {
  test("withholds the application until the initial access check completes", () => {
    const html = renderToStaticMarkup(
      <LanAccessGate>
        <div>private application content</div>
      </LanAccessGate>,
    );

    expect(html).toContain("正在连接棋室");
    expect(html).not.toContain("private application content");
    expect(gateStateFor({ required: false, paired: true })).toBe("allowed");
    expect(gateStateFor({ required: true, paired: false })).toBe("pairing");
  });

  test("uses a concealed one-time-code input and accessible feedback", () => {
    const html = renderToStaticMarkup(
      <LanPairingScreen
        mode="pairing"
        token=""
        error="配对码不正确或已经失效，请查看主机终端。"
      />,
    );

    expect(html).toContain("和主机配对");
    expect(html).toContain('type="password"');
    expect(html).toContain('inputMode="text"');
    expect(html).toContain('autoComplete="one-time-code"');
    expect(html).toContain('autoCapitalize="none"');
    expect(html).toContain('autoCorrect="off"');
    expect(html).toContain('spellCheck="false"');
    expect(html).toContain('maxLength="256"');
    expect(html).toContain('role="alert"');
    expect(html).toContain("不会保存在浏览器里");
    expect(html).toContain('disabled=""');
  });

  test("keeps the retry action clear and touch sized", () => {
    const html = renderToStaticMarkup(
      <LanPairingScreen
        mode="offline"
        token=""
        error="没有连接到主机。"
      />,
    );
    const css = readFileSync(
      new URL("../src/styles/lan-pairing.css", import.meta.url),
      "utf8",
    );

    expect(html).toContain("没有找到主机");
    expect(html).toContain("重新连接");
    expect(css).toMatch(/\.lan-pairing-submit\s*\{[^}]*min-height:\s*48px/s);
    expect(css).toContain("env(safe-area-inset-bottom)");
    expect(css).toContain(".theme-manga .lan-pairing-card");
  });
});
