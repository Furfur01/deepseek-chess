export function ReplayControls({
  index,
  total,
  playing,
  moveLabel,
  reviewLabel,
  reviewTone = "neutral",
  sourceLabel,
  onSeek,
  onTogglePlay,
  onOpenRecord,
  onExit,
}: {
  index: number;
  total: number;
  playing: boolean;
  moveLabel: string;
  reviewLabel?: string;
  reviewTone?: "positive" | "warning" | "negative" | "critical" | "neutral";
  sourceLabel: string;
  onSeek: (index: number) => void;
  onTogglePlay: () => void;
  onOpenRecord: () => void;
  onExit: () => void;
}) {
  return (
    <div className="replay-controls" aria-label="复盘控制">
      <div className="replay-summary" aria-live="polite">
        <span className="replay-source">{sourceLabel}</span>
        <strong>{index === 0 ? "开局位置" : `第 ${index} / ${total} 手 · ${moveLabel}`}</strong>
        {reviewLabel ? (
          <span className={`review-badge is-${reviewTone}`}>{reviewLabel}</span>
        ) : null}
      </div>

      <div className="replay-transport">
        <button type="button" title="回到开局 (Home)" aria-label="回到开局" disabled={index === 0} onClick={() => onSeek(0)}>
          |‹
        </button>
        <button type="button" title="上一手 (左方向键)" aria-label="上一手" disabled={index === 0} onClick={() => onSeek(index - 1)}>
          ‹
        </button>
        <button
          className="replay-play"
          type="button"
          aria-pressed={playing}
          aria-label={playing ? "暂停自动播放" : "自动播放棋谱"}
          title="播放或暂停 (空格)"
          disabled={total === 0}
          onClick={onTogglePlay}
        >
          {playing ? "暂停" : "播放"}
        </button>
        <button type="button" title="下一手 (右方向键)" aria-label="下一手" disabled={index >= total} onClick={() => onSeek(index + 1)}>
          ›
        </button>
        <button type="button" title="跳到终局 (End)" aria-label="跳到终局" disabled={index >= total} onClick={() => onSeek(total)}>
          ›|
        </button>
      </div>

      <label className="replay-slider">
        <span className="sr-only">复盘进度，第 {index} 手，共 {total} 手</span>
        <input
          type="range"
          min={0}
          max={Math.max(0, total)}
          value={index}
          disabled={total === 0}
          onChange={(event) => onSeek(Number(event.target.value))}
        />
      </label>

      <div className="replay-actions">
        <button type="button" onClick={onOpenRecord}>棋谱</button>
        <button className="replay-exit" type="button" onClick={onExit}>退出复盘</button>
      </div>
    </div>
  );
}
