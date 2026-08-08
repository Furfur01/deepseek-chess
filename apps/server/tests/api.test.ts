import assert from "node:assert/strict";
import test from "node:test";

import { createApp } from "../src/app.ts";
import { MemoryProviderCredentialStore } from "../src/credentials.ts";
import { CompanionDatabase } from "../src/database.ts";
import { ProviderCatalogError } from "../src/provider.ts";
import type { ProviderModelCatalogPort } from "../src/types.ts";
import { FakeCore, FakeProvider } from "./helpers.ts";

test("REST API covers game lifecycle, memory CRUD, and provider settings", async () => {
  const database = new CompanionDatabase(":memory:");
  const credentialStore = new MemoryProviderCredentialStore({
    fallbackBaseUrl: "https://api.deepseek.com",
  });
  let catalogInput:
    | { baseUrl: string; apiKey: string | undefined; timeoutMs: number }
    | undefined;
  const modelCatalog: ProviderModelCatalogPort = {
    async listModels(input) {
      catalogInput = input;
      return ["model-a", "model-b"];
    },
  };
  const { app, service } = await createApp({
    database,
    core: new FakeCore(),
    provider: new FakeProvider(),
    credentialStore,
    modelCatalog,
  });
  try {
    const created = await app.inject({
      method: "POST",
      url: "/api/games",
      payload: {},
    });
    assert.equal(created.statusCode, 201);
    const view = created.json();
    const gameId = view.game.id as string;

    const moved = await app.inject({
      method: "POST",
      url: `/api/games/${gameId}/moves`,
      payload: { move: "h2e2", expectedBoardVersion: 0 },
    });
    assert.equal(moved.statusCode, 202);
    assert.equal(moved.json().game.boardVersion, 2);
    await service.waitForIdle();

    const memory = await app.inject({
      method: "POST",
      url: "/api/memories",
      payload: {
        kind: "nickname",
        content: "叫我小棋手",
        importance: 0.8,
      },
    });
    assert.equal(memory.statusCode, 201);
    const memoryId = memory.json().id as string;

    const updated = await app.inject({
      method: "PATCH",
      url: `/api/memories/${memoryId}`,
      payload: { importance: 0.9 },
    });
    assert.equal(updated.statusCode, 200);
    assert.equal(updated.json().importance, 0.9);

    const settings = await app.inject({
      method: "PUT",
      url: "/api/settings/provider",
      payload: {
        baseUrl: "http://127.0.0.1:11434/v1",
        model: "local-model",
        timeoutMs: 900,
      },
    });
    assert.equal(settings.statusCode, 200);
    assert.equal(settings.json().model, "local-model");

    const rejectedKey = await app.inject({
      method: "PUT",
      url: "/api/settings/provider",
      payload: {
        baseUrl: "https://example.test/v1",
        model: "model",
        timeoutMs: 900,
        apiKey: "never-store-this",
      },
    });
    assert.equal(rejectedKey.statusCode, 400);

    const savedCredential = await app.inject({
      method: "PUT",
      url: "/api/settings/provider/credential",
      payload: {
        baseUrl: "http://127.0.0.1:11434/v1/chat/completions",
        apiKey: "api-only-secret",
      },
    });
    assert.equal(savedCredential.statusCode, 200);
    assert.deepEqual(savedCredential.json(), {
      configured: true,
      usableForCurrentBaseUrl: true,
      source: "local-file",
    });
    assert.doesNotMatch(savedCredential.body, /api-only-secret/u);
    assert.doesNotMatch(JSON.stringify(database.getProviderConfig()), /api-only-secret/u);

    const credentialStatus = await app.inject({
      method: "GET",
      url: "/api/settings/provider/credential",
    });
    assert.deepEqual(credentialStatus.json(), savedCredential.json());

    const health = await app.inject({ method: "GET", url: "/health" });
    assert.equal(health.json().apiKeyConfigured, true);
    assert.equal(health.json().apiKeyUsableForCurrentBaseUrl, true);

    const models = await app.inject({
      method: "POST",
      url: "/api/settings/provider/models",
      payload: {
        baseUrl: "http://127.0.0.1:11434/v1/models",
        timeoutMs: 1200,
      },
    });
    assert.equal(models.statusCode, 200);
    assert.equal(models.json().baseUrl, "http://127.0.0.1:11434/v1");
    assert.deepEqual(models.json().models, ["model-a", "model-b"]);
    assert.equal(catalogInput?.apiKey, "api-only-secret");
    assert.equal(catalogInput?.baseUrl, "http://127.0.0.1:11434/v1");
    assert.doesNotMatch(models.body, /api-only-secret/u);

    const removedCredential = await app.inject({
      method: "DELETE",
      url: "/api/settings/provider/credential",
    });
    assert.deepEqual(removedCredential.json(), {
      configured: false,
      usableForCurrentBaseUrl: false,
      source: "none",
    });

    const transientDiscovery = await app.inject({
      method: "POST",
      url: "/api/settings/provider/models",
      payload: {
        baseUrl: "https://temporary.example/v1",
        apiKey: "transient-only-secret",
      },
    });
    assert.equal(transientDiscovery.statusCode, 200);
    assert.equal(catalogInput?.apiKey, "transient-only-secret");
    assert.doesNotMatch(transientDiscovery.body, /transient-only-secret/u);
    const afterTransientDiscovery = await app.inject({
      method: "GET",
      url: "/api/settings/provider/credential",
    });
    assert.equal(afterTransientDiscovery.json().configured, false);

    const undone = await app.inject({
      method: "POST",
      url: `/api/games/${gameId}/undo`,
      payload: { expectedBoardVersion: 2 },
    });
    assert.equal(undone.statusCode, 200);
    assert.equal(undone.json().game.boardVersion, 3);

    await app.inject({
      method: "PUT",
      url: "/api/settings/provider/credential",
      payload: {
        baseUrl: "http://127.0.0.1:11434/v1",
        apiKey: "clear-me-secret",
      },
    });
    const cleared = await app.inject({
      method: "DELETE",
      url: "/api/data",
      payload: { confirm: "CLEAR_ALL_LOCAL_DATA" },
    });
    assert.equal(cleared.statusCode, 204);
    assert.equal(
      credentialStore.status("http://127.0.0.1:11434/v1").configured,
      false,
    );
  } finally {
    await app.close();
    database.close();
  }
});

test("catalog adapter diagnostics are replaced by stable credential-free API errors", async () => {
  const database = new CompanionDatabase(":memory:");
  const { app } = await createApp({
    database,
    core: new FakeCore(),
    provider: new FakeProvider(),
    modelCatalog: {
      async listModels() {
        throw new ProviderCatalogError(
          502,
          "PROVIDER_NETWORK_ERROR",
          "adapter diagnostic contains secret-sentinel",
        );
      },
    },
  });
  try {
    const response = await app.inject({
      method: "POST",
      url: "/api/settings/provider/models",
      payload: {
        baseUrl: "https://models.example.test/v1",
        apiKey: "transient-secret-sentinel",
        timeoutMs: 1000,
      },
    });
    assert.equal(response.statusCode, 502);
    assert.equal(response.json().error.code, "PROVIDER_NETWORK_ERROR");
    assert.doesNotMatch(response.body, /secret-sentinel/u);
    assert.match(response.json().error.message, /could not be reached/u);
  } finally {
    await app.close();
    database.close();
  }
});
