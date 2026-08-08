import { randomUUID } from "node:crypto";
import { setImmediate as yieldToEventLoop } from "node:timers/promises";

import { CompanionDatabase } from "./database.ts";
import { resolveReplayPower } from "./replay-power.ts";
import type {
  Color,
  CorePosition,
  EngineGuidanceLine,
  GameCorePort,
  PersistedGame,
  PersistedMove,
  PikafishConfig,
  PikafishExactLine,
  PikafishGuidePort,
  PikafishReplayAnalysisSnapshot,
  PikafishWdl,
  ReplayAnalysisLine,
  ReplayAnalysisPosition,
  ReplayAnalysisReport,
  ReplayAnalysisScore,
  ReplayAnalysisSummary,
  ReplayAnalysisWdl,
  ReplayAnalyzedMove,
  ReplayMoveClassification,
} from "./types.ts";

export const REPLAY_ANALYSIS_LOSS_THRESHOLDS = Object.freeze({
  excellent: 15,
  good: 50,
  inaccuracy: 100,
  mistake: 300,
});

export const REPLAY_ANALYSIS_EXPECTED_LOSS_THRESHOLDS = Object.freeze({
  excellent: 0.02,
  good: 0.05,
  inaccuracy: 0.12,
  mistake: 0.25,
});

export class ReplayAnalysisManagerError extends Error {
  readonly code: "REPLAY_ANALYSIS_BUSY" | "REPLAY_ANALYSIS_CLOSED";

  constructor(code: ReplayAnalysisManagerError["code"], message: string) {
    super(message);
    this.name = "ReplayAnalysisManagerError";
    this.code = code;
  }
}

const MAX_CACHED_TASKS = 6;
const ICCS_MOVE = /^[a-i][0-9][a-i][0-9]$/u;

interface AnalysisFrame {
  frameIndex: number;
  fen: string;
  turn: Color;
  position: CorePosition;
  moveHistory: string[];
}

interface AnalysisSnapshot {
  gameId: string;
  initialFen: string;
  boardVersion: number;
  signature: string;
  cacheKey: string;
  config: PikafishConfig;
  powerProfile: "max";
  threadsUsed: number;
  threadsAvailable: number;
  moves: PersistedMove[];
  frames: AnalysisFrame[];
}

interface AnalysisTask {
  report: ReplayAnalysisReport;
  snapshot: AnalysisSnapshot;
  controller: AbortController;
  promise: Promise<void>;
  playedLines: Map<number, VerifiedPlayedLine>;
  partial: boolean;
}

interface VerifiedPlayedLine {
  score: ReplayAnalysisScore;
  wdl: ReplayAnalysisWdl;
}

function emptyClassifications(): Record<ReplayMoveClassification, number> {
  return {
    best: 0,
    excellent: 0,
    good: 0,
    inaccuracy: 0,
    mistake: 0,
    blunder: 0,
  };
}

function emptySummary(): ReplayAnalysisSummary {
  return {
    red: emptyClassifications(),
    black: emptyClassifications(),
  };
}

function cloneReport(report: ReplayAnalysisReport): ReplayAnalysisReport {
  return structuredClone(report);
}

function reportIsStale(report: ReplayAnalysisReport): boolean {
  return report.state === "stale";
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

export function classifyReplayCentipawnLoss(
  lossCp: number,
): ReplayMoveClassification {
  const loss = Math.max(0, Number.isFinite(lossCp) ? lossCp : 0);
  if (loss <= REPLAY_ANALYSIS_LOSS_THRESHOLDS.excellent) return "excellent";
  if (loss < REPLAY_ANALYSIS_LOSS_THRESHOLDS.good) return "good";
  if (loss < REPLAY_ANALYSIS_LOSS_THRESHOLDS.inaccuracy) return "inaccuracy";
  if (loss < REPLAY_ANALYSIS_LOSS_THRESHOLDS.mistake) return "mistake";
  return "blunder";
}

export function classifyReplayExpectedLoss(
  expectedPointLoss: number,
): ReplayMoveClassification {
  const loss = Math.max(
    0,
    Number.isFinite(expectedPointLoss) ? expectedPointLoss : 0,
  );
  if (loss <= REPLAY_ANALYSIS_EXPECTED_LOSS_THRESHOLDS.excellent) {
    return "excellent";
  }
  if (loss < REPLAY_ANALYSIS_EXPECTED_LOSS_THRESHOLDS.good) return "good";
  if (loss < REPLAY_ANALYSIS_EXPECTED_LOSS_THRESHOLDS.inaccuracy) {
    return "inaccuracy";
  }
  if (loss < REPLAY_ANALYSIS_EXPECTED_LOSS_THRESHOLDS.mistake) return "mistake";
  return "blunder";
}

function scoreForSide(
  score: ReplayAnalysisScore,
  side: Color,
): ReplayAnalysisScore {
  const factor = side === "red" ? 1 : -1;
  return "cp" in score
    ? { cp: score.cp * factor }
    : { mate: score.mate * factor };
}

function classifyMateTransition(
  before: ReplayAnalysisScore,
  after: ReplayAnalysisScore,
  side: Color,
): ReplayMoveClassification {
  const moverBefore = scoreForSide(before, side);
  const moverAfter = scoreForSide(after, side);
  const beforeMate = "mate" in moverBefore ? moverBefore.mate : undefined;
  const afterMate = "mate" in moverAfter ? moverAfter.mate : undefined;

  if (afterMate !== undefined && afterMate > 0) {
    if (beforeMate !== undefined && beforeMate > 0) {
      const delay = Math.abs(afterMate) - Math.abs(beforeMate);
      if (delay <= 0) return "best";
      if (delay === 1) return "excellent";
      if (delay <= 3) return "good";
      return "inaccuracy";
    }
    return "best";
  }

  if (afterMate !== undefined && afterMate < 0) {
    if (beforeMate !== undefined && beforeMate < 0) {
      const sooner = Math.abs(beforeMate) - Math.abs(afterMate);
      if (sooner <= 0) return "best";
      if (sooner === 1) return "inaccuracy";
      if (sooner <= 3) return "mistake";
    }
    return "blunder";
  }

  if (beforeMate !== undefined && beforeMate > 0) {
    return "mistake";
  }
  if (beforeMate !== undefined && beforeMate < 0) {
    return "best";
  }
  return "good";
}

function normalizedEngineScore(
  line: EngineGuidanceLine,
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

function expectedPoints(wdl: ReplayAnalysisWdl, side: Color): number {
  const total = wdl.win + wdl.draw + wdl.loss;
  const red = total > 0 ? (wdl.win + wdl.draw * 0.5) / total : 0.5;
  return side === "red" ? red : 1 - red;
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

export class ReplayAnalysisManager {
  readonly #database: CompanionDatabase;
  readonly #core: GameCorePort;
  readonly #guide: PikafishGuidePort | undefined;
  readonly #tasks = new Map<string, AnalysisTask>();
  #invalidationDepth = 0;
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

  start(gameId: string, force = false): ReplayAnalysisReport {
    if (this.#closed) {
      throw new ReplayAnalysisManagerError(
        "REPLAY_ANALYSIS_CLOSED",
        "Replay analysis is closed",
      );
    }
    if (this.#invalidationDepth > 0) {
      throw new ReplayAnalysisManagerError(
        "REPLAY_ANALYSIS_BUSY",
        "Replay analysis settings are changing; retry after they are saved",
      );
    }
    const snapshot = this.#capture(gameId);
    const existing = this.#tasks.get(gameId);
    if (
      existing &&
      !force &&
      existing.snapshot.cacheKey === snapshot.cacheKey &&
      ["queued", "running", "complete"].includes(existing.report.state)
    ) {
      this.#tasks.delete(gameId);
      this.#tasks.set(gameId, existing);
      return cloneReport(existing.report);
    }

    if (existing) {
      this.#markStale(existing, "MAINLINE_CHANGED");
      this.#tasks.delete(gameId);
    }
    this.#makeRoom();

    const report: ReplayAnalysisReport = {
      gameId,
      analysisId: randomUUID(),
      revision: 0,
      boardVersion: snapshot.boardVersion,
      powerProfile: snapshot.powerProfile,
      threadsUsed: snapshot.threadsUsed,
      threadsAvailable: snapshot.threadsAvailable,
      state: "queued",
      analyzedFrames: 0,
      totalFrames: snapshot.frames.length,
      positions: [],
      moves: [],
      summary: emptySummary(),
    };
    const task: AnalysisTask = {
      report,
      snapshot,
      controller: new AbortController(),
      promise: Promise.resolve(),
      playedLines: new Map(),
      partial: false,
    };
    this.#rebuildMoves(task);
    this.#tasks.set(gameId, task);
    task.promise = Promise.resolve()
      .then(() => this.#run(task))
      .catch(() => {
        if (task.report.state !== "stale") {
          task.report.state = "failed";
          task.report.reason = "ANALYSIS_ERROR";
          this.#touch(task);
        }
      });
    return cloneReport(report);
  }

  get(gameId: string): ReplayAnalysisReport | null {
    const task = this.#tasks.get(gameId);
    if (!task) return null;
    this.#markStaleIfChanged(task);
    return cloneReport(task.report);
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    for (const task of this.#tasks.values()) {
      if (task.report.state === "queued" || task.report.state === "running") {
        this.#markStale(task, "SHUTDOWN");
      }
    }
    await Promise.allSettled([...this.#tasks.values()].map((task) => task.promise));
  }

  async invalidateAll(): Promise<void> {
    this.#invalidationDepth += 1;
    try {
      for (const task of this.#tasks.values()) {
        if (task.report.state === "queued" || task.report.state === "running") {
          this.#markStale(task, "MAINLINE_CHANGED");
        }
      }
      await Promise.allSettled([...this.#tasks.values()].map((task) => task.promise));
      // start() is gated for the whole invalidation window, so every task in
      // the map was included in the abort/wait set above.
      this.#tasks.clear();
    } finally {
      this.#invalidationDepth -= 1;
    }
  }

  cancel(
    gameId: string,
    analysisId: string,
  ): { gameId: string; analysisId: string; cancelled: boolean } {
    const task = this.#tasks.get(gameId);
    if (!task || task.report.analysisId !== analysisId) {
      return { gameId, analysisId, cancelled: false };
    }
    if (
      task.report.state === "stale" &&
      task.report.reason === "CANCELLED"
    ) {
      return { gameId, analysisId, cancelled: true };
    }
    if (task.report.state !== "queued" && task.report.state !== "running") {
      return { gameId, analysisId, cancelled: false };
    }
    this.#markStale(task, "CANCELLED");
    return { gameId, analysisId, cancelled: true };
  }

  async #run(task: AnalysisTask): Promise<void> {
    if (this.#closed || task.controller.signal.aborted) {
      if (!reportIsStale(task.report)) {
        this.#markStale(task, "SHUTDOWN");
      }
      return;
    }
    if (!task.snapshot.config.enabled) {
      task.report.state = "degraded";
      task.report.reason = "PIKAFISH_DISABLED";
      this.#touch(task);
      return;
    }
    if (!this.#guide?.analyzeReplayFrame) {
      task.report.state = "degraded";
      task.report.reason = "PIKAFISH_UNAVAILABLE";
      this.#touch(task);
      return;
    }

    task.report.state = "running";
    this.#touch(task);
    try {
      for (const frame of task.snapshot.frames) {
        if (task.controller.signal.aborted) {
          if (!reportIsStale(task.report)) {
            this.#markStale(task, "SHUTDOWN");
          }
          return;
        }
        if (this.#markStaleIfChanged(task)) return;

        let position: ReplayAnalysisPosition;
        if (frame.position.legalMoves.length === 0) {
          position = {
            frameIndex: frame.frameIndex,
            turn: frame.turn,
            depth: null,
            score: terminalScore(frame.position),
            wdl: terminalWdl(frame.position),
            lines: [],
          };
        } else {
          const playedMove = task.snapshot.moves[frame.frameIndex]?.iccs;
          let exact: PikafishReplayAnalysisSnapshot | null;
          try {
            exact = await this.#guide.analyzeReplayFrame(
              {
                fen: frame.fen,
                initialFen: task.snapshot.initialFen,
                moves: [...frame.moveHistory],
                ...(playedMove === undefined ? {} : { playedMove }),
              },
              task.snapshot.config,
              task.controller.signal,
            );
          } catch {
            exact = null;
          }
          if (task.controller.signal.aborted) {
            if (!reportIsStale(task.report)) {
              this.#markStale(task, "SHUTDOWN");
            }
            return;
          }
          if (this.#markStaleIfChanged(task)) return;
          if (!exact?.lines.length) {
            task.report.state = "degraded";
            task.report.reason = "PIKAFISH_UNAVAILABLE";
            this.#touch(task);
            return;
          }
          position = this.#verifiedPosition(task.snapshot, frame, exact);
          if (position.lines.length === 0) {
            task.report.state = "degraded";
            task.report.reason = "PIKAFISH_UNAVAILABLE";
            this.#touch(task);
            return;
          }
          if (playedMove !== undefined) {
            const played = this.#verifiedPlayedLine(
              task.snapshot,
              frame,
              exact,
              playedMove,
              position,
            );
            if (played) {
              task.playedLines.set(frame.frameIndex, played);
            } else {
              task.partial = true;
            }
          }
        }

        task.report.positions.push(position);
        task.report.positions.sort((a, b) => a.frameIndex - b.frameIndex);
        task.report.analyzedFrames = task.report.positions.length;
        this.#rebuildMoves(task);
        this.#touch(task);
        // Let live move requests enqueue between frames instead of allowing a
        // whole-game report to monopolize the shared native process.
        await yieldToEventLoop();
      }

      if (this.#markStaleIfChanged(task)) return;
      task.report.state = task.partial ? "degraded" : "complete";
      if (task.partial) {
        task.report.reason = "PIKAFISH_UNAVAILABLE";
      } else {
        delete task.report.reason;
      }
      this.#touch(task);
    } catch {
      if (!reportIsStale(task.report)) {
        task.report.state = "failed";
        task.report.reason = "ANALYSIS_ERROR";
        this.#touch(task);
      }
    }
  }

  #capture(gameId: string): AnalysisSnapshot {
    const game = this.#database.getGame(gameId);
    if (!game) throw new Error("GAME_NOT_FOUND");
    const moves = this.#database.listMoves(gameId);
    const power = resolveReplayPower(
      this.#database.getPikafishConfig(),
      "max",
    );
    const config = power.config;
    const signature = mainlineSignature(game, moves);
    const frames: AnalysisFrame[] = [];
    const moveHistory: string[] = [];
    let fen = game.initialFen;

    for (let frameIndex = 0; frameIndex <= moves.length; frameIndex += 1) {
      const history = {
        gameId,
        initialFen: game.initialFen,
        moveHistory: [...moveHistory],
      };
      const position = this.#core.inspect(fen, history);
      frames.push({
        frameIndex,
        fen,
        turn: position.turn,
        position,
        moveHistory: [...moveHistory],
      });

      const move = moves[frameIndex];
      if (!move) break;
      if (move.beforeFen !== fen) throw new Error("REPLAY_MAINLINE_FEN_MISMATCH");
      const applied = this.#core.applyMove(fen, move.iccs, history);
      if (applied.fen !== move.afterFen) {
        throw new Error("REPLAY_MAINLINE_MOVE_MISMATCH");
      }
      moveHistory.push(move.iccs);
      fen = applied.fen;
    }
    if (fen !== game.fen) throw new Error("REPLAY_MAINLINE_FINAL_FEN_MISMATCH");

    return {
      gameId,
      initialFen: game.initialFen,
      boardVersion: game.boardVersion,
      signature,
      cacheKey: `${signature}|${powerSignature(config)}`,
      config,
      powerProfile: "max",
      threadsUsed: power.threadsUsed,
      threadsAvailable: power.threadsAvailable,
      moves,
      frames,
    };
  }

  #verifiedPosition(
    snapshot: AnalysisSnapshot,
    frame: AnalysisFrame,
    exact: PikafishReplayAnalysisSnapshot,
  ): ReplayAnalysisPosition {
    const seenMoves = new Set<string>();
    const seenRanks = new Set<number>();
    const lines: ReplayAnalysisLine[] = [];

    for (const raw of exact.lines) {
      if (
        raw.depth !== exact.depth ||
        !Number.isInteger(raw.rank) ||
        raw.rank < 1 ||
        raw.rank > snapshot.config.multiPv ||
        seenMoves.has(raw.move.trim().toLowerCase()) ||
        seenRanks.has(raw.rank)
      ) {
        continue;
      }
      const verified = this.#verifiedLine(snapshot, frame, raw);
      if (!verified) continue;
      seenMoves.add(verified.move);
      seenRanks.add(raw.rank);
      lines.push(verified);
    }
    lines.sort((a, b) => a.rank - b.rank);
    if (lines[0]?.rank !== 1) lines.length = 0;
    return {
      frameIndex: frame.frameIndex,
      turn: frame.turn,
      depth: exact.depth,
      ...(exact.seldepth === undefined ? {} : { seldepth: exact.seldepth }),
      ...(exact.nodes === undefined ? {} : { nodes: exact.nodes }),
      ...(exact.timeMs === undefined ? {} : { timeMs: exact.timeMs }),
      score: lines[0]?.score ?? null,
      wdl: lines[0]?.wdl ?? null,
      lines,
    };
  }

  #verifiedPlayedLine(
    snapshot: AnalysisSnapshot,
    frame: AnalysisFrame,
    exact: PikafishReplayAnalysisSnapshot,
    playedMove: string,
    position: ReplayAnalysisPosition,
  ): VerifiedPlayedLine | null {
    const rootLine = position.lines.find((line) => line.move === playedMove);
    if (rootLine) return { score: rootLine.score, wdl: rootLine.wdl };
    const raw = exact.playedLine;
    if (
      !raw ||
      raw.depth !== exact.depth ||
      raw.move.trim().toLowerCase() !== playedMove
    ) {
      return null;
    }
    const verified = this.#verifiedLine(snapshot, frame, raw);
    return verified ? { score: verified.score, wdl: verified.wdl } : null;
  }

  #verifiedLine(
    snapshot: AnalysisSnapshot,
    frame: AnalysisFrame,
    raw: PikafishExactLine,
  ): ReplayAnalysisLine | null {
    if (!raw || typeof raw.move !== "string") return null;
    const move = raw.move.trim().toLowerCase();
    if (!ICCS_MOVE.test(move) || !frame.position.legalMoves.includes(move)) {
      return null;
    }
    const score = normalizedEngineScore(raw, frame.turn);
    const wdl = normalizedEngineWdl(raw.wdl, frame.turn);
    if (!score || !wdl) return null;

    const rawPv = Array.isArray(raw.pv) && raw.pv.length > 0 ? raw.pv : [move];
    const candidatePv = rawPv
      .slice(0, snapshot.config.guidePlies)
      .map((candidate) =>
        typeof candidate === "string" ? candidate.trim().toLowerCase() : "",
      );
    if (candidatePv[0] !== move) return null;

    let replayFen = frame.fen;
    const replayHistory = [...frame.moveHistory];
    const pv: ReplayAnalysisLine["pv"] = [];
    for (const iccs of candidatePv) {
      if (!ICCS_MOVE.test(iccs)) break;
      try {
        const replayed = this.#core.applyMove(replayFen, iccs, {
          gameId: snapshot.gameId,
          initialFen: snapshot.initialFen,
          moveHistory: [...replayHistory],
        });
        pv.push({ iccs, notation: replayed.notation });
        replayHistory.push(iccs);
        replayFen = replayed.fen;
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

  #rebuildMoves(task: AnalysisTask): void {
    const positions = new Map(
      task.report.positions.map((position) => [position.frameIndex, position]),
    );
    const analyzed: ReplayAnalyzedMove[] = [];

    for (let index = 0; index < task.snapshot.moves.length; index += 1) {
      const move = task.snapshot.moves[index];
      const frame = task.snapshot.frames[index];
      if (!move || !frame) continue;
      const before = positions.get(index);
      const best = before?.lines[0];
      const played = task.playedLines.get(index);
      let classification: ReplayMoveClassification | undefined;
      let lossCp: number | undefined;
      let lossExpectedPoints: number | undefined;

      if (best?.move === move.iccs) {
        classification = "best";
        lossCp = 0;
        lossExpectedPoints = 0;
      } else if (best && played) {
        lossExpectedPoints = Math.max(
          0,
          expectedPoints(best.wdl, frame.turn) -
            expectedPoints(played.wdl, frame.turn),
        );
        lossExpectedPoints = Math.round(lossExpectedPoints * 1_000_000) / 1_000_000;
        const moverBest = scoreForSide(best.score, frame.turn);
        const moverPlayed = scoreForSide(played.score, frame.turn);
        if ("cp" in moverBest && "cp" in moverPlayed) {
          lossCp = Math.max(0, Math.round(moverBest.cp - moverPlayed.cp));
          classification = classifyReplayExpectedLoss(lossExpectedPoints);
        } else {
          classification = classifyMateTransition(
            best.score,
            played.score,
            frame.turn,
          );
        }
      }
      if (!classification) continue;

      analyzed.push({
        frameIndex: index + 1,
        iccs: move.iccs,
        notation: move.notation,
        side: frame.turn,
        classification,
        ...(lossCp === undefined ? {} : { lossCp }),
        ...(lossExpectedPoints === undefined ? {} : { lossExpectedPoints }),
        ...(best
          ? {
              bestMove: best.move,
              bestMoveNotation: best.moveNotation,
            }
          : {}),
      });
    }

    const summary = emptySummary();
    for (const move of analyzed) {
      summary[move.side][move.classification] += 1;
    }
    task.report.moves = analyzed;
    task.report.summary = summary;
  }

  #markStaleIfChanged(task: AnalysisTask): boolean {
    if (task.report.state === "stale") return true;
    const game = this.#database.getGame(task.snapshot.gameId);
    const matches =
      game !== null &&
      mainlineSignature(
        game,
        this.#database.listMoves(task.snapshot.gameId),
      ) === task.snapshot.signature;
    if (matches) return false;
    this.#markStale(task, "MAINLINE_CHANGED");
    return true;
  }

  #markStale(
    task: AnalysisTask,
    reason: "MAINLINE_CHANGED" | "CANCELLED" | "SHUTDOWN",
  ): void {
    if (task.report.state === "stale" && task.report.reason === reason) return;
    task.report.state = "stale";
    task.report.reason = reason;
    this.#touch(task);
    task.controller.abort();
  }

  #touch(task: AnalysisTask): void {
    task.report.revision += 1;
  }

  #makeRoom(): void {
    while (this.#tasks.size >= MAX_CACHED_TASKS) {
      const terminal = [...this.#tasks.entries()].find(([, task]) =>
        ["complete", "degraded", "failed", "stale"].includes(task.report.state),
      );
      const candidate = terminal ?? this.#tasks.entries().next().value;
      if (!candidate) return;
      const [gameId, task] = candidate;
      if (task.report.state === "queued" || task.report.state === "running") {
        this.#markStale(task, "SHUTDOWN");
      }
      this.#tasks.delete(gameId);
    }
  }
}
