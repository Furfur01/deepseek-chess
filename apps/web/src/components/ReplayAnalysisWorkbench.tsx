import {
  analysisClassificationLabel,
  analysisClassificationSymbol,
  buildAnalysisChartPoints,
  formatAnalysisScore,
  redAdvantagePercent,
  type AnalysisClassification,
  type AnalysisScorePoint,
} from "../replay-analysis";

export type AnalysisCandidateView = {
  rank: number;
  move: string;
  notation: string;
  scoreCp: number | null;
  mate?: number | null;
  line: Array<{ move: string; notation: string }>;
};

export type AnalysisMoveView = {
  frameIndex: number;
  side: "red" | "black";
  playedMove: string;
  playedNotation: string;
  bestMove?: string;
  bestNotation?: string;
  scoreCp: number | null;
  mate?: number | null;
  redExpected?: number | null;
  lossCp?: number | null;
  expectedLoss?: number | null;
  depth?: number | null;
  nodes?: number | null;
  classification: AnalysisClassification;
  candidates: AnalysisCandidateView[];
};

export type AnalysisPositionView = AnalysisScorePoint & {
  turn: "red" | "black";
  depth?: number | null;
  nodes?: number | null;
  candidates: AnalysisCandidateView[];
};

export type AnalysisSideStats = Record<
  "best" | "excellent" | "good" | "inaccuracy" | "mistake" | "blunder",
  number
>;

export type ReplayAnalysisView = {
  state: "idle" | "queued" | "running" | "complete" | "degraded" | "failed" | "stale";
  progress: number;
  totalFrames: number;
  points: AnalysisScorePoint[];
  positions: AnalysisPositionView[];
  moves: AnalysisMoveView[];
  red: AnalysisSideStats;
  black: AnalysisSideStats;
  powerProfile?: "max";
  threadsUsed?: number;
  threadsAvailable?: number;
};

const EMPTY_STATS: AnalysisSideStats = {
  best: 0,
  excellent: 0,
  good: 0,
  inaccuracy: 0,
  mistake: 0,
  blunder: 0,
};

function AdvantageMeter({
  scoreCp,
  mate,
  redExpected,
}: {
  scoreCp: number | null;
  mate?: number | null;
  redExpected?: number | null;
}) {
  const hasKnownScore =
    (mate !== undefined && mate !== null && Number.isFinite(mate) && mate !== 0) ||
    (redExpected !== undefined && redExpected !== null && Number.isFinite(redExpected)) ||
    (scoreCp !== null && Number.isFinite(scoreCp));
  const redPercent = redAdvantagePercent(scoreCp, mate, redExpected);
  return (
    <div
      className={`analysis-advantage${hasKnownScore ? "" : " is-unknown"}`}
      aria-label={`当前局面：${hasKnownScore ? formatAnalysisScore(scoreCp, mate) : "等待分析"}`}
    >
      <div className="advantage-labels">
        <span>红</span>
        <strong>{hasKnownScore ? formatAnalysisScore(scoreCp, mate) : "等待分析"}</strong>
        <span>黑</span>
      </div>
      <div className="advantage-track">
        {hasKnownScore ? (
          <>
            <i className="advantage-red" style={{ width: `${redPercent}%` }} />
            <i className="advantage-black" style={{ width: `${100 - redPercent}%` }} />
          </>
        ) : <span aria-hidden="true" />}
      </div>
    </div>
  );
}

function ScoreChart({
  points,
  moves,
  totalFrames,
  activeIndex,
  onSeek,
}: {
  points: AnalysisScorePoint[];
  moves: AnalysisMoveView[];
  totalFrames: number;
  activeIndex: number;
  onSeek: (index: number) => void;
}) {
  const chart = buildAnalysisChartPoints(points, 320, 54, totalFrames - 1)
    .sort((a, b) => a.frameIndex - b.frameIndex);
  if (chart.length === 0) {
    return (
      <div className="analysis-chart is-empty" aria-label="整局优势变化，等待首个分析点">
        <p>等待首个分析点</p>
      </div>
    );
  }
  const firstFrame = chart.at(0)!.frameIndex;
  const lastFrame = chart.at(-1)!.frameIndex;
  const fullGameLastFrame = Math.max(lastFrame, totalFrames - 1);
  const sliderValue = Math.max(0, Math.min(fullGameLastFrame, activeIndex));
  const activePoint = chart.find((point) => point.frameIndex === activeIndex);
  const moveByFrame = new Map(moves.map((move) => [move.frameIndex, move]));
  const path = chart.map((point, index) => `${index === 0 ? "M" : "L"}${point.x},${point.y}`).join(" ");

  function seekByKey(key: string) {
    if (key === "Home") return firstFrame;
    if (key === "End") return lastFrame;
    if (key === "ArrowLeft" || key === "ArrowDown") {
      return [...chart].reverse().find((point) => point.frameIndex < activeIndex)?.frameIndex ?? firstFrame;
    }
    if (key === "ArrowRight" || key === "ArrowUp") {
      return chart.find((point) => point.frameIndex > activeIndex)?.frameIndex ?? lastFrame;
    }
    return null;
  }

  function pointDescription(point: (typeof chart)[number]) {
    const move = moveByFrame.get(point.frameIndex);
    const details = move
      ? `；实战 ${move.playedNotation}；最佳 ${move.bestNotation ?? "待定"}；${analysisClassificationLabel(move.classification)}${analysisClassificationSymbol(move.classification)}`
      : "";
    return `第 ${point.frameIndex} 手，${formatAnalysisScore(point.scoreCp, point.mate)}${details}`;
  }

  return (
    <div
      className="analysis-chart"
      role="slider"
      tabIndex={0}
      aria-label="整局优势变化，可点击或用方向键跳转"
      aria-valuemin={0}
      aria-valuemax={fullGameLastFrame}
      aria-valuenow={sliderValue}
      aria-valuetext={activePoint ? pointDescription(activePoint) : `第 ${activeIndex} 手，等待该手分析`}
      onKeyDown={(event) => {
        const target = seekByKey(event.key);
        if (target === null) return;
        event.preventDefault();
        onSeek(target);
      }}
    >
      <svg viewBox="0 0 320 54" preserveAspectRatio="none">
        <line className="analysis-even-line" x1="0" y1="27" x2="320" y2="27" />
        {path ? <path className="analysis-score-line" d={path} /> : null}
        {chart.map((point) => (
          <g key={point.frameIndex} className="analysis-chart-point" onClick={() => onSeek(point.frameIndex)}>
            <title>{pointDescription(point)}</title>
            <circle className="analysis-point-hit" cx={point.x} cy={point.y} r="8" />
            <circle
              className={`analysis-point${point.frameIndex === activeIndex ? " is-active" : ""}`}
              cx={point.x}
              cy={point.y}
              r={point.frameIndex === activeIndex ? 3.8 : 2.5}
            />
          </g>
        ))}
      </svg>
    </div>
  );
}

function Statistics({ red, black }: { red: AnalysisSideStats; black: AnalysisSideStats }) {
  const rows: Array<[keyof AnalysisSideStats, string]> = [
    ["best", "最佳"],
    ["excellent", "精准"],
    ["good", "好棋"],
    ["inaccuracy", "欠准"],
    ["mistake", "失误"],
    ["blunder", "严重"],
  ];
  return (
    <div className="analysis-statistics" aria-label="双方着法分类统计">
      <div className="analysis-stat-head"><span>红</span><strong>着法分类</strong><span>黑</span></div>
      {rows.map(([key, label]) => (
        <div key={key}><span>{red[key]}</span><i>{label}</i><span>{black[key]}</span></div>
      ))}
    </div>
  );
}

function CandidateLines({ candidates }: { candidates: AnalysisCandidateView[] }) {
  if (candidates.length === 0) {
    return <p className="analysis-empty-detail">这一手还没有候选变化。</p>;
  }
  return (
    <ol className="analysis-candidates">
      {candidates.slice(0, 4).map((candidate) => (
        <li key={`${candidate.rank}-${candidate.move}`}>
          <b>{candidate.rank}</b>
          <div>
            <strong>{candidate.notation}</strong>
            <small>{candidate.move.toUpperCase()} · {formatAnalysisScore(candidate.scoreCp, candidate.mate)}</small>
            <p>{candidate.line.map((step) => step.notation || step.move.toUpperCase()).join("　")}</p>
          </div>
        </li>
      ))}
    </ol>
  );
}

function formatNodes(nodes: number | null | undefined) {
  if (!nodes || !Number.isFinite(nodes)) return "";
  if (nodes >= 1_000_000) return `${(nodes / 1_000_000).toFixed(1)}M 节点`;
  if (nodes >= 1_000) return `${Math.round(nodes / 1_000)}K 节点`;
  return `${Math.trunc(nodes)} 节点`;
}

function stateCopy(view: ReplayAnalysisView | null, loading: boolean, error?: string | null) {
  if (error) return "分析已停止，可重新尝试";
  if (loading || view?.state === "queued") return "分析任务正在排队";
  if (view?.state === "running") return `正在分析整局 · ${Math.round(view.progress * 100)}%`;
  if (view?.state === "complete") return "专业分析已完成";
  if (view?.state === "degraded") return "专业引擎不可用，保留基础判断";
  if (view?.state === "stale") return "棋谱已变化，旧分析已停止";
  if (view?.state === "failed") return "引擎分析暂时不可用";
  return "尚未生成专业分析";
}

export function ReplayAnalysisWorkbench({
  view,
  index,
  expanded,
  loading,
  error,
  onToggleExpanded,
  onSeek,
  onAnalyze,
  userColor,
  onAskDs,
}: {
  view: ReplayAnalysisView | null;
  index: number;
  expanded: boolean;
  loading: boolean;
  error?: string | null;
  onToggleExpanded: () => void;
  onSeek: (index: number) => void;
  onAnalyze: () => void;
  userColor: "red" | "black";
  onAskDs: () => void;
}) {
  const current = view?.moves.find((move) => move.frameIndex === index);
  const currentPosition = view?.positions.find((position) => position.frameIndex === index);
  const activePoint = currentPosition ?? view?.points.find((point) => point.frameIndex === index);
  const currentScore = activePoint?.scoreCp ?? null;
  const working = loading || (!error && (view?.state === "queued" || view?.state === "running"));
  return (
    <section className={`replay-analysis-workbench${expanded ? " is-expanded" : ""}`} aria-label="专业复盘分析">
      <div className="analysis-overview">
        <div className="analysis-heading">
          <span>PIKAFISH REVIEW</span>
          <strong>局势分析</strong>
          <small>
            {stateCopy(view, loading, error)}
            {view?.threadsUsed && view?.threadsAvailable
              ? ` · 满线程 ${view.threadsUsed}/${view.threadsAvailable}`
              : ""}
          </small>
        </div>
        <AdvantageMeter
          scoreCp={currentScore}
          mate={activePoint?.mate}
          redExpected={activePoint?.redExpected}
        />
        <ScoreChart
          points={view?.points ?? []}
          moves={view?.moves ?? []}
          totalFrames={view?.totalFrames ?? 1}
          activeIndex={index}
          onSeek={onSeek}
        />
        <div className="analysis-buttons">
          <button type="button" disabled={working} onClick={onAnalyze}>
            {working ? "分析中" : view?.state === "complete" ? "重分析" : "开始分析"}
          </button>
          <button type="button" aria-expanded={expanded} onClick={onToggleExpanded}>
            {expanded ? "收起" : "展开"}
          </button>
        </div>
      </div>

      {working ? (
        <div
          className="analysis-progress"
          role="progressbar"
          aria-label="整局分析进度"
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={Math.round((view?.progress ?? 0) * 100)}
        >
          <i style={{ width: `${Math.max(2, Math.min(100, (view?.progress ?? 0) * 100))}%` }} />
        </div>
      ) : null}
      {error ? <p className="analysis-error">{error}；仍可使用普通复盘与 DS 聊天。</p> : null}

      {current ? (
        <div className="analysis-current-summary">
          <span>{current.side === userColor ? "你" : "DS"} · {current.side === "red" ? "红" : "黑"}</span>
          <strong>{current.playedNotation}</strong>
          <i className={`is-${current.classification}`}>
            {analysisClassificationLabel(current.classification)} {analysisClassificationSymbol(current.classification)}
          </i>
          <small>
            推荐 {current.bestNotation ?? "—"}
            {current.expectedLoss !== undefined && current.expectedLoss !== null
              ? ` · 预期得分下降 ${Math.round(current.expectedLoss * 100)} 个百分点`
              : current.lossCp !== undefined && current.lossCp !== null
                ? ` · 损失 ${(Math.abs(current.lossCp) / 100).toFixed(2)}`
                : ""}
          </small>
          <button type="button" onClick={onAskDs}>问 DS</button>
        </div>
      ) : index === 0 && currentPosition ? (
        <div className="analysis-current-summary is-pending">
          <span>开局起点 · {currentPosition.turn === "red" ? "红方先行" : "黑方先行"}</span>
          <small>
            {currentPosition.candidates[0]
              ? `首选 ${currentPosition.candidates[0].notation}，可展开查看候选变化。`
              : "起始局面正在等待候选路线。"}
          </small>
          <button type="button" onClick={onAskDs}>问 DS</button>
        </div>
      ) : index > 0 ? (
        <div className="analysis-current-summary is-pending">
          <span>第 {index} 手</span>
          <small>这一手仍在等待分析，你也可以先问 DS。</small>
          <button type="button" onClick={onAskDs}>问 DS</button>
        </div>
      ) : null}

      {expanded ? (
        <div className="analysis-details" role="region" tabIndex={0} aria-label="引擎详情">
          <Statistics red={view?.red ?? EMPTY_STATS} black={view?.black ?? EMPTY_STATS} />
          <div className="analysis-current-move">
            <span>{index === 0 ? "开局位置" : "当前着法"}</span>
            {current ? (
              <>
                <div className="played-move-line">
                  <strong>{current.playedNotation}</strong>
                  <small>{current.playedMove.toUpperCase()}</small>
                  <i className={`is-${current.classification}`}>
                    {analysisClassificationLabel(current.classification)} {analysisClassificationSymbol(current.classification)}
                  </i>
                </div>
                <div className="best-move-line">
                  <span>最佳</span>
                  <strong>{current.bestNotation ?? "—"}</strong>
                  <small>{current.bestMove?.toUpperCase() ?? ""}</small>
                </div>
              </>
            ) : (
              <p className="analysis-empty-detail">
                {index === 0 ? "尚无已走着，右侧可查看开局候选。" : "选择一手棋查看对比。"}
              </p>
            )}
          </div>
          <div className="analysis-lines">
            <span>
              候选变化
              {current?.depth ? ` · 深度 ${current.depth}` : currentPosition?.depth ? ` · 深度 ${currentPosition.depth}` : ""}
              {current?.nodes ? ` · ${formatNodes(current.nodes)}` : currentPosition?.nodes ? ` · ${formatNodes(currentPosition.nodes)}` : ""}
            </span>
            <CandidateLines candidates={current ? current.candidates : currentPosition?.candidates ?? []} />
          </div>
        </div>
      ) : null}
    </section>
  );
}
