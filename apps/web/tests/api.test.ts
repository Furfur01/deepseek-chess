import { afterEach, describe, expect, test, vi } from "vitest";

import { api } from "../src/api";

function jsonResponse(value: unknown, status = 200) {
  return new Response(JSON.stringify(value), {
    status,
    headers: { "content-type": "application/json" },
  });
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("provider credential API boundary", () => {
  test("sends a new key only to the local credential PUT body", async () => {
    const apiKey = "sk-local-secret?with=symbols";
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      jsonResponse({
        configured: true,
        usableForCurrentBaseUrl: true,
        source: "local-file",
      }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const status = await api.updateProviderCredential(
      "https://api.example.test/v1",
      apiKey,
    );

    expect(status).toEqual({
      configured: true,
      usableForCurrentBaseUrl: true,
      source: "local-file",
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe("/api/settings/provider/credential");
    expect(String(url)).not.toContain(apiKey);
    expect(String(url)).not.toContain("api.example.test");
    expect(init?.method).toBe("PUT");
    expect(init?.cache).toBe("no-store");
    expect(JSON.parse(String(init?.body))).toEqual({
      baseUrl: "https://api.example.test/v1",
      apiKey,
    });
    expect(JSON.stringify(status)).not.toContain(apiKey);
  });

  test("keeps discovery key and provider address out of the request URL", async () => {
    const apiKey = "sk-discovery-secret";
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      jsonResponse({
        baseUrl: "https://api.example.test/v1",
        models: ["model-a", "model-b"],
        fetchedAt: "2026-08-08T10:00:00.000Z",
      }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const controller = new AbortController();

    const catalog = await api.discoverProviderModels(
      {
        baseUrl: "https://api.example.test/v1",
        apiKey,
        timeoutMs: 5500,
      },
      controller.signal,
    );

    expect(catalog.models).toEqual(["model-a", "model-b"]);
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe("/api/settings/provider/models");
    expect(String(url)).not.toContain(apiKey);
    expect(String(url)).not.toContain("api.example.test");
    expect(init?.method).toBe("POST");
    expect(init?.cache).toBe("no-store");
    expect(init?.signal).toBe(controller.signal);
    expect(JSON.parse(String(init?.body))).toEqual({
      baseUrl: "https://api.example.test/v1",
      apiKey,
      timeoutMs: 5500,
    });
  });

  test("uses credential GET and DELETE without putting secrets in URLs", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockImplementation(async () =>
      jsonResponse({
        configured: false,
        usableForCurrentBaseUrl: false,
        source: "none",
      }),
    );
    vi.stubGlobal("fetch", fetchMock);

    await api.providerCredential();
    await api.deleteProviderCredential();

    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
      "/api/settings/provider/credential",
      "/api/settings/provider/credential",
    ]);
    expect(fetchMock.mock.calls[0]![1]?.method).toBeUndefined();
    expect(fetchMock.mock.calls[1]![1]?.method).toBe("DELETE");
    expect(fetchMock.mock.calls.every(([, init]) => init?.body === undefined)).toBe(true);
  });

  test("preserves a safe provider error code for actionable discovery feedback", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>().mockResolvedValue(
        jsonResponse(
          {
            error: {
              code: "PROVIDER_AUTH_FAILED",
              message: "The model service rejected the credential",
            },
          },
          502,
        ),
      ),
    );

    await expect(
      api.discoverProviderModels({
        baseUrl: "https://api.example.test/v1",
        apiKey: "invalid-test-key",
        timeoutMs: 1000,
      }),
    ).rejects.toMatchObject({
      status: 502,
      code: "PROVIDER_AUTH_FAILED",
    });
  });
});
