import {
  spawn as nodeSpawn,
  type ChildProcessWithoutNullStreams,
} from "node:child_process";

export interface PikafishPowerConfig {
  enabled: boolean;
  threads: number;
  hashMb: number;
  moveTimeMs: number;
  multiPv: number;
  guidePlies: number;
}

export interface PikafishGuidedLine {
  move: string;
  scoreCp?: number;
  mate?: number;
  pv: string[];
  rank: number;
}

export type PikafishGuideState =
  | "idle"
  | "starting"
  | "ready"
  | "searching"
  | "unavailable"
  | "closed";

export interface PikafishGuideStatus {
  state: PikafishGuideState;
  available: boolean;
  pid?: number;
  lastError?: string;
}

export interface PikafishSpawnOptions {
  cwd?: string;
  windowsHide: true;
}

export type PikafishSpawn = (
  executablePath: string,
  args: readonly string[],
  options: PikafishSpawnOptions,
) => ChildProcessWithoutNullStreams;

export interface PikafishGuideOptions {
  /** Native Pikafish executable. Defaults to PIKAFISH_PATH, then PATH lookup. */
  executablePath?: string;
  args?: readonly string[];
  cwd?: string;
  startupTimeoutMs?: number;
  /** Extra wall-clock allowance beyond the requested `go movetime`. */
  searchTimeoutPaddingMs?: number;
  spawn?: PikafishSpawn;
}

interface PendingCommand {
  lines: string[];
  done: (line: string) => boolean;
  resolve: (lines: string[]) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
  removeAbortListener: () => void;
}

interface NormalizedPowerConfig {
  threads: number;
  hashMb: number;
  moveTimeMs: number;
  multiPv: number;
  guidePlies: number;
}

interface ParsedLine extends PikafishGuidedLine {
  depth: number;
}

const UCI_MOVE = /^[a-i][0-9][a-i][0-9]$/u;
const DEFAULT_STARTUP_TIMEOUT_MS = 4_000;
const DEFAULT_SEARCH_PADDING_MS = 2_000;

class PikafishProcessError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PikafishProcessError";
  }
}

function boundedInteger(
  value: number,
  fallback: number,
  minimum: number,
  maximum: number,
): number {
  if (!Number.isFinite(value)) {
    return fallback;
  }
  return Math.max(minimum, Math.min(maximum, Math.trunc(value)));
}

function normalizeConfig(config: PikafishPowerConfig): NormalizedPowerConfig {
  return {
    threads: boundedInteger(config.threads, 1, 1, 128),
    hashMb: boundedInteger(config.hashMb, 64, 1, 65_536),
    moveTimeMs: boundedInteger(config.moveTimeMs, 300, 10, 60_000),
    multiPv: boundedInteger(config.multiPv, 3, 1, 16),
    guidePlies: boundedInteger(config.guidePlies, 6, 1, 64),
  };
}

function validFen(fen: string): boolean {
  return (
    fen.length > 0 &&
    fen.length <= 512 &&
    !/[\r\n\0]/u.test(fen) &&
    fen.trim().split(/\s+/u).length >= 2
  );
}

function toPikafishFen(fen: string): string {
  const fields = fen.trim().split(/\s+/u);
  const board = fields[0] ?? "";
  // game-core uses the unambiguous H/E piece letters for horse/elephant,
  // while native Pikafish follows the traditional UCI N/B FEN alphabet.
  // Pikafish 2026 can terminate on an H/E board, so translate only the board
  // field before it crosses the process boundary.
  fields[0] = board
    .replace(/H/gu, "N")
    .replace(/h/gu, "n")
    .replace(/E/gu, "B")
    .replace(/e/gu, "b");
  return fields.join(" ");
}

function asError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}

function defaultSpawn(
  executablePath: string,
  args: readonly string[],
  options: PikafishSpawnOptions,
): ChildProcessWithoutNullStreams {
  return nodeSpawn(executablePath, [...args], {
    cwd: options.cwd,
    windowsHide: options.windowsHide,
    stdio: "pipe",
  });
}

function parseGuidedLines(
  lines: readonly string[],
  multiPv: number,
  guidePlies: number,
): PikafishGuidedLine[] | null {
  const byDepth = new Map<number, Map<number, ParsedLine>>();

  for (const line of lines) {
    if (!line.startsWith("info ")) {
      continue;
    }

    const scoreMatch = /\bscore\s+(cp|mate)\s+(-?\d+)\b/u.exec(line);
    const pvMatch = /\bpv\s+(.+)$/u.exec(line);
    if (!scoreMatch || !pvMatch) {
      continue;
    }

    const rankMatch = /\bmultipv\s+(\d+)\b/u.exec(line);
    const depthMatch = /\bdepth\s+(\d+)\b/u.exec(line);
    const rank = Number.parseInt(rankMatch?.[1] ?? "1", 10);
    const depth = Number.parseInt(depthMatch?.[1] ?? "0", 10);
    const score = Number.parseInt(scoreMatch[2] ?? "", 10);
    if (
      !Number.isFinite(rank) ||
      rank < 1 ||
      rank > multiPv ||
      !Number.isFinite(score)
    ) {
      continue;
    }

    const pv: string[] = [];
    for (const token of (pvMatch[1] ?? "").trim().split(/\s+/u)) {
      if (!UCI_MOVE.test(token)) {
        break;
      }
      pv.push(token);
      if (pv.length >= guidePlies) {
        break;
      }
    }
    const move = pv[0];
    if (!move) {
      continue;
    }

    const depthGroup = byDepth.get(depth) ?? new Map<number, ParsedLine>();
    const previous = depthGroup.get(rank);
    if (previous && previous.depth > depth) {
      continue;
    }

    const parsed: ParsedLine = {
      move,
      pv,
      rank,
      depth,
      ...(scoreMatch[1] === "mate" ? { mate: score } : { scoreCp: score }),
    };
    depthGroup.set(rank, parsed);
    byDepth.set(depth, depthGroup);
  }

  const minimumCompleteLines = Math.min(2, multiPv);
  let deepestPartial: PikafishGuidedLine[] | null = null;
  for (const [, group] of [...byDepth.entries()].sort((a, b) => b[0] - a[0])) {
    const result: PikafishGuidedLine[] = [];
    const seenMoves = new Set<string>();
    for (const parsed of [...group.values()].sort((a, b) => a.rank - b.rank)) {
      if (seenMoves.has(parsed.move)) {
        continue;
      }
      seenMoves.add(parsed.move);
      const { depth: _depth, ...guidedLine } = parsed;
      result.push(guidedLine);
    }
    if (!deepestPartial && result.length > 0) {
      deepestPartial = result;
    }
    if (result.length >= minimumCompleteLines) {
      return result;
    }
  }
  return deepestPartial;
}

/**
 * Serialized adapter for a native Pikafish UCI process.
 *
 * `bestmove` is deliberately used only as an end-of-search marker. Callers get
 * bounded MultiPV guidance and remain responsible for choosing a legal move.
 */
export class PikafishGuide {
  readonly #executablePath: string;
  readonly #args: readonly string[];
  readonly #cwd: string | undefined;
  readonly #startupTimeoutMs: number;
  readonly #searchTimeoutPaddingMs: number;
  readonly #spawn: PikafishSpawn;

  #process: ChildProcessWithoutNullStreams | null = null;
  #pending: PendingCommand | null = null;
  #stdoutBuffer = "";
  #tail: Promise<void> = Promise.resolve();
  #closed = false;
  #state: PikafishGuideState = "idle";
  #lastError: string | undefined;

  constructor(options: PikafishGuideOptions | string = {}) {
    const normalizedOptions =
      typeof options === "string" ? { executablePath: options } : options;
    this.#executablePath =
      normalizedOptions.executablePath?.trim() ||
      process.env.PIKAFISH_PATH?.trim() ||
      (process.platform === "win32" ? "pikafish.exe" : "pikafish");
    this.#args = normalizedOptions.args ?? [];
    this.#cwd = normalizedOptions.cwd;
    this.#startupTimeoutMs = boundedInteger(
      normalizedOptions.startupTimeoutMs ?? DEFAULT_STARTUP_TIMEOUT_MS,
      DEFAULT_STARTUP_TIMEOUT_MS,
      10,
      60_000,
    );
    this.#searchTimeoutPaddingMs = boundedInteger(
      normalizedOptions.searchTimeoutPaddingMs ?? DEFAULT_SEARCH_PADDING_MS,
      DEFAULT_SEARCH_PADDING_MS,
      0,
      60_000,
    );
    this.#spawn = normalizedOptions.spawn ?? defaultSpawn;
  }

  get status(): PikafishGuideStatus {
    const pid = this.#process?.pid;
    return {
      state: this.#state,
      available: this.#state === "ready" || this.#state === "searching",
      ...(pid === undefined ? {} : { pid }),
      ...(this.#lastError === undefined
        ? {}
        : { lastError: this.#lastError }),
    };
  }

  analyze(
    fen: string,
    config: PikafishPowerConfig,
    signal?: AbortSignal,
  ): Promise<PikafishGuidedLine[] | null> {
    if (
      this.#closed ||
      !config.enabled ||
      !validFen(fen) ||
      signal?.aborted
    ) {
      return Promise.resolve(null);
    }

    const task = this.#tail.then(
      () => this.#analyze(fen, normalizeConfig(config), signal),
      () => this.#analyze(fen, normalizeConfig(config), signal),
    );
    this.#tail = task.then(
      () => undefined,
      () => undefined,
    );
    return task;
  }

  async close(): Promise<void> {
    if (this.#closed) {
      return;
    }
    this.#closed = true;
    this.#state = "closed";
    this.#resetProcess(new PikafishProcessError("Pikafish guide closed"));
    await this.#tail;
  }

  async #analyze(
    fen: string,
    config: NormalizedPowerConfig,
    signal?: AbortSignal,
  ): Promise<PikafishGuidedLine[] | null> {
    if (this.#closed || signal?.aborted) {
      return null;
    }

    try {
      const processHandle = await this.#ensureReady(signal);
      if (this.#closed || signal?.aborted) {
        throw new PikafishProcessError("Pikafish analysis aborted");
      }

      this.#write(processHandle, `setoption name Threads value ${config.threads}`);
      this.#write(processHandle, `setoption name Hash value ${config.hashMb}`);
      this.#write(processHandle, `setoption name MultiPV value ${config.multiPv}`);
      await this.#command(
        processHandle,
        "isready",
        (line) => line === "readyok",
        this.#startupTimeoutMs,
        signal,
      );

      this.#write(processHandle, `position fen ${toPikafishFen(fen)}`);
      this.#state = "searching";
      const searchLines = await this.#command(
        processHandle,
        `go movetime ${config.moveTimeMs}`,
        (line) => line.startsWith("bestmove "),
        config.moveTimeMs + this.#searchTimeoutPaddingMs,
        signal,
      );
      this.#state = "ready";
      this.#lastError = undefined;
      return parseGuidedLines(
        searchLines,
        config.multiPv,
        config.guidePlies,
      );
    } catch (error) {
      const normalizedError = asError(error);
      this.#lastError = normalizedError.message;
      this.#resetProcess(normalizedError);
      return null;
    }
  }

  async #ensureReady(
    signal?: AbortSignal,
  ): Promise<ChildProcessWithoutNullStreams> {
    const existing = this.#process;
    if (existing && this.#state === "ready") {
      return existing;
    }
    if (existing) {
      throw new PikafishProcessError("Pikafish process is not ready");
    }

    this.#state = "starting";
    this.#lastError = undefined;
    let processHandle: ChildProcessWithoutNullStreams;
    try {
      processHandle = this.#spawn(this.#executablePath, this.#args, {
        ...(this.#cwd === undefined ? {} : { cwd: this.#cwd }),
        windowsHide: true,
      });
    } catch (error) {
      throw asError(error);
    }
    this.#process = processHandle;
    this.#stdoutBuffer = "";
    processHandle.stdout.setEncoding("utf8");
    processHandle.stdout.on("data", (chunk: string | Buffer) => {
      this.#onStdout(processHandle, String(chunk));
    });
    processHandle.stderr.setEncoding("utf8");
    processHandle.stderr.on("data", (chunk: string | Buffer) => {
      if (this.#process !== processHandle) {
        return;
      }
      const message = String(chunk).trim();
      if (message) {
        this.#lastError = message.slice(-500);
      }
    });
    processHandle.on("error", (error) => {
      this.#onProcessFailure(processHandle, asError(error));
    });
    processHandle.on("exit", (code, exitSignal) => {
      this.#onProcessFailure(
        processHandle,
        new PikafishProcessError(
          `Pikafish exited (${code ?? exitSignal ?? "unknown"})`,
        ),
      );
    });

    try {
      await this.#command(
        processHandle,
        "uci",
        (line) => line === "uciok",
        this.#startupTimeoutMs,
        signal,
      );
      await this.#command(
        processHandle,
        "isready",
        (line) => line === "readyok",
        this.#startupTimeoutMs,
        signal,
      );
      this.#state = "ready";
      this.#lastError = undefined;
      return processHandle;
    } catch (error) {
      this.#resetProcess(asError(error));
      throw error;
    }
  }

  #command(
    processHandle: ChildProcessWithoutNullStreams,
    command: string,
    done: (line: string) => boolean,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<string[]> {
    if (this.#pending) {
      return Promise.reject(
        new PikafishProcessError("Pikafish UCI command overlap"),
      );
    }
    if (signal?.aborted) {
      return Promise.reject(new PikafishProcessError("Pikafish analysis aborted"));
    }

    return new Promise<string[]>((resolve, reject) => {
      let abortListener: (() => void) | undefined;
      const finish = (
        callback: (value: string[] | Error) => void,
        value: string[] | Error,
      ): void => {
        clearTimeout(timer);
        if (abortListener) {
          signal?.removeEventListener("abort", abortListener);
        }
        if (this.#pending?.timer === timer) {
          this.#pending = null;
        }
        callback(value);
      };
      const timer = setTimeout(() => {
        finish(
          (error) => reject(error as Error),
          new PikafishProcessError(`Pikafish command timed out: ${command}`),
        );
      }, timeoutMs);
      timer.unref?.();

      abortListener = () => {
        finish(
          (error) => reject(error as Error),
          new PikafishProcessError("Pikafish analysis aborted"),
        );
      };
      signal?.addEventListener("abort", abortListener, { once: true });

      this.#pending = {
        lines: [],
        done,
        resolve: (lines) => finish((value) => resolve(value as string[]), lines),
        reject: (error) => finish((value) => reject(value as Error), error),
        timer,
        removeAbortListener: () => {
          if (abortListener) {
            signal?.removeEventListener("abort", abortListener);
          }
        },
      };
      try {
        this.#write(processHandle, command);
      } catch (error) {
        this.#pending.reject(asError(error));
      }
    });
  }

  #write(processHandle: ChildProcessWithoutNullStreams, command: string): void {
    if (this.#process !== processHandle || !processHandle.stdin.writable) {
      throw new PikafishProcessError("Pikafish stdin is unavailable");
    }
    processHandle.stdin.write(`${command}\n`);
  }

  #onStdout(
    processHandle: ChildProcessWithoutNullStreams,
    chunk: string,
  ): void {
    if (this.#process !== processHandle) {
      return;
    }
    this.#stdoutBuffer += chunk;
    const parts = this.#stdoutBuffer.split(/\r?\n/u);
    this.#stdoutBuffer = parts.pop() ?? "";
    for (const rawLine of parts) {
      const line = rawLine.trim();
      const pending = this.#pending;
      if (!pending) {
        continue;
      }
      pending.lines.push(line);
      if (pending.done(line)) {
        pending.resolve(pending.lines);
      }
    }
  }

  #onProcessFailure(
    processHandle: ChildProcessWithoutNullStreams,
    error: Error,
  ): void {
    if (this.#process !== processHandle) {
      return;
    }
    this.#lastError = error.message;
    this.#resetProcess(error);
  }

  #resetProcess(error: Error): void {
    const pending = this.#pending;
    if (pending) {
      pending.removeAbortListener();
      pending.reject(error);
    }

    const processHandle = this.#process;
    this.#process = null;
    this.#stdoutBuffer = "";
    if (processHandle && processHandle.exitCode === null && !processHandle.killed) {
      processHandle.kill();
    }
    this.#state = this.#closed ? "closed" : "unavailable";
  }
}
