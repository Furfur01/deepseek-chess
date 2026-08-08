import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as sleep } from "node:timers/promises";

import {
  PikafishGuide,
  type PikafishPowerConfig,
} from "../src/pikafish.ts";

const FEN =
  "rnbakabnr/9/1c5c1/p1p1p1p1p/9/9/P1P1P1P1P/1C5C1/9/RNBAKABNR w - - 0 1";
const CORE_FEN =
  "rheakaehr/9/1c5c1/p1p1p1p1p/9/9/P1P1P1P1P/1C5C1/9/RHEAKAEHR w - - 0 1";

const CONFIG: PikafishPowerConfig = {
  enabled: true,
  threads: 2,
  hashMb: 96,
  moveTimeMs: 30,
  multiPv: 2,
  guidePlies: 2,
};

interface FakeEngine {
  directory: string;
  script: string;
  log: string;
}

async function createFakeEngine(mode: "normal" | "exit" | "hang"): Promise<FakeEngine> {
  const directory = await mkdtemp(join(tmpdir(), "pikafish-guide-"));
  const script = join(directory, "fake-engine.mjs");
  const log = join(directory, "commands.log");
  await writeFile(
    script,
    `
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";

const log = process.argv[2];
const mode = process.argv[3];
appendFileSync(log, "START " + process.pid + "\\n");
let searching = false;

const input = createInterface({ input: process.stdin });
input.on("line", (line) => {
  appendFileSync(log, (searching ? "OVERLAP " : "CMD ") + line + "\\n");
  if (line === "uci") {
    process.stdout.write("id name Fake Pikafish\\nuciok\\n");
  } else if (line === "isready") {
    process.stdout.write("readyok\\n");
  } else if (line.startsWith("go ")) {
    if (mode === "exit") {
      process.exit(7);
    }
    if (mode === "hang") {
      return;
    }
    searching = true;
    setTimeout(() => {
      process.stdout.write("info depth 3 multipv 1 score mate 5 pv h2e2 h9g7 e2e6\\n");
      process.stdout.write("info depth 3 multipv 2 score cp 14 pv b2b9 a9b9 b0c2\\n");
      process.stdout.write("info depth 6 multipv 1 score mate 3 pv h2e2 h9g7 e2e6\\n");
      process.stdout.write("info depth 6 multipv 2 score cp 12 pv b2b9 a9b9 b0c2\\n");
      process.stdout.write("bestmove a0a1\\n");
      searching = false;
    }, 15);
  }
});
`,
    "utf8",
  );
  return { directory, script, log };
}

test("persistent Pikafish process returns bounded MultiPV guidance, never bestmove", async (t) => {
  const fake = await createFakeEngine("normal");
  const guide = new PikafishGuide({
    executablePath: process.execPath,
    args: [fake.script, fake.log, "normal"],
    startupTimeoutMs: 500,
    searchTimeoutPaddingMs: 100,
  });
  t.after(async () => {
    await guide.close();
    await rm(fake.directory, { recursive: true, force: true });
  });

  const [first, second] = await Promise.all([
    guide.analyze(FEN, CONFIG),
    guide.analyze(CORE_FEN, CONFIG),
  ]);

  assert.deepEqual(first, [
    { move: "h2e2", mate: 3, pv: ["h2e2", "h9g7"], rank: 1 },
    { move: "b2b9", scoreCp: 12, pv: ["b2b9", "a9b9"], rank: 2 },
  ]);
  assert.deepEqual(second, first);
  assert.equal(first?.some((line) => line.move === "a0a1"), false);
  assert.equal(guide.status.state, "ready");
  assert.equal(guide.status.available, true);

  const commands = await readFile(fake.log, "utf8");
  assert.equal(commands.match(/^START /gmu)?.length, 1, "one process is reused");
  assert.equal(commands.match(/^CMD uci$/gmu)?.length, 1);
  assert.equal(commands.match(/^CMD go movetime 30$/gmu)?.length, 2);
  assert.match(commands, /^CMD setoption name Threads value 2$/mu);
  assert.match(commands, /^CMD setoption name Hash value 96$/mu);
  assert.match(commands, /^CMD setoption name MultiPV value 2$/mu);
  assert.equal(
    commands.match(
      /^CMD position fen rnbakabnr\/9\/1c5c1\/p1p1p1p1p\/9\/9\/P1P1P1P1P\/1C5C1\/9\/RNBAKABNR w - - 0 1$/gmu,
    )?.length,
    2,
  );
  assert.doesNotMatch(commands, /^CMD position fen rheakaehr/mu);
  assert.doesNotMatch(commands, /^OVERLAP /mu, "search requests are serialized");
});

test("disabled and structurally invalid analyses do not spawn Pikafish", async () => {
  let spawnCalls = 0;
  const guide = new PikafishGuide({
    spawn: () => {
      spawnCalls += 1;
      throw new Error("must not spawn");
    },
  });

  assert.equal(
    await guide.analyze(FEN, { ...CONFIG, enabled: false }),
    null,
  );
  assert.equal(await guide.analyze("bad\nfen", CONFIG), null);
  assert.equal(spawnCalls, 0);
  assert.equal(guide.status.state, "idle");
  await guide.close();
  assert.equal(guide.status.state, "closed");
});

test("process exit and timeout degrade to null without leaking child processes", async (t) => {
  const exiting = await createFakeEngine("exit");
  const hanging = await createFakeEngine("hang");
  const exitGuide = new PikafishGuide({
    executablePath: process.execPath,
    args: [exiting.script, exiting.log, "exit"],
    startupTimeoutMs: 500,
    searchTimeoutPaddingMs: 20,
  });
  const hangGuide = new PikafishGuide({
    executablePath: process.execPath,
    args: [hanging.script, hanging.log, "hang"],
    startupTimeoutMs: 500,
    searchTimeoutPaddingMs: 20,
  });
  t.after(async () => {
    await Promise.all([exitGuide.close(), hangGuide.close()]);
    await Promise.all([
      rm(exiting.directory, { recursive: true, force: true }),
      rm(hanging.directory, { recursive: true, force: true }),
    ]);
  });

  assert.equal(await exitGuide.analyze(FEN, CONFIG), null);
  assert.equal(exitGuide.status.state, "unavailable");
  assert.match(exitGuide.status.lastError ?? "", /exited/u);

  assert.equal(await hangGuide.analyze(FEN, CONFIG), null);
  assert.equal(hangGuide.status.state, "unavailable");
  assert.match(hangGuide.status.lastError ?? "", /timed out/u);
});

test("AbortSignal cancels an active search and a later request can restart", async (t) => {
  const hanging = await createFakeEngine("hang");
  const normal = await createFakeEngine("normal");
  let spawnCount = 0;
  const guide = new PikafishGuide({
    executablePath: process.execPath,
    args: [hanging.script, hanging.log, "hang"],
    startupTimeoutMs: 500,
    searchTimeoutPaddingMs: 500,
    spawn: (executablePath, args, options) => {
      spawnCount += 1;
      const selectedArgs =
        spawnCount === 1 ? args : [normal.script, normal.log, "normal"];
      return (awaitSpawn(executablePath, selectedArgs, options));
    },
  });
  t.after(async () => {
    await guide.close();
    await Promise.all([
      rm(hanging.directory, { recursive: true, force: true }),
      rm(normal.directory, { recursive: true, force: true }),
    ]);
  });

  const controller = new AbortController();
  const pending = guide.analyze(FEN, CONFIG, controller.signal);
  await waitForLog(hanging.log, /^CMD go movetime 30$/mu);
  controller.abort();
  assert.equal(await pending, null);
  assert.equal(guide.status.state, "unavailable");

  const recovered = await guide.analyze(FEN, CONFIG);
  assert.equal(recovered?.[0]?.move, "h2e2");
  assert.equal(spawnCount, 2);
});

function awaitSpawn(
  executablePath: string,
  args: readonly string[],
  options: { cwd?: string; windowsHide: true },
) {
  // Keep the injected spawn observable while exercising the real child process.
  return spawn(executablePath, [...args], {
    cwd: options.cwd,
    windowsHide: options.windowsHide,
    stdio: "pipe",
  });
}

async function waitForLog(log: string, pattern: RegExp): Promise<void> {
  const deadline = Date.now() + 1_000;
  while (Date.now() < deadline) {
    const content = await readFile(log, "utf8").catch(() => "");
    if (pattern.test(content)) {
      return;
    }
    await sleep(5);
  }
  assert.fail(`fake engine log did not match ${pattern}`);
}
