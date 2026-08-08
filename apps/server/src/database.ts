import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";

import {
  DEFAULT_AFFECT,
  DEFAULT_PIKAFISH_CONFIG,
  DEFAULT_PROVIDER_CONFIG,
  type AffectState,
  type ChallengeState,
  type Color,
  type CoreMoveResult,
  type CorePosition,
  type EmotionSnapshot,
  type Expression,
  type GameArchiveSummary,
  type MemoryRecord,
  type OpeningCandidate,
  type OpeningImportRecord,
  type PersistedGame,
  type PersistedMessage,
  type PersistedMove,
  type PikafishConfig,
  type ProviderConfig,
  type RelationshipSummary,
} from "./types.ts";

type SqlRow = Record<string, unknown>;

function now(): string {
  return new Date().toISOString();
}

function parseJson<T>(value: unknown, fallback: T): T {
  if (typeof value !== "string") return fallback;
  try {
    return JSON.parse(value) as T;
  } catch {
    return fallback;
  }
}

function clamp(value: number, min = 0, max = 1): number {
  return Math.min(max, Math.max(min, value));
}

function fenPositionKey(fen: string): string {
  return fen.trim().split(/\s+/u).slice(0, 2).join(" ");
}

function gameFromRow(row: SqlRow): PersistedGame {
  return {
    id: String(row.id),
    status: row.status as PersistedGame["status"],
    fen: String(row.fen),
    initialFen: String(row.initial_fen),
    boardVersion: Number(row.board_version),
    userColor: row.user_color as Color,
    turn: row.turn as Color,
    coreStatus: parseJson(String(row.core_status_json), { state: "active" }),
    outcome: parseJson<Record<string, unknown> | null>(row.outcome_json, null),
    challengeState: row.challenge_state as ChallengeState,
    affect: parseJson(String(row.affect_json), { ...DEFAULT_AFFECT }),
    companionPlan: String(row.companion_plan),
    undoCount: Number(row.undo_count),
    distressSignalCount: Number(row.distress_signal_count),
    recoveryProgress: Number(row.recovery_progress),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

function gameArchiveSummaryFromRow(row: SqlRow): GameArchiveSummary {
  return {
    id: String(row.id),
    status: row.status as GameArchiveSummary["status"],
    userColor: row.user_color as Color,
    coreStatus: parseJson(String(row.core_status_json), { state: "active" }),
    outcome: parseJson<Record<string, unknown> | null>(row.outcome_json, null),
    moveCount: Number(row.move_count),
    lastMoveNotation:
      row.last_move_notation === null ? null : String(row.last_move_notation),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

function moveFromRow(row: SqlRow): PersistedMove {
  const evaluation = row.evaluation_delta;
  return {
    id: String(row.id),
    gameId: String(row.game_id),
    ply: Number(row.ply),
    boardVersion: Number(row.board_version),
    actor: row.actor as PersistedMove["actor"],
    iccs: String(row.iccs),
    notation: String(row.notation),
    beforeFen: String(row.before_fen),
    afterFen: String(row.after_fen),
    phase: row.phase as PersistedMove["phase"],
    tags: parseJson(String(row.tags_json), []),
    ...(evaluation === null || evaluation === undefined
      ? {}
      : { evaluationDelta: Number(evaluation) }),
    ...(row.reason ? { reason: String(row.reason) } : {}),
    createdAt: String(row.created_at),
  };
}

function messageFromRow(row: SqlRow): PersistedMessage {
  return {
    id: String(row.id),
    gameId: row.game_id === null ? null : String(row.game_id),
    role: row.role as PersistedMessage["role"],
    kind: row.kind as PersistedMessage["kind"],
    content: String(row.content),
    boardVersion:
      row.board_version === null ? null : Number(row.board_version),
    expression:
      row.expression === null ? null : (row.expression as Expression),
    stale: Number(row.stale) === 1,
    createdAt: String(row.created_at),
  };
}

function memoryFromRow(row: SqlRow): MemoryRecord {
  return {
    id: String(row.id),
    kind: row.kind as MemoryRecord["kind"],
    content: String(row.content),
    sourceGameId:
      row.source_game_id === null ? null : String(row.source_game_id),
    importance: Number(row.importance),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

function openingImportFromRow(row: SqlRow): OpeningImportRecord {
  return {
    id: String(row.id),
    format: row.format as OpeningImportRecord["format"],
    sourceName: String(row.source_name),
    status: row.status as OpeningImportRecord["status"],
    initialFen: row.initial_fen === null ? null : String(row.initial_fen),
    moves: parseJson(String(row.moves_json), []),
    error: row.error === null ? null : String(row.error),
    createdAt: String(row.created_at),
  };
}

export interface RecordMoveInput {
  gameId: string;
  expectedBoardVersion: number;
  actor: "user" | "companion";
  move: CoreMoveResult;
  affect: AffectState;
  challengeState: ChallengeState;
  recoveryProgress: number;
  companionPlan: string;
  triggers: string[];
  reason?: string;
  evaluationDelta?: number;
}

export class CompanionDatabase {
  readonly sqlite: DatabaseSync;

  constructor(filename: string) {
    this.sqlite = new DatabaseSync(filename);
    this.sqlite.exec("PRAGMA foreign_keys = ON");
    if (filename !== ":memory:") {
      this.sqlite.exec("PRAGMA journal_mode = WAL");
      this.sqlite.exec("PRAGMA synchronous = NORMAL");
    }
    this.migrate();
  }

  close(): void {
    this.sqlite.close();
  }

  private migrate(): void {
    this.sqlite.exec(`
      CREATE TABLE IF NOT EXISTS games (
        id TEXT PRIMARY KEY,
        status TEXT NOT NULL CHECK (status IN ('active', 'resigned', 'finished')),
        fen TEXT NOT NULL,
        initial_fen TEXT NOT NULL,
        board_version INTEGER NOT NULL DEFAULT 0,
        user_color TEXT NOT NULL CHECK (user_color IN ('red', 'black')),
        turn TEXT NOT NULL CHECK (turn IN ('red', 'black')),
        core_status_json TEXT NOT NULL,
        outcome_json TEXT,
        challenge_state TEXT NOT NULL DEFAULT 'normal'
          CHECK (challenge_state IN ('normal', 'encouraging', 'recovery')),
        affect_json TEXT NOT NULL,
        companion_plan TEXT NOT NULL DEFAULT '观察局势',
        undo_count INTEGER NOT NULL DEFAULT 0,
        distress_signal_count INTEGER NOT NULL DEFAULT 0,
        recovery_progress REAL NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS moves (
        id TEXT PRIMARY KEY,
        game_id TEXT NOT NULL REFERENCES games(id) ON DELETE CASCADE,
        ply INTEGER NOT NULL,
        board_version INTEGER NOT NULL,
        actor TEXT NOT NULL CHECK (actor IN ('user', 'companion')),
        iccs TEXT NOT NULL,
        notation TEXT NOT NULL,
        before_fen TEXT NOT NULL,
        after_fen TEXT NOT NULL,
        phase TEXT NOT NULL CHECK (phase IN ('opening', 'middle', 'end')),
        tags_json TEXT NOT NULL,
        evaluation_delta REAL,
        reason TEXT,
        is_undone INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        UNIQUE (game_id, ply)
      );

      CREATE TABLE IF NOT EXISTS messages (
        id TEXT PRIMARY KEY,
        game_id TEXT REFERENCES games(id) ON DELETE CASCADE,
        role TEXT NOT NULL CHECK (role IN ('user', 'companion', 'system')),
        kind TEXT NOT NULL CHECK (kind IN ('chat', 'move-reaction', 'move-line', 'system')),
        content TEXT NOT NULL,
        board_version INTEGER,
        expression TEXT,
        stale INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS emotion_snapshots (
        id TEXT PRIMARY KEY,
        game_id TEXT NOT NULL REFERENCES games(id) ON DELETE CASCADE,
        board_version INTEGER NOT NULL,
        state_json TEXT NOT NULL,
        challenge_state TEXT NOT NULL,
        triggers_json TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS memories (
        id TEXT PRIMARY KEY,
        kind TEXT NOT NULL CHECK (
          kind IN ('preference', 'nickname', 'shared-joke', 'promise', 'game-event', 'note')
        ),
        content TEXT NOT NULL,
        source_game_id TEXT REFERENCES games(id) ON DELETE SET NULL,
        importance REAL NOT NULL DEFAULT 0.5,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS settings (
        key TEXT PRIMARY KEY,
        value_json TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS opening_imports (
        id TEXT PRIMARY KEY,
        format TEXT NOT NULL CHECK (format IN ('iccs', 'pgn')),
        source_name TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('valid', 'invalid')),
        initial_fen TEXT,
        moves_json TEXT NOT NULL,
        error TEXT,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS opening_moves (
        position_key TEXT NOT NULL,
        move TEXT NOT NULL,
        frequency INTEGER NOT NULL DEFAULT 1,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (position_key, move)
      );

      CREATE INDEX IF NOT EXISTS idx_moves_game_ply
        ON moves(game_id, ply);
      CREATE INDEX IF NOT EXISTS idx_messages_game_created
        ON messages(game_id, created_at);
      CREATE INDEX IF NOT EXISTS idx_emotions_game_version
        ON emotion_snapshots(game_id, board_version);
      CREATE INDEX IF NOT EXISTS idx_memories_kind_updated
        ON memories(kind, updated_at DESC);
      CREATE INDEX IF NOT EXISTS idx_opening_imports_created
        ON opening_imports(created_at DESC);
    `);
  }

  transaction<T>(work: () => T): T {
    this.sqlite.exec("BEGIN IMMEDIATE");
    try {
      const result = work();
      this.sqlite.exec("COMMIT");
      return result;
    } catch (error) {
      this.sqlite.exec("ROLLBACK");
      throw error;
    }
  }

  createGame(input: {
    id?: string;
    position: CorePosition;
    userColor: Color;
    companionPlan?: string;
  }): PersistedGame {
    const id = input.id ?? randomUUID();
    const timestamp = now();
    this.sqlite
      .prepare(`
        INSERT INTO games (
          id, status, fen, initial_fen, board_version, user_color, turn,
          core_status_json, outcome_json, challenge_state, affect_json,
          companion_plan, created_at, updated_at
        ) VALUES (?, 'active', ?, ?, 0, ?, ?, ?, NULL, 'normal', ?, ?, ?, ?)
      `)
      .run(
        id,
        input.position.fen,
        input.position.fen,
        input.userColor,
        input.position.turn,
        JSON.stringify(input.position.status),
        JSON.stringify(DEFAULT_AFFECT),
        input.companionPlan ?? "先稳稳地看看你的棋风",
        timestamp,
        timestamp,
      );
    return this.getGame(id)!;
  }

  getGame(id: string): PersistedGame | null {
    const row = this.sqlite
      .prepare("SELECT * FROM games WHERE id = ?")
      .get(id) as SqlRow | undefined;
    return row ? gameFromRow(row) : null;
  }

  getLatestGame(): PersistedGame | null {
    const row = this.sqlite
      .prepare("SELECT * FROM games ORDER BY updated_at DESC LIMIT 1")
      .get() as SqlRow | undefined;
    return row ? gameFromRow(row) : null;
  }

  listGames(limit = 30): GameArchiveSummary[] {
    const safeLimit = Math.max(1, Math.min(50, Math.floor(limit)));
    const rows = this.sqlite
      .prepare(`
        SELECT
          g.id,
          g.status,
          g.user_color,
          g.core_status_json,
          g.outcome_json,
          g.created_at,
          g.updated_at,
          (
            SELECT COUNT(*)
            FROM moves AS counted_move
            WHERE counted_move.game_id = g.id
              AND counted_move.is_undone = 0
          ) AS move_count,
          (
            SELECT last_move.notation
            FROM moves AS last_move
            WHERE last_move.game_id = g.id
              AND last_move.is_undone = 0
            ORDER BY last_move.ply DESC
            LIMIT 1
          ) AS last_move_notation
        FROM games AS g
        ORDER BY g.created_at DESC, g.id DESC
        LIMIT ?
      `)
      .all(safeLimit) as SqlRow[];
    return rows.map(gameArchiveSummaryFromRow);
  }

  recordMove(input: RecordMoveInput): {
    game: PersistedGame;
    move: PersistedMove;
    snapshot: EmotionSnapshot;
  } {
    return this.transaction(() => {
      const current = this.getGame(input.gameId);
      if (!current) throw new Error("GAME_NOT_FOUND");
      if (current.boardVersion !== input.expectedBoardVersion) {
        throw new Error("BOARD_VERSION_CONFLICT");
      }
      if (current.status !== "active") throw new Error("GAME_NOT_ACTIVE");
      if (current.fen !== input.move.beforeFen) {
        throw new Error("FEN_MISMATCH");
      }

      const boardVersion = current.boardVersion + 1;
      const maxPlyRow = this.sqlite
        .prepare("SELECT COALESCE(MAX(ply), 0) AS value FROM moves WHERE game_id = ?")
        .get(input.gameId) as SqlRow;
      const ply = Number(maxPlyRow.value) + 1;
      const status =
        input.move.status.state === "active" ? "active" : "finished";
      const outcome =
        status === "finished"
          ? {
              state: input.move.status.state,
              ...(input.move.status.winner
                ? { winner: input.move.status.winner }
                : {}),
            }
          : null;
      const timestamp = now();

      const update = this.sqlite
        .prepare(`
          UPDATE games
          SET fen = ?, board_version = ?, turn = ?, core_status_json = ?,
              status = ?, outcome_json = ?, affect_json = ?,
              challenge_state = ?, recovery_progress = ?, companion_plan = ?,
              updated_at = ?
          WHERE id = ? AND board_version = ?
        `)
        .run(
          input.move.afterFen,
          boardVersion,
          input.move.turn,
          JSON.stringify(input.move.status),
          status,
          outcome ? JSON.stringify(outcome) : null,
          JSON.stringify(input.affect),
          input.challengeState,
          clamp(input.recoveryProgress),
          input.companionPlan,
          timestamp,
          input.gameId,
          input.expectedBoardVersion,
        );
      if (Number(update.changes) !== 1) {
        throw new Error("BOARD_VERSION_CONFLICT");
      }

      const moveId = randomUUID();
      this.sqlite
        .prepare(`
          INSERT INTO moves (
            id, game_id, ply, board_version, actor, iccs, notation,
            before_fen, after_fen, phase, tags_json, evaluation_delta,
            reason, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `)
        .run(
          moveId,
          input.gameId,
          ply,
          boardVersion,
          input.actor,
          input.move.iccs,
          input.move.notation,
          input.move.beforeFen,
          input.move.afterFen,
          input.move.phase,
          JSON.stringify(input.move.tags),
          input.evaluationDelta ?? null,
          input.reason ?? null,
          timestamp,
        );

      const snapshotId = randomUUID();
      this.sqlite
        .prepare(`
          INSERT INTO emotion_snapshots (
            id, game_id, board_version, state_json, challenge_state,
            triggers_json, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?)
        `)
        .run(
          snapshotId,
          input.gameId,
          boardVersion,
          JSON.stringify(input.affect),
          input.challengeState,
          JSON.stringify(input.triggers),
          timestamp,
        );

      return {
        game: this.getGame(input.gameId)!,
        move: this.getMove(moveId)!,
        snapshot: {
          id: snapshotId,
          gameId: input.gameId,
          boardVersion,
          affect: input.affect,
          challengeState: input.challengeState,
          triggers: [...input.triggers],
          createdAt: timestamp,
        },
      };
    });
  }

  private getMove(id: string): PersistedMove | null {
    const row = this.sqlite
      .prepare("SELECT * FROM moves WHERE id = ?")
      .get(id) as SqlRow | undefined;
    return row ? moveFromRow(row) : null;
  }

  annotateMove(
    id: string,
    evaluationDelta: number,
    extraTags: string[] = [],
  ): PersistedMove | null {
    const current = this.getMove(id);
    if (!current) return null;
    const tags = [...new Set([...current.tags, ...extraTags])];
    this.sqlite
      .prepare(`
        UPDATE moves
        SET evaluation_delta = ?, tags_json = ?
        WHERE id = ?
      `)
      .run(evaluationDelta, JSON.stringify(tags), id);
    return this.getMove(id);
  }

  listMoves(gameId: string, includeUndone = false): PersistedMove[] {
    const query = includeUndone
      ? "SELECT * FROM moves WHERE game_id = ? ORDER BY ply"
      : "SELECT * FROM moves WHERE game_id = ? AND is_undone = 0 ORDER BY ply";
    return (this.sqlite.prepare(query).all(gameId) as SqlRow[]).map(moveFromRow);
  }

  updateAffect(input: {
    gameId: string;
    affect: AffectState;
    challengeState: ChallengeState;
    distressSignalCount: number;
    recoveryProgress: number;
    triggers: string[];
  }): PersistedGame {
    return this.transaction(() => {
      const game = this.getGame(input.gameId);
      if (!game) throw new Error("GAME_NOT_FOUND");
      const timestamp = now();
      this.sqlite
        .prepare(`
          UPDATE games
          SET affect_json = ?, challenge_state = ?, distress_signal_count = ?,
              recovery_progress = ?, updated_at = ?
          WHERE id = ?
        `)
        .run(
          JSON.stringify(input.affect),
          input.challengeState,
          Math.max(0, input.distressSignalCount),
          clamp(input.recoveryProgress),
          timestamp,
          input.gameId,
        );
      this.sqlite
        .prepare(`
          INSERT INTO emotion_snapshots (
            id, game_id, board_version, state_json, challenge_state,
            triggers_json, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?)
        `)
        .run(
          randomUUID(),
          input.gameId,
          game.boardVersion,
          JSON.stringify(input.affect),
          input.challengeState,
          JSON.stringify(input.triggers),
          timestamp,
        );
      return this.getGame(input.gameId)!;
    });
  }

  undoRound(gameId: string, expectedBoardVersion?: number): {
    game: PersistedGame;
    undone: PersistedMove[];
  } {
    return this.transaction(() => {
      const game = this.getGame(gameId);
      if (!game) throw new Error("GAME_NOT_FOUND");
      if (game.status !== "active") throw new Error("GAME_NOT_ACTIVE");
      if (
        expectedBoardVersion !== undefined &&
        expectedBoardVersion !== game.boardVersion
      ) {
        throw new Error("BOARD_VERSION_CONFLICT");
      }
      const active = this.listMoves(gameId);
      if (active.length === 0) throw new Error("NO_MOVES_TO_UNDO");
      const last = active.at(-1)!;
      const undoCount =
        last.actor === "companion" && active.length >= 2 ? 2 : 1;
      const undone = active.slice(-undoCount);
      const fen = undone[0].beforeFen;
      const positionTurn =
        undone[0].actor === "user"
          ? game.userColor
          : game.userColor === "red"
            ? "black"
            : "red";
      const version = game.boardVersion + 1;
      const ids = undone.map((move) => move.id);
      const placeholders = ids.map(() => "?").join(", ");
      this.sqlite
        .prepare(`UPDATE moves SET is_undone = 1 WHERE id IN (${placeholders})`)
        .run(...ids);
      this.sqlite
        .prepare(`
          UPDATE games
          SET fen = ?, board_version = ?, turn = ?, status = 'active',
              core_status_json = ?, outcome_json = NULL, undo_count = undo_count + 1,
              updated_at = ?
          WHERE id = ?
        `)
        .run(
          fen,
          version,
          positionTurn,
          JSON.stringify({ state: "active", check: false }),
          now(),
          gameId,
        );
      return { game: this.getGame(gameId)!, undone };
    });
  }

  syncPositionMetadata(gameId: string, position: CorePosition): PersistedGame {
    const result = this.sqlite
      .prepare(`
        UPDATE games
        SET fen = ?, turn = ?, core_status_json = ?, updated_at = ?
        WHERE id = ?
      `)
      .run(
        position.fen,
        position.turn,
        JSON.stringify(position.status),
        now(),
        gameId,
      );
    if (Number(result.changes) !== 1) throw new Error("GAME_NOT_FOUND");
    return this.getGame(gameId)!;
  }

  restartGame(
    gameId: string,
    position: CorePosition,
    expectedBoardVersion?: number,
  ): PersistedGame {
    return this.transaction(() => {
      const game = this.getGame(gameId);
      if (!game) throw new Error("GAME_NOT_FOUND");
      if (
        expectedBoardVersion !== undefined &&
        expectedBoardVersion !== game.boardVersion
      ) {
        throw new Error("BOARD_VERSION_CONFLICT");
      }
      this.sqlite
        .prepare("UPDATE moves SET is_undone = 1 WHERE game_id = ? AND is_undone = 0")
        .run(gameId);
      this.sqlite
        .prepare(`
          UPDATE games
          SET status = 'active', fen = ?, initial_fen = ?, board_version = ?,
              turn = ?, core_status_json = ?, outcome_json = NULL,
              challenge_state = 'normal', recovery_progress = 0,
              affect_json = ?, companion_plan = ?, updated_at = ?
          WHERE id = ?
        `)
        .run(
          position.fen,
          position.fen,
          game.boardVersion + 1,
          position.turn,
          JSON.stringify(position.status),
          JSON.stringify({
            ...game.affect,
            tension: 0.15,
            frustration: Math.min(game.affect.frustration, 0.18),
          }),
          "新的一盘，先看看你这次想怎么开局",
          now(),
          gameId,
        );
      return this.getGame(gameId)!;
    });
  }

  finishGameForRestart(gameId: string): PersistedGame {
    const current = this.getGame(gameId);
    if (!current) throw new Error("GAME_NOT_FOUND");
    if (current.status === "active") {
      this.sqlite
        .prepare(`
          UPDATE games
          SET status = 'finished', outcome_json = ?, updated_at = ?
          WHERE id = ?
        `)
        .run(JSON.stringify({ state: "restarted" }), now(), gameId);
    }
    return this.getGame(gameId)!;
  }

  resignGame(
    gameId: string,
    expectedBoardVersion?: number,
  ): PersistedGame {
    return this.transaction(() => {
      const game = this.getGame(gameId);
      if (!game) throw new Error("GAME_NOT_FOUND");
      if (game.status !== "active") throw new Error("GAME_NOT_ACTIVE");
      if (
        expectedBoardVersion !== undefined &&
        expectedBoardVersion !== game.boardVersion
      ) {
        throw new Error("BOARD_VERSION_CONFLICT");
      }
      const winner: Color = game.userColor === "red" ? "black" : "red";
      this.sqlite
        .prepare(`
          UPDATE games
          SET status = 'resigned', board_version = ?, outcome_json = ?,
              distress_signal_count = distress_signal_count + 1, updated_at = ?
          WHERE id = ?
        `)
        .run(
          game.boardVersion + 1,
          JSON.stringify({ state: "resigned", winner }),
          now(),
          gameId,
        );
      return this.getGame(gameId)!;
    });
  }

  addMessage(input: {
    gameId?: string | null;
    role: PersistedMessage["role"];
    kind: PersistedMessage["kind"];
    content: string;
    boardVersion?: number | null;
    expression?: Expression | null;
    stale?: boolean;
  }): PersistedMessage {
    const id = randomUUID();
    this.sqlite
      .prepare(`
        INSERT INTO messages (
          id, game_id, role, kind, content, board_version,
          expression, stale, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        id,
        input.gameId ?? null,
        input.role,
        input.kind,
        input.content,
        input.boardVersion ?? null,
        input.expression ?? null,
        input.stale ? 1 : 0,
        now(),
      );
    return this.getMessage(id)!;
  }

  private getMessage(id: string): PersistedMessage | null {
    const row = this.sqlite
      .prepare("SELECT * FROM messages WHERE id = ?")
      .get(id) as SqlRow | undefined;
    return row ? messageFromRow(row) : null;
  }

  listMessages(gameId: string, limit = 30): PersistedMessage[] {
    const rows = this.sqlite
      .prepare(`
        SELECT * FROM (
          SELECT current_message.*, current_message.rowid AS storage_order
          FROM messages AS current_message
          WHERE current_message.game_id = ?
            AND current_message.stale = 0
            AND NOT EXISTS (
              SELECT 1
              FROM moves AS undone_move
              WHERE undone_move.game_id = current_message.game_id
                AND undone_move.board_version = current_message.board_version
                AND undone_move.is_undone = 1
            )
          ORDER BY current_message.created_at DESC, current_message.rowid DESC
          LIMIT ?
        ) ORDER BY created_at, storage_order
      `)
      .all(gameId, Math.max(1, Math.min(200, Math.floor(limit)))) as SqlRow[];
    return rows.map(messageFromRow);
  }

  latestVisibleChatUserMessage(gameId: string): PersistedMessage | null {
    const row = this.sqlite
      .prepare(`
        SELECT current_message.*
        FROM messages AS current_message
        WHERE current_message.game_id = ?
          AND current_message.role = 'user'
          AND current_message.kind = 'chat'
          AND current_message.stale = 0
          AND NOT EXISTS (
            SELECT 1
            FROM moves AS undone_move
            WHERE undone_move.game_id = current_message.game_id
              AND undone_move.board_version = current_message.board_version
              AND undone_move.is_undone = 1
          )
        ORDER BY current_message.created_at DESC, current_message.rowid DESC
        LIMIT 1
      `)
      .get(gameId) as SqlRow | undefined;
    return row ? messageFromRow(row) : null;
  }

  listMessagesThroughVersion(
    gameId: string,
    maxBoardVersion: number,
    limit = 30,
  ): PersistedMessage[] {
    const rows = this.sqlite
      .prepare(`
        SELECT * FROM (
          SELECT current_message.*, current_message.rowid AS storage_order
          FROM messages AS current_message
          WHERE current_message.game_id = ?
            AND current_message.stale = 0
            AND current_message.board_version IS NOT NULL
            AND current_message.board_version >= 0
            AND current_message.board_version <= ?
            AND NOT EXISTS (
              SELECT 1
              FROM moves AS undone_move
              WHERE undone_move.game_id = current_message.game_id
                AND undone_move.board_version = current_message.board_version
                AND undone_move.is_undone = 1
            )
          ORDER BY current_message.created_at DESC, current_message.rowid DESC
          LIMIT ?
        ) ORDER BY created_at, storage_order
      `)
      .all(
        gameId,
        Math.max(0, Math.floor(maxBoardVersion)),
        Math.max(1, Math.min(200, Math.floor(limit))),
      ) as SqlRow[];
    return rows.map(messageFromRow);
  }

  addMemory(input: {
    kind: MemoryRecord["kind"];
    content: string;
    sourceGameId?: string | null;
    importance?: number;
  }): MemoryRecord {
    const id = randomUUID();
    const timestamp = now();
    this.sqlite
      .prepare(`
        INSERT INTO memories (
          id, kind, content, source_game_id, importance, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        id,
        input.kind,
        input.content,
        input.sourceGameId ?? null,
        clamp(input.importance ?? 0.5),
        timestamp,
        timestamp,
      );
    return this.getMemory(id)!;
  }

  getMemory(id: string): MemoryRecord | null {
    const row = this.sqlite
      .prepare("SELECT * FROM memories WHERE id = ?")
      .get(id) as SqlRow | undefined;
    return row ? memoryFromRow(row) : null;
  }

  listMemories(input: {
    kind?: MemoryRecord["kind"];
    limit?: number;
  } = {}): MemoryRecord[] {
    const limit = Math.max(1, Math.min(500, Math.floor(input.limit ?? 100)));
    const rows = input.kind
      ? (this.sqlite
          .prepare(`
            SELECT * FROM memories
            WHERE kind = ?
            ORDER BY importance DESC, updated_at DESC
            LIMIT ?
          `)
          .all(input.kind, limit) as SqlRow[])
      : (this.sqlite
          .prepare(`
            SELECT * FROM memories
            ORDER BY importance DESC, updated_at DESC
            LIMIT ?
          `)
          .all(limit) as SqlRow[]);
    return rows.map(memoryFromRow);
  }

  updateMemory(
    id: string,
    patch: {
      kind?: MemoryRecord["kind"];
      content?: string;
      importance?: number;
    },
  ): MemoryRecord | null {
    const current = this.getMemory(id);
    if (!current) return null;
    this.sqlite
      .prepare(`
        UPDATE memories
        SET kind = ?, content = ?, importance = ?, updated_at = ?
        WHERE id = ?
      `)
      .run(
        patch.kind ?? current.kind,
        patch.content ?? current.content,
        clamp(patch.importance ?? current.importance),
        now(),
        id,
      );
    return this.getMemory(id);
  }

  deleteMemory(id: string): boolean {
    const result = this.sqlite
      .prepare("DELETE FROM memories WHERE id = ?")
      .run(id);
    return Number(result.changes) === 1;
  }

  clearMemories(): number {
    const result = this.sqlite.prepare("DELETE FROM memories").run();
    return Number(result.changes);
  }

  saveOpeningImport(input: {
    format: OpeningImportRecord["format"];
    sourceName: string;
    status: OpeningImportRecord["status"];
    initialFen?: string | null;
    moves: string[];
    error?: string | null;
    positions?: Array<{ fen: string; move: string }>;
  }): OpeningImportRecord {
    return this.transaction(() => {
      const id = randomUUID();
      const timestamp = now();
      this.sqlite
        .prepare(`
          INSERT INTO opening_imports (
            id, format, source_name, status, initial_fen,
            moves_json, error, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        `)
        .run(
          id,
          input.format,
          input.sourceName,
          input.status,
          input.initialFen ?? null,
          JSON.stringify(input.moves),
          input.error ?? null,
          timestamp,
        );

      if (input.status === "valid") {
        const upsert = this.sqlite.prepare(`
          INSERT INTO opening_moves (position_key, move, frequency, updated_at)
          VALUES (?, ?, 1, ?)
          ON CONFLICT(position_key, move) DO UPDATE SET
            frequency = opening_moves.frequency + 1,
            updated_at = excluded.updated_at
        `);
        for (const position of input.positions ?? []) {
          upsert.run(
            fenPositionKey(position.fen),
            position.move.toLowerCase(),
            timestamp,
          );
        }
      }

      const row = this.sqlite
        .prepare("SELECT * FROM opening_imports WHERE id = ?")
        .get(id) as SqlRow;
      return openingImportFromRow(row);
    });
  }

  listOpeningImports(limit = 50): OpeningImportRecord[] {
    const rows = this.sqlite
      .prepare(`
        SELECT * FROM opening_imports
        ORDER BY created_at DESC
        LIMIT ?
      `)
      .all(Math.max(1, Math.min(500, Math.floor(limit)))) as SqlRow[];
    return rows.map(openingImportFromRow);
  }

  openingCandidates(fen: string, limit = 8): OpeningCandidate[] {
    const rows = this.sqlite
      .prepare(`
        SELECT move, frequency
        FROM opening_moves
        WHERE position_key = ?
        ORDER BY frequency DESC, move
        LIMIT ?
      `)
      .all(
        fenPositionKey(fen),
        Math.max(1, Math.min(32, Math.floor(limit))),
      ) as SqlRow[];
    return rows.map((row) => ({
      move: String(row.move),
      weight: Math.max(1, Number(row.frequency)),
    }));
  }

  getProviderConfig(): ProviderConfig {
    const row = this.sqlite
      .prepare("SELECT value_json FROM settings WHERE key = 'provider'")
      .get() as SqlRow | undefined;
    const stored = row
      ? parseJson<Partial<ProviderConfig>>(row.value_json, {})
      : {};
    return {
      baseUrl: stored.baseUrl ?? DEFAULT_PROVIDER_CONFIG.baseUrl,
      model: stored.model ?? DEFAULT_PROVIDER_CONFIG.model,
      timeoutMs: stored.timeoutMs ?? DEFAULT_PROVIDER_CONFIG.timeoutMs,
    };
  }

  setProviderConfig(config: ProviderConfig): ProviderConfig {
    this.sqlite
      .prepare(`
        INSERT INTO settings (key, value_json, updated_at)
        VALUES ('provider', ?, ?)
        ON CONFLICT(key) DO UPDATE SET
          value_json = excluded.value_json,
          updated_at = excluded.updated_at
      `)
      .run(JSON.stringify(config), now());
    return this.getProviderConfig();
  }

  getPikafishConfig(): PikafishConfig {
    const row = this.sqlite
      .prepare("SELECT value_json FROM settings WHERE key = 'pikafish'")
      .get() as SqlRow | undefined;
    const stored = row
      ? parseJson<Partial<PikafishConfig>>(row.value_json, {})
      : {};
    const integerOrDefault = (
      value: unknown,
      fallback: number,
      min: number,
      max: number,
    ): number =>
      Number.isInteger(value) && (value as number) >= min && (value as number) <= max
        ? (value as number)
        : fallback;
    return {
      enabled:
        typeof stored.enabled === "boolean"
          ? stored.enabled
          : DEFAULT_PIKAFISH_CONFIG.enabled,
      threads: integerOrDefault(
        stored.threads,
        DEFAULT_PIKAFISH_CONFIG.threads,
        1,
        16,
      ),
      hashMb: integerOrDefault(
        stored.hashMb,
        DEFAULT_PIKAFISH_CONFIG.hashMb,
        16,
        2048,
      ),
      moveTimeMs: integerOrDefault(
        stored.moveTimeMs,
        DEFAULT_PIKAFISH_CONFIG.moveTimeMs,
        50,
        5000,
      ),
      multiPv: integerOrDefault(
        stored.multiPv,
        DEFAULT_PIKAFISH_CONFIG.multiPv,
        2,
        8,
      ),
      guidePlies: integerOrDefault(
        stored.guidePlies,
        DEFAULT_PIKAFISH_CONFIG.guidePlies,
        1,
        16,
      ),
    };
  }

  setPikafishConfig(config: PikafishConfig): PikafishConfig {
    this.sqlite
      .prepare(`
        INSERT INTO settings (key, value_json, updated_at)
        VALUES ('pikafish', ?, ?)
        ON CONFLICT(key) DO UPDATE SET
          value_json = excluded.value_json,
          updated_at = excluded.updated_at
      `)
      .run(JSON.stringify(config), now());
    return this.getPikafishConfig();
  }

  getConsiderateMode(fallback = true): boolean {
    const row = this.sqlite
      .prepare("SELECT value_json FROM settings WHERE key = 'companion'")
      .get() as SqlRow | undefined;
    if (!row) return fallback;
    const stored = parseJson<{ empathyEnabled?: unknown }>(row.value_json, {});
    return typeof stored.empathyEnabled === "boolean"
      ? stored.empathyEnabled
      : fallback;
  }

  setConsiderateMode(empathyEnabled: boolean): boolean {
    this.sqlite
      .prepare(`
        INSERT INTO settings (key, value_json, updated_at)
        VALUES ('companion', ?, ?)
        ON CONFLICT(key) DO UPDATE SET
          value_json = excluded.value_json,
          updated_at = excluded.updated_at
      `)
      .run(JSON.stringify({ empathyEnabled }), now());
    return this.getConsiderateMode(empathyEnabled);
  }

  getRelationshipSummary(): RelationshipSummary {
    const row = this.sqlite
      .prepare("SELECT value_json, updated_at FROM settings WHERE key = 'relationship'")
      .get() as SqlRow | undefined;
    const stored = row
      ? parseJson<Partial<RelationshipSummary>>(row.value_json, {})
      : {};
    return {
      familiarity: clamp(stored.familiarity ?? 0),
      trust: clamp(stored.trust ?? 0),
      sharedGames: Math.max(0, Math.floor(stored.sharedGames ?? 0)),
      summary:
        typeof stored.summary === "string" && stored.summary.trim()
          ? stored.summary
          : "你们刚开始一起下棋，还在慢慢熟悉彼此。",
      updatedAt: row ? String(row.updated_at) : now(),
    };
  }

  advanceRelationship(summary: string): RelationshipSummary {
    const current = this.getRelationshipSummary();
    const next: RelationshipSummary = {
      familiarity: clamp(current.familiarity + 0.018),
      trust: clamp(current.trust + 0.01),
      sharedGames: current.sharedGames + 1,
      summary,
      updatedAt: now(),
    };
    this.sqlite
      .prepare(`
        INSERT INTO settings (key, value_json, updated_at)
        VALUES ('relationship', ?, ?)
        ON CONFLICT(key) DO UPDATE SET
          value_json = excluded.value_json,
          updated_at = excluded.updated_at
      `)
      .run(JSON.stringify(next), next.updatedAt);
    return this.getRelationshipSummary();
  }

  clearAllData(): void {
    this.transaction(() => {
      this.sqlite.exec(`
        DELETE FROM emotion_snapshots;
        DELETE FROM messages;
        DELETE FROM moves;
        DELETE FROM memories;
        DELETE FROM games;
        DELETE FROM opening_moves;
        DELETE FROM opening_imports;
        DELETE FROM settings;
      `);
    });
  }
}
