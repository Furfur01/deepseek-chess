import assert from "node:assert/strict";
import test from "node:test";

import { createApp } from "../src/app.ts";
import { CompanionDatabase } from "../src/database.ts";
import { LanAccessController } from "../src/lan-auth.ts";
import { FakeCore, FakeProvider } from "./helpers.ts";

const LAN_TOKEN = "correct-horse-battery-staple-2026";

async function createLanApp() {
  const database = new CompanionDatabase(":memory:");
  const result = await createApp({
    database,
    core: new FakeCore(),
    provider: new FakeProvider(),
    lanAccessToken: LAN_TOKEN,
  });
  return { ...result, database };
}

test("LAN mode exposes only health and pairing before authentication", async () => {
  const { app, database } = await createLanApp();
  try {
    const health = await app.inject({ method: "GET", url: "/health" });
    assert.equal(health.statusCode, 200);
    assert.equal(health.headers["x-content-type-options"], "nosniff");
    assert.equal(health.headers["referrer-policy"], "no-referrer");
    assert.equal(health.headers["x-frame-options"], "DENY");

    const status = await app.inject({ method: "GET", url: "/api/lan/status" });
    assert.deepEqual(status.json(), { required: true, paired: false });

    const games = await app.inject({ method: "GET", url: "/api/games" });
    assert.equal(games.statusCode, 401);
    assert.equal(games.json().error.code, "LAN_AUTH_REQUIRED");

    const socket = await app.inject({ method: "GET", url: "/ws?gameId=test" });
    assert.equal(socket.statusCode, 401);
    assert.equal(socket.json().error.code, "LAN_AUTH_REQUIRED");
  } finally {
    await app.close();
    database.close();
  }
});

test("LAN mode rejects cross-origin API and WebSocket requests", async () => {
  const { app, database } = await createLanApp();
  try {
    for (const url of ["/api/lan/status", "/api/games", "/ws?gameId=test"]) {
      const response = await app.inject({
        method: "GET",
        url,
        headers: {
          host: "192.168.1.50:8787",
          origin: "https://attacker.example",
        },
      });
      assert.equal(response.statusCode, 403);
      assert.equal(response.json().error.code, "LAN_ORIGIN_FORBIDDEN");
    }

    const sameOrigin = await app.inject({
      method: "GET",
      url: "/api/lan/status",
      headers: {
        host: "192.168.1.50:8787",
        origin: "http://192.168.1.50:8787",
      },
    });
    assert.equal(sameOrigin.statusCode, 200);
  } finally {
    await app.close();
    database.close();
  }
});

test("pairing exchanges the token for an HttpOnly SameSite cookie", async () => {
  const { app, database } = await createLanApp();
  try {
    const wrong = await app.inject({
      method: "POST",
      url: "/api/lan/pair",
      payload: { token: "not-the-token" },
    });
    assert.equal(wrong.statusCode, 401);
    assert.equal(wrong.json().error.code, "LAN_PAIRING_FAILED");
    assert.doesNotMatch(wrong.body, /correct-horse/u);

    const paired = await app.inject({
      method: "POST",
      url: "/api/lan/pair",
      payload: { token: LAN_TOKEN },
    });
    assert.equal(paired.statusCode, 200);
    assert.deepEqual(paired.json(), { required: true, paired: true });
    const setCookie = paired.headers["set-cookie"];
    assert.equal(typeof setCookie, "string");
    assert.match(setCookie as string, /ds_lan_session=/u);
    assert.match(setCookie as string, /HttpOnly/u);
    assert.match(setCookie as string, /SameSite=Strict/u);
    assert.doesNotMatch(setCookie as string, new RegExp(LAN_TOKEN, "u"));

    const cookie = (setCookie as string).split(";", 1)[0];
    const pairedStatus = await app.inject({
      method: "GET",
      url: "/api/lan/status",
      headers: { cookie },
    });
    assert.deepEqual(pairedStatus.json(), { required: true, paired: true });

    const games = await app.inject({
      method: "GET",
      url: "/api/games",
      headers: { cookie },
    });
    assert.equal(games.statusCode, 200);

    const logout = await app.inject({
      method: "DELETE",
      url: "/api/lan/session",
      headers: { cookie },
    });
    assert.equal(logout.statusCode, 204);
    assert.match(String(logout.headers["set-cookie"]), /Max-Age=0/u);
  } finally {
    await app.close();
    database.close();
  }
});

test("HTTPS reverse-proxy origins receive a Secure pairing cookie", async () => {
  const { app, database } = await createLanApp();
  try {
    const paired = await app.inject({
      method: "POST",
      url: "/api/lan/pair",
      headers: {
        host: "chess.example.test",
        origin: "https://chess.example.test",
      },
      payload: { token: LAN_TOKEN },
    });
    assert.equal(paired.statusCode, 200);
    assert.match(String(paired.headers["set-cookie"]), /; Secure$/u);
  } finally {
    await app.close();
    database.close();
  }
});

test("pairing rejects malformed input and rate-limits repeated failures", async () => {
  const { app, database } = await createLanApp();
  try {
    const malformed = await app.inject({
      method: "POST",
      url: "/api/lan/pair",
      payload: { token: 123 },
    });
    assert.equal(malformed.statusCode, 400);
    assert.equal(malformed.json().error.code, "INVALID_LAN_PAIRING_REQUEST");

    for (let attempt = 0; attempt < 5; attempt += 1) {
      const failure = await app.inject({
        method: "POST",
        url: "/api/lan/pair",
        payload: { token: `wrong-${attempt}` },
      });
      assert.equal(failure.statusCode, 401);
    }
    const limited = await app.inject({
      method: "POST",
      url: "/api/lan/pair",
      payload: { token: LAN_TOKEN },
    });
    assert.equal(limited.statusCode, 429);
    assert.equal(limited.json().error.code, "LAN_PAIRING_RATE_LIMITED");
  } finally {
    await app.close();
    database.close();
  }
});

test("loopback app reports pairing unnecessary", async () => {
  const database = new CompanionDatabase(":memory:");
  const { app } = await createApp({
    database,
    core: new FakeCore(),
    provider: new FakeProvider(),
  });
  try {
    const status = await app.inject({ method: "GET", url: "/api/lan/status" });
    assert.deepEqual(status.json(), { required: false, paired: true });
  } finally {
    await app.close();
    database.close();
  }
});

test("LAN session cookies never contain the original token", () => {
  const controller = new LanAccessController(LAN_TOKEN);
  const cookie = controller.sessionCookie(false);
  assert.doesNotMatch(cookie, new RegExp(LAN_TOKEN, "u"));
  assert.equal(controller.isPaired(cookie), true);
  assert.equal(controller.isPaired("ds_lan_session=forged"), false);
});
