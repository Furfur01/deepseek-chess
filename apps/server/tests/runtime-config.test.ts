import assert from "node:assert/strict";
import { resolve } from "node:path";
import test from "node:test";

import {
  DEFAULT_SERVER_HOST,
  DEFAULT_SERVER_PORT,
  isLoopbackHost,
  resolveLanAuthRuntime,
  resolvePikafishRuntime,
  resolveServerBinding,
} from "../src/runtime-config.ts";

test("server binding is loopback-only by default", () => {
  assert.deepEqual(resolveServerBinding({}), {
    host: DEFAULT_SERVER_HOST,
    port: DEFAULT_SERVER_PORT,
    exposedToNetwork: false,
  });
  assert.equal(isLoopbackHost("localhost"), true);
  assert.equal(isLoopbackHost("127.9.8.7"), true);
  assert.equal(isLoopbackHost("::1"), true);
  assert.equal(isLoopbackHost("0.0.0.0"), false);
});

test("network binding requires an explicit LAN opt-in", () => {
  assert.throws(
    () => resolveServerBinding({ HOST: "0.0.0.0", PORT: "8787" }),
    /DS_COMPANION_ALLOW_LAN=true/u,
  );
  assert.throws(
    () =>
      resolveServerBinding({
        HOST: "192.168.1.10",
        DS_COMPANION_ALLOW_LAN: "false",
      }),
    /拒绝监听非回环地址/u,
  );
  assert.deepEqual(
    resolveServerBinding({
      HOST: "0.0.0.0",
      PORT: "9000",
      DS_COMPANION_ALLOW_LAN: "TRUE",
    }),
    { host: "0.0.0.0", port: 9000, exposedToNetwork: true },
  );
});

test("LAN binding requires a strong pairing token while loopback does not", () => {
  const loopback = resolveServerBinding({});
  assert.deepEqual(resolveLanAuthRuntime(loopback, {}), { required: false });

  const exposed = resolveServerBinding({
    HOST: "0.0.0.0",
    DS_COMPANION_ALLOW_LAN: "true",
  });
  assert.throws(() => resolveLanAuthRuntime(exposed, {}), /DS_LAN_TOKEN/u);
  assert.throws(
    () => resolveLanAuthRuntime(exposed, { DS_LAN_TOKEN: "too-short" }),
    /24 到 256/u,
  );
  const token = "a-private-pairing-token-12345";
  assert.deepEqual(resolveLanAuthRuntime(exposed, { DS_LAN_TOKEN: token }), {
    required: true,
    token,
  });
});

test("server binding rejects ambiguous hosts and malformed ports", () => {
  for (const host of [
    " http://localhost",
    "http://localhost",
    "localhost:8787",
    "local host",
    "-invalid.local",
  ]) {
    assert.throws(() => resolveServerBinding({ HOST: host }), /HOST/u);
  }
  for (const port of ["0", "65536", "8787x", "8.5", " 8787"] ) {
    assert.throws(() => resolveServerBinding({ PORT: port }), /PORT/u);
  }
});

test("configured Pikafish paths are resolved from the project root", () => {
  const projectRoot = resolve("fixture-project");
  const runtime = resolvePikafishRuntime({
    projectRoot,
    configuredPath: "private-engines/pikafish-custom",
    configuredWorkingDirectory: "private-engines",
    platform: "linux",
    architecture: "x64",
  });
  assert.deepEqual(runtime, {
    executablePath: resolve(projectRoot, "private-engines/pikafish-custom"),
    workingDirectory: resolve(projectRoot, "private-engines"),
    source: "configured",
  });
});

test("Pikafish defaults are platform-aware and safely fall back to PATH", () => {
  const projectRoot = resolve("fixture-project");
  const mac = resolvePikafishRuntime({
    projectRoot,
    platform: "darwin",
    architecture: "arm64",
    pathExists: () => false,
  });
  const linux = resolvePikafishRuntime({
    projectRoot,
    platform: "linux",
    architecture: "x64",
    pathExists: (path) => /Linux[\\/]pikafish-avx2$/u.test(path),
  });
  const android = resolvePikafishRuntime({
    projectRoot,
    platform: "android",
    architecture: "arm64",
    pathExists: () => false,
  });

  assert.equal(mac.executablePath, "pikafish");
  assert.equal(mac.source, "path");
  assert.equal(android.executablePath, "pikafish");
  assert.equal(android.source, "path");
  assert.equal(linux.source, "bundled");
  assert.match(linux.executablePath, /Linux[\\/]pikafish-avx2$/u);
  assert.doesNotMatch(mac.executablePath, /\.exe$/u);
  assert.doesNotMatch(android.executablePath, /\.exe$/u);
});
