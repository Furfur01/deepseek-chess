import type {
  ChallengeState,
  Color,
  CompanionMoveContext,
  CoreHistoryContext,
  CoreMoveResult,
  CorePosition,
  CoreSelection,
  CoreStatus,
  GameCorePort,
  GamePhase,
} from "./types.ts";

interface GameCoreModule {
  XiangqiGame: new (fen?: string) => UnknownGame;
  BoundedRationalPlayer: new (options?: Record<string, unknown>) => UnknownPlayer;
}

interface UnknownGame {
  fen: (() => string) | string;
  turn: (() => Color) | Color;
  move: (iccs: string) => UnknownMove | null;
  legalMoves: () => Array<{ iccs: string }>;
  status: () => CoreStatus;
  phase: () => GamePhase;
}

interface UnknownMove {
  iccs?: string;
  notation?: string;
  beforeFen?: string;
  afterFen?: string;
  givesCheck?: boolean;
  captured?: unknown;
}

interface UnknownSelection {
  iccs?: string;
  move?: string | { iccs?: string };
  reason?: string;
  tags?: string[];
  plan?: string;
}

interface UnknownPlayer {
  selectMove: (
    game: UnknownGame,
    context: {
      state: ChallengeState;
      recoveryProgress?: number;
      openingCandidates?: Array<{ move: string; weight: number }>;
      engineGuidance?: Array<{
        move: string;
        rank: number;
        scoreCp?: number;
        mate?: number;
        pv?: string[];
      }>;
    },
  ) => UnknownSelection | null | Promise<UnknownSelection | null>;
}

type CorePlayingPlan = "center-attack" | "king-safety" | "trade-pieces";

function corePlayingPlan(plan: string): CorePlayingPlan {
  if (
    plan === "center-attack" ||
    plan === "king-safety" ||
    plan === "trade-pieces"
  ) {
    return plan;
  }
  if (/(护将|将帅|安全|反击)/u.test(plan)) return "king-safety";
  if (/(兑子|简化|子力|回吃|优势)/u.test(plan)) return "trade-pieces";
  return "center-attack";
}

function readFen(game: UnknownGame): string {
  return typeof game.fen === "function" ? game.fen() : game.fen;
}

function readTurn(game: UnknownGame): Color {
  return typeof game.turn === "function" ? game.turn() : game.turn;
}

function normalizeStatus(status: CoreStatus): CoreStatus {
  if (!status || typeof status.state !== "string") {
    return { state: "active", check: false };
  }
  return status;
}

function tagsFor(move: UnknownMove, status: CoreStatus): string[] {
  const tags = new Set<string>();
  if (move.captured) tags.add("capture");
  if (move.givesCheck) tags.add("check");
  if (status.state === "checkmate") tags.add("checkmate");
  if (status.state === "stalemate") tags.add("stalemate");
  if (status.state === "general-captured") tags.add("general-captured");
  if (status.state === "draw-repetition") tags.add("draw");
  return [...tags];
}

/**
 * The only file coupled to game-core's runtime object shape.
 *
 * Keeping this bridge structural lets the server and its tests stay stable while
 * the core package evolves. If the core API changes, update this file only.
 */
export class XiangqiGameCoreAdapter implements GameCorePort {
  private readonly Game: GameCoreModule["XiangqiGame"];
  private readonly Player: GameCoreModule["BoundedRationalPlayer"];
  private readonly players = new Map<string, UnknownPlayer>();

  constructor(
    Game: GameCoreModule["XiangqiGame"],
    Player: GameCoreModule["BoundedRationalPlayer"],
  ) {
    this.Game = Game;
    this.Player = Player;
  }

  create(initialFen?: string): CorePosition {
    return this.position(new this.Game(initialFen));
  }

  inspect(fen: string, history?: CoreHistoryContext): CorePosition {
    return this.position(this.gameWithHistory(fen, history));
  }

  applyMove(
    fen: string,
    iccs: string,
    history?: CoreHistoryContext,
  ): CoreMoveResult {
    const game = this.gameWithHistory(fen, history);
    const beforeFen = readFen(game);
    const record = game.move(iccs.trim().toLowerCase());
    if (!record) throw new Error("ILLEGAL_MOVE");
    const afterFen = readFen(game);
    const status = normalizeStatus(game.status());
    return {
      beforeFen: record.beforeFen ?? beforeFen,
      afterFen: record.afterFen ?? afterFen,
      fen: afterFen,
      iccs: record.iccs ?? iccs.trim().toLowerCase(),
      notation: record.notation ?? iccs.trim().toLowerCase(),
      turn: readTurn(game),
      phase: game.phase(),
      status,
      legalMoves: game.legalMoves().map((move) => move.iccs),
      tags: tagsFor(record, status),
      givesCheck: Boolean(record.givesCheck),
      captured: Boolean(record.captured),
    };
  }

  async selectCompanionMove(
    fen: string,
    context: CompanionMoveContext,
  ): Promise<CoreSelection | null> {
    const game = this.gameWithHistory(fen, context);
    let player = this.players.get(context.gameId);
    if (!player) {
      player = new this.Player({ initialPlan: corePlayingPlan(context.plan) });
      this.players.set(context.gameId, player);
    }
    const selected = await player.selectMove(game, {
      state: context.challengeState,
      ...(context.challengeState === "recovery"
        ? { recoveryProgress: context.recoveryProgress }
        : {}),
      ...(context.openingCandidates?.length
        ? { openingCandidates: context.openingCandidates }
        : {}),
      ...(context.engineGuidance?.length
        ? { engineGuidance: context.engineGuidance }
        : {}),
    });
    if (!selected) return null;
    const moveValue =
      selected.iccs ??
      (typeof selected.move === "string"
        ? selected.move
        : selected.move?.iccs);
    if (!moveValue || !/^[a-i][0-9][a-i][0-9]$/i.test(moveValue)) {
      throw new Error("CORE_SELECTION_INVALID");
    }
    return {
      iccs: moveValue.toLowerCase(),
      reason: selected.reason ?? context.plan,
      tags: Array.isArray(selected.tags) ? selected.tags : [],
      ...(typeof selected.plan === "string" ? { plan: selected.plan } : {}),
    };
  }

  private position(game: UnknownGame): CorePosition {
    return {
      fen: readFen(game),
      turn: readTurn(game),
      phase: game.phase(),
      status: normalizeStatus(game.status()),
      legalMoves: game.legalMoves().map((move) => move.iccs),
    };
  }

  private gameWithHistory(
    expectedFen: string,
    history?: CoreHistoryContext,
  ): UnknownGame {
    if (!history) return new this.Game(expectedFen);
    const game = new this.Game(history.initialFen);
    for (const iccs of history.moveHistory) {
      if (!game.move(iccs)) throw new Error("HISTORY_REPLAY_FAILED");
    }
    if (readFen(game) !== expectedFen) throw new Error("HISTORY_FEN_MISMATCH");
    return game;
  }
}

export async function loadGameCoreAdapter(): Promise<GameCorePort> {
  // A variable keeps TypeScript from hard-coding a still-evolving source shape.
  const moduleName = "@ds-companion/game-core";
  const imported = (await import(moduleName)) as unknown as Partial<GameCoreModule>;
  if (
    typeof imported.XiangqiGame !== "function" ||
    typeof imported.BoundedRationalPlayer !== "function"
  ) {
    throw new Error(
      "@ds-companion/game-core must export XiangqiGame and BoundedRationalPlayer",
    );
  }
  return new XiangqiGameCoreAdapter(
    imported.XiangqiGame,
    imported.BoundedRationalPlayer,
  );
}
