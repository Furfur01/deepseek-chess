import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  discoverLanUrls,
  formatHttpUrl,
  parseLaunchArguments,
  resolveLanToken,
  resolveLaunchPolicy,
} from "./start.mjs";

const SCRIPT_DIRECTORY = dirname(fileURLToPath(import.meta.url));

test("launcher defaults to a loopback-only desktop service", () => {
  const parsed = parseLaunchArguments([]);
  assert.deepEqual(resolveLaunchPolicy(parsed), {
    mode: "desktop",
    host: "127.0.0.1",
    port: 8787,
    install: undefined,
    skipBuild: false,
    help: false,
    exposedToNetwork: false,
    allowLan: false,
  });
});

test("LAN exposure must be explicit and produces device URLs", () => {
  assert.throws(
    () =>
      resolveLaunchPolicy({
        ...parseLaunchArguments([]),
        host: "0.0.0.0",
      }),
    /--mode lan/u,
  );
  const policy = resolveLaunchPolicy(
    parseLaunchArguments(["--mode", "lan", "--port", "9000"]),
  );
  assert.equal(policy.host, "0.0.0.0");
  assert.equal(policy.allowLan, true);
  assert.deepEqual(
    discoverLanUrls(9000, {
      Loopback: [{ address: "127.0.0.1", family: "IPv4", internal: true }],
      Ethernet: [{ address: "192.168.50.8", family: "IPv4", internal: false }],
      Vpn: [{ address: "203.0.113.7", family: "IPv4", internal: false }],
    }),
    ["http://192.168.50.8:9000/"],
  );
});

test("LAN mode generates a high-entropy token before launch", () => {
  const policy = resolveLaunchPolicy(parseLaunchArguments(["--mode", "lan"]));
  const generated = resolveLanToken(policy, {}, () => Buffer.alloc(24, 7));
  assert.equal(generated.generated, true);
  assert.equal(generated.token, Buffer.alloc(24, 7).toString("base64url"));
  assert.ok((generated.token?.length ?? 0) >= 32);

  const configured = "existing-private-token-123456";
  assert.deepEqual(resolveLanToken(policy, { DS_LAN_TOKEN: configured }), {
    token: configured,
    generated: false,
  });
  assert.throws(
    () => resolveLanToken(policy, { DS_LAN_TOKEN: "weak" }),
    /24 到 256/u,
  );
});

test("Termux mode stays on Android localhost for a secure PWA context", () => {
  const policy = resolveLaunchPolicy(
    parseLaunchArguments(["--mode", "termux", "--port", "8888"]),
  );
  assert.equal(policy.host, "127.0.0.1");
  assert.equal(policy.exposedToNetwork, false);
  assert.equal(formatHttpUrl(policy.host, policy.port), "http://127.0.0.1:8888/");
});

test("launcher validates conflicting and malformed arguments", () => {
  assert.throws(
    () => parseLaunchArguments(["--install", "--no-install"]),
    /不能同时使用/u,
  );
  assert.throws(() => parseLaunchArguments(["--port", "8787x"]), /--port/u);
  assert.throws(() => parseLaunchArguments(["--wat"]), /未知参数/u);
  assert.throws(
    () =>
      resolveLaunchPolicy(
        parseLaunchArguments(["--mode", "termux", "--host", "192.168.1.2"]),
      ),
    /--mode lan/u,
  );
});

test("IPv6 URLs use bracket notation", () => {
  assert.equal(formatHttpUrl("::1", 8787), "http://[::1]:8787/");
});

test("platform wrappers forward arguments without eval-style execution", () => {
  const windows = readFileSync(join(SCRIPT_DIRECTORY, "start-windows.cmd"), "utf8");
  assert.match(
    windows,
    /powershell\.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0start-windows\.ps1" %\*/u,
  );
  assert.doesNotMatch(windows, /Invoke-Expression|cmd(?:\.exe)?\s+\/c|\beval\b/iu);

  const mac = readFileSync(join(SCRIPT_DIRECTORY, "start-macos.command"), "utf8");
  assert.match(mac, /exec sh "\$script_dir\/start-unix\.sh" "\$@"/u);
  assert.doesNotMatch(mac, /\beval\b|sh\s+-c/iu);

  const termux = readFileSync(
    join(SCRIPT_DIRECTORY, "start-android-termux.sh"),
    "utf8",
  );
  assert.match(
    termux,
    /exec sh "\$script_dir\/start-unix\.sh" "\$@" --mode termux/u,
  );
  assert.doesNotMatch(termux, /\beval\b|sh\s+-c/iu);
});
