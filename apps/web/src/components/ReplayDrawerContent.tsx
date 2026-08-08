import { useEffect, useRef } from "react";
import type { GameArchiveItem, GameSnapshot } from "../types";
import { qualitativeMoveReview } from "../replay";

function formatGameDate(value: string) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "时间未知";
  return date.toLocaleString("zh-CN", {
    month: "numeric",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function archiveOutcome(game: GameArchiveItem) {
  if (game.status === "active") return "进行中";
  if (game.status === "resigned") return "已认输";
  if (game.coreStatus.winner === "red") return "红方胜";
  if (game.coreStatus.winner === "black") return "黑方胜";
  if (game.coreStatus.state === "draw-repetition" || game.coreStatus.state === "stalemate") return "和棋";
  if (game.outcome?.state === "restarted") return "已重赛";
  return "已结束";
}

export function ReplayDrawerContent({
  currentGame,
  replayGame,
  replayIndex,
  active,
  archive,
  loadingArchive,
  loadingGameId,
  onStartCurrent,
  onLoadHistory,
  onSelectMove,
}: {
  currentGame: GameSnapshot;
  replayGame: GameSnapshot;
  replayIndex: number;
  active: boolean;
  archive: GameArchiveItem[];
  loadingArchive: boolean;
  loadingGameId: string | null;
  onStartCurrent: (index: number) => void;
  onLoadHistory: (gameId: string) => void;
  onSelectMove: (index: number) => void;
}) {
  const currentMoveRef = useRef<HTMLButtonElement>(null);
  const oldGames = archive.filter((item) => item.id !== currentGame.id);

  useEffect(() => {
    if (!active) return;
    const timer = window.setTimeout(() => {
      currentMoveRef.current?.scrollIntoView({ block: "center" });
    }, 40);
    return () => window.clearTimeout(timer);
  }, [active, replayGame.id, replayIndex]);

  return (
    <div className="replay-drawer-content">
      <p className="drawer-intro">从开局逐手回看。复盘只读，不会改动正在进行的棋局，也不会重新生成台词。</p>

      <section className="current-game-card" aria-labelledby="current-game-title">
        <div>
          <span>当前对局</span>
          <strong id="current-game-title">{currentGame.moves.length} 手 · {currentGame.status === "playing" ? "进行中" : "已结束"}</strong>
          <small>{currentGame.moves.at(-1)?.notation ? `最后：${currentGame.moves.at(-1)?.notation}` : "还没有落子"}</small>
        </div>
        <button type="button" disabled={currentGame.moves.length === 0} onClick={() => onStartCurrent(0)}>
          从开局复盘
        </button>
      </section>

      <section className="archive-section" aria-labelledby="archive-title">
        <div className="drawer-section-title">
          <span id="archive-title">往局</span>
          <small>{loadingArchive ? "正在整理…" : `${oldGames.length} 盘`}</small>
        </div>
        {oldGames.length === 0 ? (
          <p className="archive-empty">重赛或结束一盘后，旧棋局会留在这里。</p>
        ) : (
          <div className="game-history-list">
            {oldGames.map((item) => (
              <button
                type="button"
                key={item.id}
                className={replayGame.id === item.id ? "is-selected" : ""}
                aria-current={replayGame.id === item.id ? "true" : undefined}
                disabled={loadingGameId === item.id || item.moveCount === 0}
                onClick={() => onLoadHistory(item.id)}
              >
                <span className="history-date">{formatGameDate(item.createdAt)}</span>
                <strong>{archiveOutcome(item)} · {item.moveCount} 手</strong>
                <small>{loadingGameId === item.id ? "正在读取…" : item.lastMoveNotation ? `最后：${item.lastMoveNotation}` : "空棋谱"}</small>
              </button>
            ))}
          </div>
        )}
      </section>

      <section className="replay-moves-section" aria-labelledby="replay-moves-title">
        <div className="drawer-section-title">
          <span id="replay-moves-title">{replayGame.id === currentGame.id ? "本局着法" : "所选往局"}</span>
          <small>{replayGame.moves.length} 手</small>
        </div>
        {replayGame.moves.length === 0 ? (
          <div className="drawer-empty compact">
            <span>棋谱还是空的</span>
            <p>第一步落下后，每个来回都会排在这里。</p>
          </div>
        ) : (
          <ol className="move-list replay-move-list">
            <li className="opening-row">
              <span>0</span>
              <button
                ref={replayIndex === 0 ? currentMoveRef : undefined}
                className={replayIndex === 0 ? "is-current" : ""}
                aria-current={replayIndex === 0 ? "step" : undefined}
                type="button"
                onClick={() => onSelectMove(0)}
              >
                开局位置
              </button>
            </li>
            {Array.from({ length: Math.ceil(replayGame.moves.length / 2) }, (_, row) => {
              const redIndex = row * 2 + 1;
              const blackIndex = row * 2 + 2;
              const red = replayGame.moves[redIndex - 1];
              const black = replayGame.moves[blackIndex - 1];
              return (
                <li key={row}>
                  <span>{row + 1}</span>
                  {[{ move: red, index: redIndex }, { move: black, index: blackIndex }].map(({ move, index }) => {
                    if (!move) return <span className="move-placeholder" key={index}>…</span>;
                    const review = qualitativeMoveReview(move);
                    const active = replayIndex === index;
                    return (
                      <button
                        key={move.id ?? `${move.iccs}-${index}`}
                        ref={active ? currentMoveRef : undefined}
                        className={active ? "is-current" : ""}
                        aria-current={active ? "step" : undefined}
                        type="button"
                        title={review.label}
                        onClick={() => onSelectMove(index)}
                      >
                        <span>{move.notation}</span>
                        {review.label !== "稳健" ? <i className={`is-${review.tone}`}>{review.label}</i> : null}
                      </button>
                    );
                  })}
                </li>
              );
            })}
          </ol>
        )}
      </section>
    </div>
  );
}
