import {
  BoundedRationalPlayer,
  XiangqiGame,
  type Color,
  type GameStatus,
} from "../src/index.ts";

const DEFAULT_GAMES = 200;
const DEFAULT_MAX_PLIES = 180;
const DEFAULT_SEED = 0x5eedcafe;

type TerminalReason = Exclude<GameStatus["state"], "active"> | "ply-limit";

interface SimulationOptions {
  games: number;
  maxPlies: number;
  seed: number;
}

interface GameResult {
  gameNumber: number;
  plies: number;
  terminalReason: TerminalReason;
  winner?: Color;
}

function seededRandom(seed: number): () => number {
  let value = seed >>> 0;
  return () => {
    value = (Math.imul(value, 1_664_525) + 1_013_904_223) >>> 0;
    return value / 0x1_0000_0000;
  };
}

function mixedSeed(baseSeed: number, gameNumber: number, stream: number): number {
  let value = (baseSeed ^ Math.imul(gameNumber, 0x9e37_79b9) ^ stream) >>> 0;
  value = Math.imul(value ^ (value >>> 16), 0x85eb_ca6b) >>> 0;
  value = Math.imul(value ^ (value >>> 13), 0xc2b2_ae35) >>> 0;
  return (value ^ (value >>> 16)) >>> 0;
}

function positiveInteger(name: string, value: string): number {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new Error(`${name} must be a positive integer; received ${value}`);
  }
  return parsed;
}

function parseOptions(argv: readonly string[]): SimulationOptions {
  const options: SimulationOptions = {
    games: DEFAULT_GAMES,
    maxPlies: DEFAULT_MAX_PLIES,
    seed: DEFAULT_SEED,
  };

  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    const value = argv[index + 1];
    if (argument === "--games" && value) {
      options.games = positiveInteger("--games", value);
      index += 1;
    } else if (argument === "--max-plies" && value) {
      options.maxPlies = positiveInteger("--max-plies", value);
      index += 1;
    } else if (argument === "--seed" && value) {
      const parsed = Number(value);
      if (!Number.isInteger(parsed) || parsed < 0 || parsed > 0xffff_ffff) {
        throw new Error(`--seed must be a uint32; received ${value}`);
      }
      options.seed = parsed >>> 0;
      index += 1;
    } else {
      throw new Error(`Unknown or incomplete argument: ${argument}`);
    }
  }
  return options;
}

function terminalResult(
  gameNumber: number,
  game: XiangqiGame,
  maxPlies: number,
): GameResult {
  const status = game.status();
  if (status.state === "active") {
    if (game.ply !== maxPlies) {
      throw new Error(
        `game ${gameNumber}: active before ply limit (${game.ply}/${maxPlies})`,
      );
    }
    return {
      gameNumber,
      plies: game.ply,
      terminalReason: "ply-limit",
    };
  }
  return {
    gameNumber,
    plies: game.ply,
    terminalReason: status.state,
    ...(status.state === "draw-repetition" ? {} : { winner: status.winner }),
  };
}

function playGame(options: SimulationOptions, gameNumber: number): GameResult {
  const game = new XiangqiGame();
  const userRandom = seededRandom(mixedSeed(options.seed, gameNumber, 0x7573_6572));
  const companion = new BoundedRationalPlayer({
    random: seededRandom(mixedSeed(options.seed, gameNumber, 0x4453_0001)),
  });

  while (game.ply < options.maxPlies) {
    const status = game.status();
    if (status.state !== "active") {
      break;
    }

    let move: string;
    if (game.turn === "red") {
      const legalMoves = game.legalMoves();
      const selected = legalMoves[Math.floor(userRandom() * legalMoves.length)];
      if (!selected) {
        throw new Error(
          `game ${gameNumber}, ply ${game.ply + 1}: active user turn had no legal move`,
        );
      }
      move = selected.iccs;
    } else {
      const selected = companion.selectMove(game, { state: "normal" });
      if (!selected) {
        throw new Error(
          `game ${gameNumber}, ply ${game.ply + 1}: companion returned no move`,
        );
      }
      move = selected.move.iccs;
    }

    const applied = game.move(move);
    if (!applied) {
      throw new Error(
        `game ${gameNumber}, ply ${game.ply + 1}: selected illegal move ${move}`,
      );
    }
    if (applied.ply !== game.ply || applied.afterFen !== game.fen()) {
      throw new Error(
        `game ${gameNumber}, ply ${game.ply}: move record and authoritative position diverged`,
      );
    }
  }

  return terminalResult(gameNumber, game, options.maxPlies);
}

function summarize(options: SimulationOptions, results: readonly GameResult[], elapsedMs: number): void {
  const terminalCounts: Record<TerminalReason, number> = {
    checkmate: 0,
    stalemate: 0,
    "general-captured": 0,
    "draw-repetition": 0,
    "ply-limit": 0,
  };
  const winnerCounts: Record<Color, number> = { red: 0, black: 0 };
  let totalPlies = 0;
  let minimumPlies = Number.POSITIVE_INFINITY;
  let maximumPlies = 0;

  for (const result of results) {
    terminalCounts[result.terminalReason] += 1;
    if (result.winner) {
      winnerCounts[result.winner] += 1;
    }
    totalPlies += result.plies;
    minimumPlies = Math.min(minimumPlies, result.plies);
    maximumPlies = Math.max(maximumPlies, result.plies);
  }

  const report = {
    verdict: "PASS",
    seed: `0x${options.seed.toString(16).padStart(8, "0")}`,
    games: results.length,
    maxPliesPerGame: options.maxPlies,
    crashes: 0,
    illegalMoves: 0,
    totalPlies,
    averagePlies: Number((totalPlies / results.length).toFixed(2)),
    minimumPlies,
    maximumPlies,
    terminalCounts,
    winnerCounts,
    elapsedMs: Math.round(elapsedMs),
  };

  console.log("\nCasual Xiangqi simulation acceptance");
  console.log(JSON.stringify(report, null, 2));
}

function main(): void {
  const options = parseOptions(process.argv.slice(2));
  const results: GameResult[] = [];
  const startedAt = performance.now();
  const progressInterval = Math.max(1, Math.min(25, Math.ceil(options.games / 4)));

  console.log(
    `Running ${options.games} deterministic games (seed=0x${options.seed.toString(16).padStart(8, "0")}, max=${options.maxPlies} plies)`,
  );
  for (let gameNumber = 1; gameNumber <= options.games; gameNumber += 1) {
    results.push(playGame(options, gameNumber));
    if (gameNumber % progressInterval === 0 || gameNumber === options.games) {
      console.log(
        `  completed ${gameNumber}/${options.games} games in ${((performance.now() - startedAt) / 1_000).toFixed(1)}s`,
      );
    }
  }

  summarize(options, results, performance.now() - startedAt);
}

try {
  main();
} catch (error) {
  console.error("\nCasual Xiangqi simulation acceptance: FAIL");
  console.error(error instanceof Error ? error.stack ?? error.message : error);
  process.exitCode = 1;
}
