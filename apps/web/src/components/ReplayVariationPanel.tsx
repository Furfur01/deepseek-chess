import { formatAnalysisScore } from "../replay-analysis";
import type {
  ReplayVariationHint,
  ReplayVariationPosition,
  ReplayVariationPowerProfile,
  ReplayAnalysisScore,
} from "../types";

function formatNodes(nodes: number | undefined) {
  if (!nodes || !Number.isFinite(nodes)) return "";
  if (nodes >= 1_000_000) return `${(nodes / 1_000_000).toFixed(1)}M 节点`;
  if (nodes >= 1_000) return `${Math.round(nodes / 1_000)}K 节点`;
  return `${Math.trunc(nodes)} 节点`;
}

function formatVariationScore(score: ReplayAnalysisScore | null) {
  if (!score) return "—";
  return "cp" in score
    ? formatAnalysisScore(score.cp)
    : formatAnalysisScore(null, score.mate);
}

function stateCopy(
  position: ReplayVariationPosition | null,
  hint: ReplayVariationHint | null,
  pending: boolean,
  error: string | null,
) {
  if (!position) return "正在建立临时分支";
  if (pending) return "皮卡鱼正在计算当前局面";
  if (error) return "本步提示暂时不可用";
  if (hint?.state === "terminal") return "分支已经走到终局";
  if (hint?.state === "degraded") return "皮卡鱼暂时不可用";
  if (hint?.state === "complete") return "当前局面提示已更新";
  return "等待当前局面的提示";
}

export function ReplayVariationPanel({
  position,
  hint,
  pending,
  error,
  powerProfile,
  onPowerProfileChange,
  onRetry,
}: {
  position: ReplayVariationPosition | null;
  hint: ReplayVariationHint | null;
  pending: boolean;
  error: string | null;
  powerProfile: ReplayVariationPowerProfile;
  onPowerProfileChange: (profile: ReplayVariationPowerProfile) => void;
  onRetry: () => void;
}) {
  const lines = hint?.state === "complete" ? hint.lines.slice(0, 4) : [];
  const score = hint?.score ?? null;
  const engineMeta = hint
    ? [
        hint.depth ? `深度 ${hint.depth}` : null,
        formatNodes(hint.nodes),
        hint.threadsAvailable > 0
          ? `${hint.threadsUsed}/${hint.threadsAvailable} 线程`
          : null,
      ].filter(Boolean).join(" · ")
    : "";

  return (
    <section
      className="variation-guidance"
      aria-label="皮卡鱼试走提示"
      aria-busy={pending || undefined}
    >
      <div className="variation-guidance-heading">
        <span>PIKAFISH VARIATION</span>
        <strong>试走提示</strong>
        <small>{stateCopy(position, hint, pending, error)}</small>
      </div>

      <div className="variation-guidance-score">
        <span>{position ? `${position.turn === "red" ? "红" : "黑"}方待走` : "局面准备中"}</span>
        <strong>{hint ? formatVariationScore(score) : "—"}</strong>
        <small>{engineMeta || (pending ? "正在分配复盘算力" : "")}</small>
      </div>

      <div className="variation-power" aria-label="复盘计算强度">
        <button
          type="button"
          aria-pressed={powerProfile === "normal"}
          onClick={() => onPowerProfileChange("normal")}
        >
          标准
        </button>
        <button
          type="button"
          aria-pressed={powerProfile === "max"}
          onClick={() => onPowerProfileChange("max")}
        >
          拉满
        </button>
      </div>

      <div className="variation-candidate-lines">
        {lines.length > 0 ? (
          <ol>
            {lines.map((line) => (
              <li key={`${line.rank}-${line.move}`}>
                <b>{line.rank}</b>
                <div>
                  <strong>{line.moveNotation}</strong>
                  <small>{line.move.toUpperCase()} · {formatVariationScore(line.score)}</small>
                  <p>{line.pv.map((step) => step.notation || step.iccs.toUpperCase()).join("　")}</p>
                </div>
              </li>
            ))}
          </ol>
        ) : (
          <p>
            {error
              ? error
              : hint?.state === "terminal"
                ? "这个变化已经结束，没有下一步候选。"
                : pending
                  ? "候选路线算出来后，第一候选会在棋盘上显示绿色圆圈。"
                  : "当前还没有可显示的候选路线。"}
          </p>
        )}
      </div>

      {error ? (
        <button className="variation-retry" type="button" onClick={onRetry}>
          重试提示
        </button>
      ) : null}
    </section>
  );
}
