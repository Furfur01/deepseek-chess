import {
  spawn as nodeSpawn,
  type ChildProcessWithoutNullStreams,
} from "node:child_process";
import { setPriority as nodeSetPriority } from "node:os";

import type {
  PikafishExactLine,
  PikafishReplayAnalysisRequest,
  PikafishReplayAnalysisSnapshot,
  PikafishWdl,
} from "./types.ts";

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
  /** Optional OS priority applied to the spawned engine process. */
  processPriority?: number;
  setProcessPriority?: (pid: number, priority: number) => void;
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

interface ParsedExactLine extends PikafishExactLine {
  pv: string[];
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

function parseExactInfoLine(
  line: string,
  guidePlies: number,
): ParsedExactLine | null {
  if (!line.startsWith("info ") || /\b(?:lowerbound|upperbound)\b/u.test(line)) {
    return null;
  }
  const depthMatch = /\bdepth\s+(\d+)\b/u.exec(line);
  const rankMatch = /\bmultipv\s+(\d+)\b/u.exec(line);
  const scoreMatch = /\bscore\s+(cp|mate)\s+(-?\d+)\b/u.exec(line);
  const wdlMatch = /\bwdl\s+(\d+)\s+(\d+)\s+(\d+)\b/u.exec(line);
  const pvMatch = /\bpv\s+(.+)$/u.exec(line);
  if (!depthMatch || !scoreMatch || !wdlMatch || !pvMatch) return null;

  const depth = Number.parseInt(depthMatch[1] ?? "", 10);
  const rank = Number.parseInt(rankMatch?.[1] ?? "1", 10);
  const score = Number.parseInt(scoreMatch[2] ?? "", 10);
  const wdl: PikafishWdl = {
    win: Number.parseInt(wdlMatch[1] ?? "", 10),
    draw: Number.parseInt(wdlMatch[2] ?? "", 10),
    loss: Number.parseInt(wdlMatch[3] ?? "", 10),
  };
  if (
    !Number.isInteger(depth) ||
    depth < 1 ||
    !Number.isInteger(rank) ||
    rank < 1 ||
    !Number.isFinite(score) ||
    !Object.values(wdl).every((value) => Number.isInteger(value) && value >= 0) ||
    wdl.win + wdl.draw + wdl.loss <= 0
  ) {
    return null;
  }

  const pv: string[] = [];
  for (const token of (pvMatch[1] ?? "").trim().split(/\s+/u)) {
    if (!UCI_MOVE.test(token)) break;
    pv.push(token);
    if (pv.length >= guidePlies) break;
  }
  const move = pv[0];
  if (!move) return null;

  const optionalInteger = (pattern: RegExp): number | undefined => {
    const value = Number.parseInt(pattern.exec(line)?.[1] ?? "", 10);
    return Number.isInteger(value) && value >= 0 ? value : undefined;
  };
  const seldepth = optionalInteger(/\bseldepth\s+(\d+)\b/u);
  const nodes = optionalInteger(/\bnodes\s+(\d+)\b/u);
  const timeMs = optionalInteger(/\btime\s+(\d+)\b/u);
  return {
    move,
    rank,
    depth,
    wdl,
    pv,
    ...(seldepth === undefined ? {} : { seldepth }),
    ...(nodes === undefined ? {} : { nodes }),
    ...(timeMs === undefined ? {} : { timeMs }),
    ...(scoreMatch[1] === "mate" ? { mate: score } : { scoreCp: score }),
  };
}

function parseExactSnapshot(
  output: readonly string[],
  multiPv: number,
  guidePlies: number,
): PikafishReplayAnalysisSnapshot | null {
  let maximumObservedRank = 0;
  for (const line of output) {
    if (!line.startsWith("info ")) continue;
    const observedRank = Number.parseInt(
      /\bmultipv\s+(\d+)\b/u.exec(line)?.[1] ?? "1",
      10,
    );
    if (
      Number.isInteger(observedRank) &&
      observedRank >= 1 &&
      observedRank <= multiPv
    ) {
      maximumObservedRank = Math.max(maximumObservedRank, observedRank);
    }
  }
  if (maximumObservedRank < 1) return null;

  // MultiPV is emitted as rank 1..N batches. Keeping batch boundaries avoids
  // combining an old rank-1 score with a reused lower-depth rank-N line from a
  // partially completed final iteration.
  const completed: ParsedExactLine[][] = [];
  let current: ParsedExactLine[] = [];
  let currentDepth = -1;
  for (const outputLine of output) {
    if (!outputLine.startsWith("info ")) continue;
    const rank = Number.parseInt(
      /\bmultipv\s+(\d+)\b/u.exec(outputLine)?.[1] ?? "1",
      10,
    );
    if (!Number.isInteger(rank) || rank < 1 || rank > maximumObservedRank) {
      continue;
    }
    const parsed = parseExactInfoLine(outputLine, guidePlies);
    if (rank === 1) {
      current = parsed?.rank === 1 ? [parsed] : [];
      currentDepth = parsed?.depth ?? -1;
    } else if (
      parsed &&
      current.length === rank - 1 &&
      parsed.rank === rank &&
      parsed.depth === currentDepth
    ) {
      current.push(parsed);
    } else {
      current = [];
      currentDepth = -1;
    }
    if (current.length === maximumObservedRank) {
      completed.push([...current]);
      current = [];
      currentDepth = -1;
    }
  }
  const lines = completed.reduce<ParsedExactLine[] | null>(
    (best, candidate) =>
      !best || (candidate[0]?.depth ?? -1) >= (best[0]?.depth ?? -1)
        ? candidate
        : best,
    null,
  );
  const primary = lines?.[0];
  if (!lines || !primary) return null;
  return {
    depth: primary.depth,
    lines,
    ...(primary.seldepth === undefined ? {} : { seldepth: primary.seldepth }),
    ...(primary.nodes === undefined ? {} : { nodes: primary.nodes }),
    ...(primary.timeMs === undefined ? {} : { timeMs: primary.timeMs }),
  };
}

function parseExactPlayedLine(
  output: readonly string[],
  depth: number,
  playedMove: string,
  guidePlies: number,
): PikafishExactLine | null {
  let result: ParsedExactLine | null = null;
  for (const line of output) {
    const parsed = parseExactInfoLine(line, guidePlies);
    if (parsed?.depth === depth && parsed.move === playedMove) {
      result = parsed;
    }
  }
  return result;
}

function validReplayRequest(input: PikafishReplayAnalysisRequest): boolean {
  return (
    validFen(input.fen) &&
    validFen(input.initialFen) &&
    input.moves.length <= 1_000 &&
    input.moves.every((move) => UCI_MOVE.test(move)) &&
    (input.playedMove === undefined || UCI_MOVE.test(input.playedMove))
  );
}

function replayPositionCommand(input: PikafishReplayAnalysisRequest): string {
  return `position fen ${toPikafishFen(input.initialFen)}${
    input.moves.length > 0 ? ` moves ${input.moves.join(" ")}` : ""
  }`;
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
  readonly #processPriority: number | undefined;
  readonly #setProcessPriority: (pid: number, priority: number) => void;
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
    this.#processPriority = Number.isFinite(normalizedOptions.processPriority)
      ? Math.trunc(normalizedOptions.processPriority as number)
      : undefined;
    this.#setProcessPriority =
      normalizedOptions.setProcessPriority ?? nodeSetPriority;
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

  analyzeReplayFrame(
    input: PikafishReplayAnalysisRequest,
    config: PikafishPowerConfig,
    signal?: AbortSignal,
  ): Promise<PikafishReplayAnalysisSnapshot | null> {
    if (
      this.#closed ||
      !config.enabled ||
      !validReplayRequest(input) ||
      signal?.aborted
    ) {
      return Promise.resolve(null);
    }
    const task = this.#tail.then(
      () => this.#analyzeReplayFrame(input, normalizeConfig(config), signal),
      () => this.#analyzeReplayFrame(input, normalizeConfig(config), signal),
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

  async #analyzeReplayFrame(
    input: PikafishReplayAnalysisRequest,
    config: NormalizedPowerConfig,
    signal?: AbortSignal,
  ): Promise<PikafishReplayAnalysisSnapshot | null> {
    if (this.#closed || signal?.aborted) return null;

    try {
      const processHandle = await this.#ensureReady(signal);
      if (this.#closed || signal?.aborted) {
        throw new PikafishProcessError("Pikafish analysis aborted");
      }
      this.#write(processHandle, `setoption name Threads value ${config.threads}`);
      this.#write(processHandle, `setoption name Hash value ${config.hashMb}`);
      this.#write(processHandle, `setoption name MultiPV value ${config.multiPv}`);
      this.#write(processHandle, "setoption name UCI_ShowWDL value true");
      await this.#command(
        processHandle,
        "isready",
        (line) => line === "readyok",
        this.#startupTimeoutMs,
        signal,
      );

      const positionCommand = replayPositionCommand(input);
      this.#write(processHandle, positionCommand);
      this.#state = "searching";
      const rootOutput = await this.#command(
        processHandle,
        `go movetime ${config.moveTimeMs}`,
        (line) => line.startsWith("bestmove "),
        config.moveTimeMs + this.#searchTimeoutPaddingMs,
        signal,
      );
      const snapshot = parseExactSnapshot(
        rootOutput,
        config.multiPv,
        config.guidePlies,
      );
      if (!snapshot) {
        this.#state = "ready";
        return null;
      }

      const playedMove = input.playedMove;
      if (!playedMove) {
        this.#state = "ready";
        this.#lastError = undefined;
        return snapshot;
      }
      const rootPlayed = snapshot.lines.find((line) => line.move === playedMove);
      if (rootPlayed) {
        this.#state = "ready";
        this.#lastError = undefined;
        return { ...snapshot, playedLine: rootPlayed };
      }

      this.#write(processHandle, "setoption name MultiPV value 1");
      await this.#command(
        processHandle,
        "isready",
        (line) => line === "readyok",
        this.#startupTimeoutMs,
        signal,
      );
      this.#write(processHandle, positionCommand);
      const playedOutput = await this.#command(
        processHandle,
        `go depth ${snapshot.depth} searchmoves ${playedMove}`,
        (line) => line.startsWith("bestmove "),
        Math.max(
          5_000,
          config.moveTimeMs * 4 + this.#searchTimeoutPaddingMs,
        ),
        signal,
      );
      const playedLine = parseExactPlayedLine(
        playedOutput,
        snapshot.depth,
        playedMove,
        config.guidePlies,
      );
      this.#state = "ready";
      this.#lastError = undefined;
      return playedLine ? { ...snapshot, playedLine } : snapshot;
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
    if (
      this.#processPriority !== undefined &&
      processHandle.pid !== undefined
    ) {
      try {
        this.#setProcessPriority(processHandle.pid, this.#processPriority);
      } catch {
        // Priority is a best-effort safeguard; lack of OS permission must not
        // make an otherwise healthy local engine unavailable.
      }
    }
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
