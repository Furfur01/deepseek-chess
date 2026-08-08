import type { GameEvent, GamePhase, MoveRecord } from "./types.ts";

export function gameEventFromMove(
  move: MoveRecord,
  boardVersion: number,
  phase: GamePhase,
  evaluationDelta?: number,
): GameEvent {
  const tags: string[] = [];
  if (move.captured) {
    tags.push("capture");
  }
  if (move.givesCheck) {
    tags.push("check");
  }
  if (!move.captured && !move.givesCheck) {
    tags.push("quiet");
  }
  return {
    boardVersion,
    beforeFen: move.beforeFen,
    afterFen: move.afterFen,
    move: move.iccs,
    phase,
    tags,
    evaluationDelta,
  };
}
