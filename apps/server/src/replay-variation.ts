import { createHash } from "node:crypto";

import { CompanionDatabase } from "./database.ts";
import { resolveReplayPower } from "./replay-power.ts";
import type {
  Color,
  CorePosition,
  GameCorePort,
  PersistedGame,
  PersistedMove,
  PikafishConfig,
  PikafishExactLine,
  PikafishGuidePort,
  PikafishReplayAnalysisSnapshot,
  PikafishWdl,
  ReplayAnalysisLine,
  ReplayAnalysisScore,
  ReplayAnalysisWdl,
  ReplayPowerProfile,
  ReplayVariationHint,
  ReplayVariationMove,
  ReplayVariationPosition,
} from "./types.ts";

export const MAX_REPLAY_VARIATION_PLIES = 128;
const MAX_HINT_CACHE_ENTRIES = 64;
const ICCS_MOVE = /^[a-i][0-9][a-i][0-9]$/u;

export class ReplayVariationError extends Error {
  readonly statusCode: number;
  readonly code: string;

  constructor(statusCode: number, code: string, message: string) {
    super(message);
    this.name = "ReplayVariationError";
    this.statusCode = statusCode;
    this.code = code;
  }
}

interface CapturedVariation {
  game: PersistedGame;
  mainlineSignature: string;
  initialFen: string;
  moveHistory: string[];
  position: CorePosition;
  response: ReplayVariationPosition;
}

function mainlineSignature(
  game: PersistedGame,
  moves: readonly PersistedMove[],
): string {
  return JSON.stringify([
    game.boardVersion,
    game.status,
    game.initialFen,
    game.fen,
    moves.map((move) => [
      move.id,
      move.boardVersion,
      move.iccs,
      move.beforeFen,
      move.afterFen,
    ]),
  ]);
}

function powerSignature(config: PikafishConfig): string {
  return JSON.stringify([
    config.enabled,
    config.threads,
    config.hashMb,
    config.moveTimeMs,
    config.multiPv,
    config.guidePlies,
  ]);
}

function abortError(): DOMException {
  return new DOMException("Replay variation analysis was aborted", "AbortError");
}

function normalizedEngineScore(
  line: PikafishExactLine,
  turn: Color,
): ReplayAnalysisScore | null {
  const factor = turn === "red" ? 1 : -1;
  if (typeof line.mate === "number" && Number.isFinite(line.mate)) {
    const mate = Math.max(-10_000, Math.min(10_000, Math.trunc(line.mate)));
    return { mate: mate * factor };
  }
  if (typeof line.scoreCp === "number" && Number.isFinite(line.scoreCp)) {
    const cp = Math.max(-100_000, Math.min(100_000, Math.round(line.scoreCp)));
    return { cp: cp * factor };
  }
  return null;
}

function normalizedEngineWdl(
  wdl: PikafishWdl,
  turn: Color,
): ReplayAnalysisWdl | null {
  if (
    !wdl ||
    typeof wdl !== "object" ||
    ![wdl.win, wdl.draw, wdl.loss].every(
      (value) => Number.isInteger(value) && value >= 0,
    ) ||
    wdl.win + wdl.draw + wdl.loss <= 0
  ) {
    return null;
  }
  return turn === "red"
    ? { win: wdl.win, draw: wdl.draw, loss: wdl.loss }
    : { win: wdl.loss, draw: wdl.draw, loss: wdl.win };
}

function terminalScore(position: CorePosition): ReplayAnalysisScore | null {
  if (position.status.winner === "red") return { mate: 1 };
  if (position.status.winner === "black") return { mate: -1 };
  return null;
}

function terminalWdl(position: CorePosition): ReplayAnalysisWdl | null {
  if (position.status.winner === "red") {
    return { win: 1_000, draw: 0, loss: 0 };
  }
  if (position.status.winner === "black") {
    return { win: 0, draw: 0, loss: 1_000 };
  }
  if (position.status.state.includes("draw")) {
    return { win: 0, draw: 1_000, loss: 0 };
  }
  return null;
}

function cloneHint(hint: ReplayVariationHint): ReplayVariationHint {
  return structuredClone(hint);
}

export class ReplayVariationManager {
  readonly #database: CompanionDatabase;
  readonly #core: GameCorePort;
  readonly #guide: PikafishGuidePort | undefined;
  readonly #cache = new Map<string, ReplayVariationHint>();
  readonly #controllers = new Set<AbortController>();
  readonly #pending = new Set<Promise<ReplayVariationHint>>();
  #generation = 0;
  #closed = false;

  constructor(input: {
    database: CompanionDatabase;
    core: GameCorePort;
    guide?: PikafishGuidePort;
  }) {
    this.#database = input.database;
    this.#core = input.core;
    this.#guide = input.guide;
  }

  position(input: {
    gameId: string;
    rootFrameIndex: number;
    expectedBoardVersion: number;
    moves: readonly string[];
  }): ReplayVariationPosition {
    return structuredClone(this.#capture(input).response);
  }

  hint(input: {
    gameId: string;
    rootFrameIndex: number;
    expectedBoardVersion: number;
    moves: readonly string[];
    powerProfile: ReplayPowerProfile;
    signal?: AbortSignal;
  }): Promise<ReplayVariationHint> {
    const task = this.#hint(input);
    this.#pending.add(task);
    void task.finally(() => this.#pending.delete(task)).catch(() => undefined);
    return task;
  }

  async invalidateAll(): Promise<void> {
    this.#generation += 1;
    this.#cache.clear();
    for (const controller of this.#controllers) controller.abort();
    await Promise.allSettled([...this.#pending]);
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    await this.invalidateAll();
  }

  async #hint(input: {
    gameId: string;
    rootFrameIndex: number;
    expectedBoardVersion: number;
    moves: readonly string[];
    powerProfile: ReplayPowerProfile;
    signal?: AbortSignal;
  }): Promise<ReplayVariationHint> {
    if (this.#closed) {
      throw new ReplayVariationError(
        503,
        "REPLAY_VARIATION_CLOSED",
        "Replay variation analysis is closed",
      );
    }
    if (input.signal?.aborted) throw abortError();

    const generation = this.#generation;
    const captured = this.#capture(input);
    const power = resolveReplayPower(
      this.#database.getPikafishConfig(),
      input.powerProfile,
    );
    const base = {
      gameId: captured.game.id,
      rootFrameIndex: input.rootFrameIndex,
      mainlineBoardVersion: captured.game.boardVersion,
      positionKey: captured.response.positionKey,
      fen: captured.position.fen,
      turn: captured.position.turn,
      powerProfile: power.powerProfile,
      threadsUsed: power.threadsUsed,
      threadsAvailable: power.threadsAvailable,
    } as const;

    if (
      captured.position.legalMoves.length === 0 ||
      captured.position.status.state !== "active"
    ) {
      return {
        ...base,
        state: "terminal",
        depth: null,
        score: terminalScore(captured.position),
        wdl: terminalWdl(captured.position),
        lines: [],
      };
    }
    if (!power.config.enabled) {
      return {
        ...base,
        state: "degraded",
        depth: null,
        score: null,
        wdl: null,
        lines: [],
        reason: "PIKAFISH_DISABLED",
      };
    }
    if (!this.#guide?.analyzeReplayFrame) {
      return {
        ...base,
        state: "degraded",
        depth: null,
        score: null,
        wdl: null,
        lines: [],
        reason: "PIKAFISH_UNAVAILABLE",
      };
    }

    const cacheKey = `${captured.response.positionKey}|${power.powerProfile}|${powerSignature(power.config)}`;
    const cached = this.#cache.get(cacheKey);
    if (cached) {
      this.#cache.delete(cacheKey);
      this.#cache.set(cacheKey, cached);
      return cloneHint(cached);
    }

    const controller = new AbortController();
    const onAbort = (): void => controller.abort();
    input.signal?.addEventListener("abort", onAbort, { once: true });
    this.#controllers.add(controller);
    let exact: PikafishReplayAnalysisSnapshot | null = null;
    try {
      exact = await this.#guide.analyzeReplayFrame(
        {
          fen: captured.position.fen,
          initialFen: captured.initialFen,
          moves: [...captured.moveHistory],
        },
        power.config,
        controller.signal,
      );
    } catch {
      exact = null;
    } finally {
      input.signal?.removeEventListener("abort", onAbort);
      this.#controllers.delete(controller);
    }
    if (controller.signal.aborted || input.signal?.aborted) throw abortError();
    if (
      generation !== this.#generation ||
      !this.#isCurrent(captured, power.config, input.powerProfile)
    ) {
      throw new ReplayVariationError(
        409,
        "REPLAY_VARIATION_CHANGED",
        "The replay mainline or analysis settings changed while Pikafish was searching",
      );
    }
    if (!exact?.lines.length) {
      return {
        ...base,
        state: "degraded",
        depth: null,
        score: null,
        wdl: null,
        lines: [],
        reason: "PIKAFISH_UNAVAILABLE",
      };
    }

    const lines = this.#verifiedLines(captured, exact, power.config);
    const hint: ReplayVariationHint =
      lines.length === 0
        ? {
            ...base,
            state: "degraded",
            depth: null,
            score: null,
            wdl: null,
            lines: [],
            reason: "PIKAFISH_UNAVAILABLE",
          }
        : {
            ...base,
            state: "complete",
            depth: exact.depth,
            ...(exact.seldepth === undefined ? {} : { seldepth: exact.seldepth }),
            ...(exact.nodes === undefined ? {} : { nodes: exact.nodes }),
            ...(exact.timeMs === undefined ? {} : { timeMs: exact.timeMs }),
            score: lines[0]?.score ?? null,
            wdl: lines[0]?.wdl ?? null,
            lines,
          };
    if (hint.state === "complete") this.#remember(cacheKey, hint);
    return cloneHint(hint);
  }

  #capture(input: {
    gameId: string;
    rootFrameIndex: number;
    expectedBoardVersion: number;
    moves: readonly string[];
  }): CapturedVariation {
    if (input.moves.length > MAX_REPLAY_VARIATION_PLIES) {
      throw new ReplayVariationError(
        400,
        "REPLAY_VARIATION_TOO_LONG",
        `A replay variation may contain at most ${MAX_REPLAY_VARIATION_PLIES} moves`,
      );
    }
    const game = this.#database.getGame(input.gameId);
    if (!game) {
      throw new ReplayVariationError(404, "GAME_NOT_FOUND", "Game not found");
    }
    if (game.boardVersion !== input.expectedBoardVersion) {
      throw new ReplayVariationError(
        409,
        "BOARD_VERSION_CONFLICT",
        "The replay mainline changed; reload it before continuing the variation",
      );
    }
    const mainlineMoves = this.#database.listMoves(input.gameId);
    if (
      input.rootFrameIndex < 0 ||
      input.rootFrameIndex > mainlineMoves.length
    ) {
      throw new ReplayVariationError(
        422,
        "REPLAY_FRAME_OUT_OF_RANGE",
        `rootFrameIndex must be between 0 and ${mainlineMoves.length}`,
      );
    }

    const signature = mainlineSignature(game, mainlineMoves);
    const mainlineHistory: string[] = [];
    let mainlineFen = game.initialFen;
    let rootFen = game.initialFen;
    let rootHistory: string[] = [];
    try {
      for (let index = 0; index <= mainlineMoves.length; index += 1) {
        if (index === input.rootFrameIndex) {
          rootFen = mainlineFen;
          rootHistory = [...mainlineHistory];
        }
        const persisted = mainlineMoves[index];
        if (!persisted) break;
        if (persisted.beforeFen !== mainlineFen) throw new Error("FEN_MISMATCH");
        const moved = this.#core.applyMove(mainlineFen, persisted.iccs, {
          gameId: game.id,
          initialFen: game.initialFen,
          moveHistory: [...mainlineHistory],
        });
        if (moved.afterFen !== persisted.afterFen) throw new Error("MOVE_MISMATCH");
        mainlineHistory.push(persisted.iccs);
        mainlineFen = moved.fen;
      }
      if (mainlineFen !== game.fen) throw new Error("FINAL_FEN_MISMATCH");
    } catch {
      throw new ReplayVariationError(
        409,
        "REPLAY_MAINLINE_INVALID",
        "The saved replay mainline could not be verified",
      );
    }

    let fen = rootFen;
    const moveHistory = [...rootHistory];
    const variationMoves: ReplayVariationMove[] = [];
    for (let index = 0; index < input.moves.length; index += 1) {
      const iccs = input.moves[index]!.trim().toLowerCase();
      const before = this.#core.inspect(fen, {
        gameId: game.id,
        initialFen: game.initialFen,
        moveHistory: [...moveHistory],
      });
      if (!ICCS_MOVE.test(iccs) || !before.legalMoves.includes(iccs)) {
        throw new ReplayVariationError(
          422,
          "ILLEGAL_VARIATION_MOVE",
          `Variation move at index ${index} is illegal in the authoritative position`,
        );
      }
      let moved;
      try {
        moved = this.#core.applyMove(fen, iccs, {
          gameId: game.id,
          initialFen: game.initialFen,
          moveHistory: [...moveHistory],
        });
      } catch {
        throw new ReplayVariationError(
          422,
          "ILLEGAL_VARIATION_MOVE",
          `Variation move at index ${index} is illegal in the authoritative position`,
        );
      }
      variationMoves.push({
        branchPly: index + 1,
        side: before.turn,
        iccs: moved.iccs,
        notation: moved.notation,
        beforeFen: moved.beforeFen,
        afterFen: moved.afterFen,
        phase: moved.phase,
        tags: [...moved.tags],
      });
      moveHistory.push(moved.iccs);
      fen = moved.fen;
    }
    const position = this.#core.inspect(fen, {
      gameId: game.id,
      initialFen: game.initialFen,
      moveHistory: [...moveHistory],
    });
    const positionKey = createHash("sha256")
      .update(
        JSON.stringify([
          signature,
          input.rootFrameIndex,
          variationMoves.map((move) => move.iccs),
        ]),
      )
      .digest("hex");
    return {
      game,
      mainlineSignature: signature,
      initialFen: game.initialFen,
      moveHistory,
      position,
      response: {
        gameId: game.id,
        rootFrameIndex: input.rootFrameIndex,
        mainlineBoardVersion: game.boardVersion,
        positionKey,
        rootFen,
        fen: position.fen,
        turn: position.turn,
        phase: position.phase,
        status: structuredClone(position.status),
        legalMoves: [...position.legalMoves],
        moves: variationMoves,
      },
    };
  }

  #isCurrent(
    captured: CapturedVariation,
    analyzedConfig: PikafishConfig,
    powerProfile: ReplayPowerProfile,
  ): boolean {
    const game = this.#database.getGame(captured.game.id);
    if (!game) return false;
    const moves = this.#database.listMoves(captured.game.id);
    if (mainlineSignature(game, moves) !== captured.mainlineSignature) return false;
    const currentPower = resolveReplayPower(
      this.#database.getPikafishConfig(),
      powerProfile,
    );
    return powerSignature(currentPower.config) === powerSignature(analyzedConfig);
  }

  #verifiedLines(
    captured: CapturedVariation,
    exact: PikafishReplayAnalysisSnapshot,
    config: PikafishConfig,
  ): ReplayAnalysisLine[] {
    if (!Number.isInteger(exact.depth) || exact.depth <= 0) return [];
    const seenMoves = new Set<string>();
    const seenRanks = new Set<number>();
    const lines: ReplayAnalysisLine[] = [];
    for (const raw of exact.lines) {
      if (
        !raw ||
        typeof raw.move !== "string" ||
        raw.depth !== exact.depth ||
        !Number.isInteger(raw.rank) ||
        raw.rank < 1 ||
        raw.rank > config.multiPv
      ) {
        continue;
      }
      const move = raw.move.trim().toLowerCase();
      if (seenMoves.has(move) || seenRanks.has(raw.rank)) continue;
      const verified = this.#verifiedLine(captured, raw, config);
      if (!verified) continue;
      seenMoves.add(verified.move);
      seenRanks.add(verified.rank);
      lines.push(verified);
    }
    lines.sort((left, right) => left.rank - right.rank);
    return lines[0]?.rank === 1 ? lines : [];
  }

  #verifiedLine(
    captured: CapturedVariation,
    raw: PikafishExactLine,
    config: PikafishConfig,
  ): ReplayAnalysisLine | null {
    const move = raw.move.trim().toLowerCase();
    if (!ICCS_MOVE.test(move) || !captured.position.legalMoves.includes(move)) {
      return null;
    }
    const score = normalizedEngineScore(raw, captured.position.turn);
    const wdl = normalizedEngineWdl(raw.wdl, captured.position.turn);
    if (!score || !wdl) return null;
    const rawPv = Array.isArray(raw.pv) && raw.pv.length > 0 ? raw.pv : [move];
    const candidatePv = rawPv
      .slice(0, config.guidePlies)
      .map((candidate) =>
        typeof candidate === "string" ? candidate.trim().toLowerCase() : "",
      );
    if (candidatePv[0] !== move) return null;

    let fen = captured.position.fen;
    const history = [...captured.moveHistory];
    const pv: ReplayAnalysisLine["pv"] = [];
    for (const iccs of candidatePv) {
      if (!ICCS_MOVE.test(iccs)) break;
      try {
        const moved = this.#core.applyMove(fen, iccs, {
          gameId: captured.game.id,
          initialFen: captured.initialFen,
          moveHistory: [...history],
        });
        pv.push({ iccs: moved.iccs, notation: moved.notation });
        history.push(moved.iccs);
        fen = moved.fen;
      } catch {
        break;
      }
    }
    if (pv[0]?.iccs !== move) return null;
    return {
      rank: raw.rank,
      move,
      moveNotation: pv[0].notation,
      score,
      wdl,
      pv,
    };
  }

  #remember(key: string, hint: ReplayVariationHint): void {
    this.#cache.delete(key);
    this.#cache.set(key, cloneHint(hint));
    while (this.#cache.size > MAX_HINT_CACHE_ENTRIES) {
      const oldest = this.#cache.keys().next().value as string | undefined;
      if (!oldest) break;
      this.#cache.delete(oldest);
    }
  }
}
