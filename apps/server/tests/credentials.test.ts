import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  LocalEnvCredentialStore,
  MemoryProviderCredentialStore,
} from "../src/credentials.ts";

test("local credential store preserves unrelated env lines and binds the key", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "ds-credential-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, ".env.local");
  await writeFile(
    path,
    [
      "# keep this comment",
      "PORT=8787",
      'OPENAI_API_KEY="old-secret"',
      'DS_COMPANION_API_KEY_BASE_URL="https://old.example/v1"',
      "DS_CONSIDERATE_MODE=true",
      "",
    ].join("\r\n"),
  );

  const store = await LocalEnvCredentialStore.open(path, {
    fallbackBaseUrl: "https://fallback.example/v1",
  });
  assert.equal(store.getApiKey("https://old.example/v1"), "old-secret");

  await store.set(
    "https://new.example/v1/chat/completions",
    "new-secret",
  );
  const saved = await readFile(path, "utf8");
  assert.match(saved, /# keep this comment/u);
  assert.match(saved, /PORT=8787/u);
  assert.match(saved, /DS_CONSIDERATE_MODE=true/u);
  assert.equal((saved.match(/OPENAI_API_KEY=/gu) ?? []).length, 1);
  assert.match(saved, /OPENAI_API_KEY="new-secret"/u);
  assert.match(
    saved,
    /DS_COMPANION_API_KEY_BASE_URL="https:\/\/new\.example\/v1"/u,
  );
  assert.equal(store.getApiKey("https://new.example/v1"), "new-secret");
  assert.equal(store.getApiKey("https://old.example/v1"), undefined);

  const reopened = await LocalEnvCredentialStore.open(path, {
    fallbackBaseUrl: "https://fallback.example/v1",
  });
  assert.equal(reopened.getApiKey("https://new.example/v1"), "new-secret");

  await reopened.clear();
  const cleared = await readFile(path, "utf8");
  assert.match(cleared, /PORT=8787/u);
  assert.doesNotMatch(cleared, /OPENAI_API_KEY=/u);
  assert.doesNotMatch(cleared, /DS_COMPANION_API_KEY_BASE_URL=/u);

  await writeFile(
    path,
    'PORT=8787\nOPENAI_API_KEY="first-secret-line\nsecond-secret-line"\nDS_COMPANION_API_KEY_BASE_URL="https://new.example/v1"\n',
  );
  const legacyMultiline = await LocalEnvCredentialStore.open(path, {
    fallbackBaseUrl: "https://fallback.example/v1",
  });
  await legacyMultiline.clear();
  const multilineCleared = await readFile(path, "utf8");
  assert.equal(multilineCleared, "PORT=8787\n");
});

test("local credentials take matching precedence and deletion retains env fallback", async () => {
  const store = new MemoryProviderCredentialStore({
    externalApiKey: "environment-secret",
    externalBaseUrl: "https://environment.example/v1",
    fallbackBaseUrl: "https://fallback.example/v1",
  });

  assert.equal(
    store.getApiKey("https://environment.example/v1"),
    "environment-secret",
  );
  assert.equal(store.getApiKey("https://other.example/v1"), undefined);
  await store.set("https://local.example/v1/models", "local-secret");
  assert.deepEqual(store.status("https://local.example/v1"), {
    configured: true,
    usableForCurrentBaseUrl: true,
    source: "local-file",
  });
  assert.equal(
    store.getApiKey("https://environment.example/v1"),
    "environment-secret",
  );

  await store.clear();
  assert.deepEqual(store.status("https://environment.example/v1"), {
    configured: true,
    usableForCurrentBaseUrl: true,
    source: "environment",
  });
});

test("an unbound legacy local key is durably migrated to its startup endpoint", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "ds-credential-migrate-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, ".env.local");
  await writeFile(path, 'PORT=8787\nOPENAI_API_KEY="legacy-secret"\n');

  const migrated = await LocalEnvCredentialStore.open(path, {
    fallbackBaseUrl: "https://original.example/v1",
  });
  assert.equal(
    migrated.getApiKey("https://original.example/v1"),
    "legacy-secret",
  );
  const saved = await readFile(path, "utf8");
  assert.match(
    saved,
    /DS_COMPANION_API_KEY_BASE_URL="https:\/\/original\.example\/v1"/u,
  );

  const reopenedAfterPublicConfigChanged = await LocalEnvCredentialStore.open(path, {
    fallbackBaseUrl: "https://different.example/v1",
  });
  assert.equal(
    reopenedAfterPublicConfigChanged.getApiKey("https://original.example/v1"),
    "legacy-secret",
  );
  assert.equal(
    reopenedAfterPublicConfigChanged.getApiKey("https://different.example/v1"),
    undefined,
  );
});
