import { createRequire } from "node:module";

import { XiangqiGame } from "@ds-companion/game-core";

const require = createRequire(import.meta.url);

interface FairyStockfishEngine {
  addMessageListener(listener: (line: unknown) => void): void;
  removeMessageListener?(listener: (line: unknown) => void): void;
  postMessage(command: string): void;
  terminate(): void;
}

type FairyStockfishFactory = (
  module?: Record<string, unknown>,
) => Promise<FairyStockfishEngine>;

interface PendingCommand {
  readonly lines: string[];
  readonly done: (line: string) => boolean;
  readonly resolve: (lines: string[]) => void;
  readonly reject: (error: Error) => void;
  readonly timer: ReturnType<typeof setTimeout>;
}

interface SearchScore {
  score: number;
  mate: number | null;
}

export interface FairyStockfishEvaluation {
  evaluationDelta: number;
  tags: string[];
}

export interface FairyStockfishEvaluationOptions {
  /** Search depth. Kept deliberately shallow because this is a risk assessor. */
  depth?: number;
  /** Optional hard node cap, useful on slower local machines. */
  nodes?: number;
  /** Timeout for each engine handshake or search command. */
  timeoutMs?: number;
}

export interface FairyStockfishEvaluatorOptions
  extends FairyStockfishEvaluationOptions {}

const DEFAULT_DEPTH = 3;
const DEFAULT_TIMEOUT_MS = 2_500;
const MAX_DEPTH = 8;
const MAX_NODES = 100_000;
const MATE_SCORE = 100_000;
const ICCS_MOVE = /^[a-i][0-9][a-i][0-9]$/;

class EngineTimeoutError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "EngineTimeoutError";
  }
}

function positiveInteger(
  value: number | undefined,
  fallback: number,
  maximum: number,
): number {
  if (value === undefined || !Number.isFinite(value)) {
    return fallback;
  }
  return Math.max(1, Math.min(maximum, Math.trunc(value)));
}

function withTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  label: string,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new EngineTimeoutError(`${label} timed out`)),
      timeoutMs,
    );
    timer.unref?.();
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

function instantiateFairyStockfish(): Promise<FairyStockfishEngine> {
  // Node 24 exposes fetch globally. This Emscripten build otherwise tries to
  // fetch its file: WASM URL, so force its synchronous loader selection while
  // requiring and invoking the factory, then restore the host global at once.
  const originalFetch = globalThis.fetch;
  const hadOwnFetch = Object.prototype.hasOwnProperty.call(globalThis, "fetch");
  Reflect.set(globalThis, "fetch", undefined);
  try {
    const factory = require(
      "fairy-stockfish-nnue.wasm/stockfish.js",
    ) as FairyStockfishFactory;
    return factory();
  } finally {
    if (hadOwnFetch) {
      Reflect.set(globalThis, "fetch", originalFetch);
    } else {
      Reflect.deleteProperty(globalThis, "fetch");
    }
  }
}

function parseScore(lines: readonly string[]): SearchScore | null {
  let parsed: SearchScore | null = null;
  for (const line of lines) {
    const match = /\bscore\s+(cp|mate)\s+(-?\d+)\b/u.exec(line);
    if (!match) {
      continue;
    }
    const raw = Number.parseInt(match[2] ?? "", 10);
    if (!Number.isFinite(raw)) {
      continue;
    }
    if (match[1] === "cp") {
      parsed = { score: raw, mate: null };
    } else {
      // Preserve mate ordering while mapping it to a finite centipawn-like
      // value. A shorter mate is better for the winning side.
      const distance = Math.min(999, Math.abs(raw));
      parsed = {
        score:
          raw >= 0
            ? MATE_SCORE - distance * 10
            : -MATE_SCORE + distance * 10,
        mate: raw,
      };
    }
  }
  return parsed;
}

function riskTags(
  best: SearchScore,
  forced: SearchScore,
  evaluationDelta: number,
): string[] {
  const tags = ["engine-evaluated"];

  if (evaluationDelta >= -12) {
    tags.push("engine-optimal", "good-move");
  } else if (evaluationDelta <= -350) {
    tags.push("blunder", "catastrophic-risk");
  } else if (evaluationDelta <= -180) {
    tags.push("mistake", "high-risk");
  } else if (evaluationDelta <= -70) {
    tags.push("inaccuracy", "risky");
  } else {
    tags.push("sound-move");
  }

  if (
    best.mate !== null &&
    best.mate > 0 &&
    (forced.mate === null || forced.mate <= 0)
  ) {
    tags.push("missed-forced-mate");
  }
  if (forced.mate !== null && forced.mate < 0 && best.mate === null) {
    tags.push("allows-forced-mate", "catastrophic-risk");
  }

  return [...new Set(tags)];
}

function iccsToFairyUci(move: string): string {
  // The app uses the common ICCS 0–9 rank range. Fairy-Stockfish's Xiangqi
  // UCI protocol numbers the same ranks 1–10.
  return `${move[0]}${Number(move[1]) + 1}${move[2]}${Number(move[3]) + 1}`;
}

/**
 * A shallow, serialized Fairy-Stockfish evaluator.
 *
 * It never exposes or consumes the engine's chosen best move. The unrestricted
 * search establishes a score baseline; a second `searchmoves` search scores
 * only the already-selected move.
 */
export class FairyStockfishEvaluator {
  readonly #defaults: Required<
    Pick<FairyStockfishEvaluationOptions, "depth" | "timeoutMs">
  > &
    Pick<FairyStockfishEvaluationOptions, "nodes">;

  #enginePromise: Promise<FairyStockfishEngine> | null = null;
  #pending: PendingCommand | null = null;
  #tail: Promise<void> = Promise.resolve();
  #closed = false;

  readonly #listener = (message: unknown): void => {
    for (const line of String(message).split(/\r?\n/u)) {
      const pending = this.#pending;
      if (!pending) {
        continue;
      }
      pending.lines.push(line);
      if (!pending.done(line)) {
        continue;
      }
      clearTimeout(pending.timer);
      this.#pending = null;
      pending.resolve(pending.lines);
    }
  };

  constructor(options: FairyStockfishEvaluatorOptions = {}) {
    this.#defaults = {
      depth: positiveInteger(options.depth, DEFAULT_DEPTH, MAX_DEPTH),
      timeoutMs: positiveInteger(
        options.timeoutMs,
        DEFAULT_TIMEOUT_MS,
        60_000,
      ),
      ...(options.nodes === undefined
        ? { nodes: undefined }
        : { nodes: positiveInteger(options.nodes, 1, MAX_NODES) }),
    };
  }

  evaluateMove(
    beforeFen: string,
    move: string,
    options: FairyStockfishEvaluationOptions = {},
  ): Promise<FairyStockfishEvaluation | null> {
    if (this.#closed || !this.#validInput(beforeFen, move)) {
      return Promise.resolve(null);
    }

    const task = this.#tail.then(
      () => this.#evaluate(beforeFen, move, options),
      () => this.#evaluate(beforeFen, move, options),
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
    const closing = this.#tail.then(
      () => this.#resetEngine(),
      () => this.#resetEngine(),
    );
    this.#tail = closing.then(
      () => undefined,
      () => undefined,
    );
    await closing;
  }

  async #evaluate(
    beforeFen: string,
    move: string,
    options: FairyStockfishEvaluationOptions,
  ): Promise<FairyStockfishEvaluation | null> {
    if (this.#closed) {
      return null;
    }

    const depth = positiveInteger(
      options.depth,
      this.#defaults.depth,
      MAX_DEPTH,
    );
    const timeoutMs = positiveInteger(
      options.timeoutMs,
      this.#defaults.timeoutMs,
      60_000,
    );
    const requestedNodes = options.nodes ?? this.#defaults.nodes;
    const nodes =
      requestedNodes === undefined
        ? undefined
        : positiveInteger(requestedNodes, 1, MAX_NODES);

    try {
      const engine = await this.#getEngine(timeoutMs);
      const best = await this.#search(
        engine,
        beforeFen,
        { depth, nodes },
        timeoutMs,
      );
      const forced = await this.#search(
        engine,
        beforeFen,
        { depth, nodes, move },
        timeoutMs,
      );
      if (!best || !forced) {
        return null;
      }

      // An unrestricted search includes the forced move, so shallow-search
      // noise must never turn a move loss into a positive "bonus".
      const evaluationDelta = Math.min(0, forced.score - best.score);
      return {
        evaluationDelta,
        tags: riskTags(best, forced, evaluationDelta),
      };
    } catch {
      await this.#resetEngine();
      return null;
    }
  }

  async #getEngine(timeoutMs: number): Promise<FairyStockfishEngine> {
    const loading = this.#enginePromise ?? this.#initializeEngine(timeoutMs);
    this.#enginePromise = loading;
    try {
      return await loading;
    } catch (error) {
      if (this.#enginePromise === loading) {
        this.#enginePromise = null;
      }
      throw error;
    }
  }

  async #initializeEngine(timeoutMs: number): Promise<FairyStockfishEngine> {
    const ready = instantiateFairyStockfish();
    let engine: FairyStockfishEngine;
    try {
      engine = await withTimeout(ready, timeoutMs, "Fairy-Stockfish startup");
    } catch (error) {
      void ready.then((lateEngine) => lateEngine.terminate()).catch(() => {});
      throw error;
    }

    engine.addMessageListener(this.#listener);
    try {
      await this.#command(engine, "uci", (line) => line === "uciok", timeoutMs);
      engine.postMessage("setoption name UCI_Variant value xiangqi");
      engine.postMessage("setoption name Threads value 1");
      engine.postMessage("setoption name Hash value 16");
      await this.#command(
        engine,
        "isready",
        (line) => line === "readyok",
        timeoutMs,
      );
      return engine;
    } catch (error) {
      engine.removeMessageListener?.(this.#listener);
      engine.terminate();
      throw error;
    }
  }

  async #search(
    engine: FairyStockfishEngine,
    fen: string,
    options: { depth: number; nodes?: number; move?: string },
    timeoutMs: number,
  ): Promise<SearchScore | null> {
    engine.postMessage(`position fen ${fen}`);
    const limit =
      options.nodes === undefined
        ? `depth ${options.depth}`
        : `depth ${options.depth} nodes ${options.nodes}`;
    const command = `go ${limit}${
      options.move === undefined
        ? ""
        : ` searchmoves ${iccsToFairyUci(options.move)}`
    }`;
    const lines = await this.#command(
      engine,
      command,
      (line) => line.startsWith("bestmove "),
      timeoutMs,
    );
    if (
      lines.some(
        (line) =>
          /^bestmove\s+(?:\(none\)|none|0000)(?:\s|$)/u.test(line) ||
          /\b(?:illegal|invalid|unknown move)\b/iu.test(line),
      )
    ) {
      return null;
    }
    return parseScore(lines);
  }

  #command(
    engine: FairyStockfishEngine,
    command: string,
    done: (line: string) => boolean,
    timeoutMs: number,
  ): Promise<string[]> {
    if (this.#pending) {
      return Promise.reject(new Error("Fairy-Stockfish command overlap"));
    }
    return new Promise<string[]>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.#pending?.timer === timer) {
          this.#pending = null;
        }
        reject(new EngineTimeoutError(`Fairy-Stockfish command timed out: ${command}`));
      }, timeoutMs);
      timer.unref?.();
      this.#pending = { lines: [], done, resolve, reject, timer };
      try {
        engine.postMessage(command);
      } catch (error) {
        clearTimeout(timer);
        this.#pending = null;
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  async #resetEngine(): Promise<void> {
    const pending = this.#pending;
    if (pending) {
      clearTimeout(pending.timer);
      this.#pending = null;
      pending.reject(new Error("Fairy-Stockfish engine stopped"));
    }

    const loading = this.#enginePromise;
    this.#enginePromise = null;
    if (!loading) {
      return;
    }
    try {
      const engine = await loading;
      engine.removeMessageListener?.(this.#listener);
      engine.terminate();
    } catch {
      // Engine creation failure is an expected graceful-degradation path.
    }
  }

  #validInput(beforeFen: string, move: string): boolean {
    const structurallyValid =
      beforeFen.length > 0 &&
      beforeFen.length <= 256 &&
      !/[\r\n\0]/u.test(beforeFen) &&
      beforeFen.trim().split(/\s+/u).length >= 2 &&
      ICCS_MOVE.test(move);
    if (!structurallyValid) {
      return false;
    }
    try {
      // Fairy-Stockfish silently ignores an illegal `searchmoves` restriction
      // in this build, so authoritative pre-validation is required to avoid
      // mistaking its unrestricted score for the requested move's score.
      return new XiangqiGame(beforeFen).isLegal(move);
    } catch {
      return false;
    }
  }
}

let sharedEvaluator: FairyStockfishEvaluator | undefined;

/** Returns the process-wide lazy evaluator used by the local server. */
export function getFairyStockfishEvaluator(): FairyStockfishEvaluator {
  sharedEvaluator ??= new FairyStockfishEvaluator();
  return sharedEvaluator;
}

/** Terminates the process-wide engine, if it has ever been started. */
export async function closeFairyStockfishEvaluator(): Promise<void> {
  const evaluator = sharedEvaluator;
  sharedEvaluator = undefined;
  await evaluator?.close();
}
