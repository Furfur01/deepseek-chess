import { useEffect, useMemo, useRef, useState } from "react";
import { api } from "../api";
import {
  replayAnalysisError,
  replayAnalysisResponseDecision,
  replayAnalysisToView,
} from "../replay-analysis-adapter";
import {
  deriveReplayBoardHint,
  type BoardReviewHint,
} from "../replay-board-hint";
import type { ReplayAnalysisReport } from "../types";
import { ReplayAnalysisWorkbench } from "./ReplayAnalysisWorkbench";

const POLL_INTERVAL_MS = 650;
const ACTIVE_STATES = new Set<ReplayAnalysisReport["state"]>(["queued", "running"]);

export type BoundReplayBoardHint = BoardReviewHint & {
  gameId: string;
  boardVersion: number;
  sessionId: number;
  analysisId: string;
  revision: number;
};

export type BoundReplayAnalysisIdentity = {
  gameId: string;
  boardVersion: number;
  analysisId: string;
};

export function replayAnalysisCancellationMatches(
  identity: BoundReplayAnalysisIdentity | null,
  expected: { gameId: string; boardVersion: number },
): identity is BoundReplayAnalysisIdentity {
  return Boolean(
    identity &&
      identity.gameId === expected.gameId &&
      identity.boardVersion === expected.boardVersion &&
      identity.analysisId.length > 0,
  );
}

export function ReplayAnalysisPanel({
  gameId,
  boardVersion,
  sessionId,
  userColor,
  index,
  actualMove,
  onSeek,
  onAskDs,
  onBoardHintChange,
}: {
  gameId: string;
  boardVersion: number;
  sessionId: number;
  userColor: "red" | "black";
  index: number;
  actualMove?: string;
  onSeek: (index: number) => void;
  onAskDs: () => void;
  onBoardHintChange: (hint: BoundReplayBoardHint | null) => void;
}) {
  const [report, setReport] = useState<ReplayAnalysisReport | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [expanded, setExpanded] = useState(false);
  const generation = useRef(0);
  const abortRef = useRef<AbortController | null>(null);
  const pollTimer = useRef<number | undefined>(undefined);
  const latestRevision = useRef(-1);
  const activeAnalysis = useRef<BoundReplayAnalysisIdentity | null>(null);

  const view = useMemo(
    () => report ? replayAnalysisToView(report) : null,
    [report],
  );
  const boardHint = useMemo<BoundReplayBoardHint | null>(() => {
    if (
      !report ||
      report.gameId !== gameId ||
      report.boardVersion !== boardVersion
    ) {
      return null;
    }
    const hint = deriveReplayBoardHint(view, index, actualMove);
    return hint ? {
      ...hint,
      gameId,
      boardVersion,
      sessionId,
      analysisId: report.analysisId,
      revision: report.revision,
    } : null;
  }, [actualMove, boardVersion, gameId, index, report, sessionId, view]);

  useEffect(() => {
    onBoardHintChange(boardHint);
  }, [boardHint, onBoardHintChange]);

  useEffect(
    () => () => onBoardHintChange(null),
    [gameId, onBoardHintChange, sessionId],
  );

  function cancelRequests() {
    generation.current += 1;
    abortRef.current?.abort();
    abortRef.current = null;
    if (pollTimer.current !== undefined) window.clearTimeout(pollTimer.current);
    pollTimer.current = undefined;
    const identity = activeAnalysis.current;
    activeAnalysis.current = null;
    if (
      replayAnalysisCancellationMatches(identity, { gameId, boardVersion })
    ) {
      void api.cancelReplayAnalysis(identity.gameId, identity.analysisId)
        .catch(() => undefined);
    }
  }

  function acceptReport(
    next: ReplayAnalysisReport,
    requestGeneration: number,
    analysisId?: string,
  ) {
    const decision = replayAnalysisResponseDecision({
      report: next,
      requestGeneration,
      currentGeneration: generation.current,
      expected: { gameId, boardVersion, analysisId },
      latestRevision: latestRevision.current,
    });
    if (decision !== "accept") return decision;
    latestRevision.current = next.revision;
    activeAnalysis.current = {
      gameId: next.gameId,
      boardVersion: next.boardVersion,
      analysisId: next.analysisId,
    };
    setReport(next);
    setError(replayAnalysisError(next));
    return decision;
  }

  function schedulePoll(
    analysisId: string,
    requestGeneration: number,
    controller: AbortController,
  ) {
    if (controller.signal.aborted || requestGeneration !== generation.current) return;
    pollTimer.current = window.setTimeout(() => {
      void (async () => {
        try {
          const next = await api.replayAnalysis(gameId, controller.signal);
          const decision = acceptReport(next, requestGeneration, analysisId);
          if (decision === "ignore") return;
          if (decision === "retry") {
            schedulePoll(analysisId, requestGeneration, controller);
            return;
          }
          if (decision === "reject") {
            setError("当前分析会话已经更新，请重新分析");
            return;
          }
          if (ACTIVE_STATES.has(next.state)) {
            schedulePoll(analysisId, requestGeneration, controller);
          }
        } catch {
          if (!controller.signal.aborted && requestGeneration === generation.current) {
            setError("专业分析暂时没有接通");
          }
        }
      })();
    }, POLL_INTERVAL_MS);
  }

  async function startAnalysis(force: boolean) {
    cancelRequests();
    const requestGeneration = generation.current;
    const controller = new AbortController();
    abortRef.current = controller;
    latestRevision.current = -1;
    setLoading(true);
    setError(null);
    if (force) setReport(null);
    try {
      const next = await api.startReplayAnalysis(
        gameId,
        force ? { force: true } : {},
        controller.signal,
      );
      const decision = acceptReport(next, requestGeneration);
      if (decision === "ignore") return;
      if (decision === "reject") {
        setError("分析结果与当前棋谱不一致");
        return;
      }
      if (decision === "retry") {
        setError("分析结果没有及时更新，请重新分析");
        return;
      }
      if (ACTIVE_STATES.has(next.state)) {
        schedulePoll(next.analysisId, requestGeneration, controller);
      }
    } catch {
      if (!controller.signal.aborted && requestGeneration === generation.current) {
        setError("专业分析暂时没有接通");
      }
    } finally {
      if (requestGeneration === generation.current) setLoading(false);
    }
  }

  useEffect(() => {
    setReport(null);
    setError(null);
    setExpanded(false);
    void startAnalysis(false);
    return cancelRequests;
  }, [gameId, boardVersion, sessionId]);

  return (
    <ReplayAnalysisWorkbench
      view={view}
      index={index}
      expanded={expanded}
      loading={loading}
      error={error}
      userColor={userColor}
      onToggleExpanded={() => setExpanded((value) => !value)}
      onSeek={onSeek}
      onAnalyze={() => void startAnalysis(true)}
      onAskDs={onAskDs}
    />
  );
}
