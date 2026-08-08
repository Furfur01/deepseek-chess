import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
} from "react";
import {
  planBoardMotion,
  type BoardMotionPosition,
  type MotionStep,
} from "../board-motion";
import type { BoardReviewHint } from "../replay-board-hint";

type Piece = {
  id: string;
  code: string;
  side: "red" | "black";
  row: number;
  col: number;
  label: string;
};

type BoardProps = {
  fen: string;
  turn: "red" | "black";
  legalMoves: string[];
  lastMove?: string;
  motionPosition?: BoardMotionPosition;
  reviewHint?: BoardReviewHint | null;
  interactiveSide?: "red" | "black" | null;
  disabled?: boolean;
  mode?: "play" | "replay";
  replayLabel?: string;
  onMove: (move: string) => void;
};

type ActiveMotion = {
  generation: number;
  step: MotionStep;
  piece: Piece;
};

type MotionStyle = CSSProperties & {
  "--motion-from-left": string;
  "--motion-from-top": string;
  "--motion-to-left": string;
  "--motion-to-top": string;
};

const MOVE_DURATION_MS = 320;
const MOVE_GAP_MS = 80;
const MOVE_FAILSAFE_MS = MOVE_DURATION_MS + 120;

const labels: Record<string, { red: string; black: string }> = {
  k: { red: "帅", black: "将" },
  a: { red: "仕", black: "士" },
  b: { red: "相", black: "象" },
  e: { red: "相", black: "象" },
  n: { red: "马", black: "马" },
  h: { red: "马", black: "马" },
  r: { red: "车", black: "车" },
  c: { red: "炮", black: "炮" },
  p: { red: "兵", black: "卒" },
};

function parseFen(fen: string): Piece[] {
  const rows = fen.split(/\s+/)[0]?.split("/") ?? [];
  const pieces: Piece[] = [];
  const seen: Record<string, number> = {};

  rows.slice(0, 10).forEach((rank, row) => {
    let col = 0;
    for (const code of rank) {
      if (/\d/.test(code)) {
        col += Number(code);
        continue;
      }
      const side = code === code.toUpperCase() ? "red" : "black";
      const key = code.toLowerCase();
      seen[code] = (seen[code] ?? 0) + 1;
      pieces.push({
        id: `${code}-${seen[code]}-${row}-${col}`,
        code,
        side,
        row,
        col,
        label: labels[key]?.[side] ?? code,
      });
      col += 1;
    }
  });

  return pieces;
}

function squareToIccs(row: number, col: number) {
  return `${String.fromCharCode(97 + col)}${9 - row}`;
}

function iccsToSquare(square: string) {
  if (!/^[a-i][0-9]$/.test(square)) return null;
  return {
    col: square.charCodeAt(0) - 97,
    row: 9 - Number(square[1]),
  };
}

function pointStyle(square: string) {
  const point = iccsToSquare(square);
  if (!point) return null;
  return {
    left: `${6 + point.col * 11}%`,
    top: `${5 + point.row * 10}%`,
  };
}

export function canSelectBoardPiece(
  pieceSide: "red" | "black" | undefined,
  turn: "red" | "black",
  interactiveSide: "red" | "black" | null,
) {
  return pieceSide !== undefined && pieceSide === turn && pieceSide === interactiveSide;
}

function BoardLines() {
  const horizontal = Array.from({ length: 10 }, (_, index) => (
    <line key={`h-${index}`} x1="50" y1={50 + index * 100} x2="850" y2={50 + index * 100} />
  ));
  const verticalTop = Array.from({ length: 9 }, (_, index) => (
    <line key={`vt-${index}`} x1={50 + index * 100} y1="50" x2={50 + index * 100} y2="450" />
  ));
  const verticalBottom = Array.from({ length: 9 }, (_, index) => (
    <line key={`vb-${index}`} x1={50 + index * 100} y1="550" x2={50 + index * 100} y2="950" />
  ));

  return (
    <svg className="board-grid" viewBox="0 0 900 1000" aria-hidden="true">
      <g className="board-strokes">
        {horizontal}
        {verticalTop}
        {verticalBottom}
        <line x1="50" y1="50" x2="50" y2="950" />
        <line x1="850" y1="50" x2="850" y2="950" />
        <line x1="350" y1="50" x2="550" y2="250" />
        <line x1="550" y1="50" x2="350" y2="250" />
        <line x1="350" y1="750" x2="550" y2="950" />
        <line x1="550" y1="750" x2="350" y2="950" />
      </g>
      <text className="river-label river-left" x="210" y="518">楚 河</text>
      <text className="river-label river-right" x="620" y="518">汉 界</text>
    </svg>
  );
}

export function Board({
  fen,
  turn,
  legalMoves,
  lastMove,
  motionPosition,
  reviewHint,
  interactiveSide,
  disabled,
  mode = "play",
  replayLabel,
  onMove,
}: BoardProps) {
  const [selected, setSelected] = useState<string | null>(null);
  const [visualFen, setVisualFen] = useState(fen);
  const [activeMotion, setActiveMotion] = useState<ActiveMotion | null>(null);
  const [motionBusy, setMotionBusy] = useState(false);
  const [reducedMotion, setReducedMotion] = useState(false);
  const queueRef = useRef<MotionStep[]>([]);
  const activeMotionRef = useRef<ActiveMotion | null>(null);
  const previousPositionRef = useRef<BoardMotionPosition | null>(null);
  const latestFenRef = useRef(fen);
  const generationRef = useRef(0);
  const settleTimerRef = useRef<number | undefined>(undefined);
  const gapTimerRef = useRef<number | undefined>(undefined);

  latestFenRef.current = fen;

  const effectiveMotionPosition = useMemo<BoardMotionPosition>(
    () => motionPosition ?? {
      scope: `board:${mode}`,
      mode,
      index: 0,
      fen,
      timeline: [],
    },
    [fen, mode, motionPosition],
  );

  const authorityPieces = useMemo(() => parseFen(fen), [fen]);
  const visualPieces = useMemo(() => parseFen(visualFen), [visualFen]);
  const pieceBySquare = useMemo(
    () => new Map(authorityPieces.map((piece) => [squareToIccs(piece.row, piece.col), piece])),
    [authorityPieces],
  );
  const visualPieceBySquare = useMemo(
    () => new Map(visualPieces.map((piece) => [squareToIccs(piece.row, piece.col), piece])),
    [visualPieces],
  );

  const legalTargets = useMemo(() => {
    if (!selected) return new Set<string>();
    return new Set(legalMoves.filter((move) => move.startsWith(selected)).map((move) => move.slice(2, 4)));
  }, [legalMoves, selected]);

  const lastFrom = lastMove?.slice(0, 2);
  const lastTo = lastMove?.slice(2, 4);

  function clearMotionTimers() {
    if (settleTimerRef.current !== undefined) {
      window.clearTimeout(settleTimerRef.current);
      settleTimerRef.current = undefined;
    }
    if (gapTimerRef.current !== undefined) {
      window.clearTimeout(gapTimerRef.current);
      gapTimerRef.current = undefined;
    }
  }

  function snapToAuthoritative(nextFen: string) {
    generationRef.current += 1;
    clearMotionTimers();
    queueRef.current = [];
    activeMotionRef.current = null;
    setActiveMotion(null);
    setMotionBusy(false);
    setVisualFen(nextFen);
  }

  function finishMotion(key: string, generation: number) {
    const active = activeMotionRef.current;
    if (!active || active.step.key !== key || generation !== generationRef.current) return;
    if (settleTimerRef.current !== undefined) {
      window.clearTimeout(settleTimerRef.current);
      settleTimerRef.current = undefined;
    }
    activeMotionRef.current = null;
    setActiveMotion(null);
    setVisualFen(active.step.toFen);

    if (queueRef.current.length === 0) {
      setMotionBusy(false);
      setVisualFen(latestFenRef.current);
      return;
    }

    gapTimerRef.current = window.setTimeout(() => {
      gapTimerRef.current = undefined;
      startNextMotion(generation);
    }, MOVE_GAP_MS);
  }

  function startNextMotion(generation = generationRef.current) {
    if (generation !== generationRef.current || activeMotionRef.current) return;
    const step = queueRef.current.shift();
    if (!step) {
      setMotionBusy(false);
      setVisualFen(latestFenRef.current);
      return;
    }
    const movingPiece = parseFen(step.fromFen).find(
      (piece) => squareToIccs(piece.row, piece.col) === step.from,
    );
    if (!movingPiece) {
      snapToAuthoritative(latestFenRef.current);
      return;
    }

    const active = { generation, step, piece: movingPiece };
    activeMotionRef.current = active;
    setVisualFen(step.toFen);
    setActiveMotion(active);
    setMotionBusy(true);
    settleTimerRef.current = window.setTimeout(
      () => finishMotion(step.key, generation),
      MOVE_FAILSAFE_MS,
    );
  }

  useEffect(() => {
    if (typeof window === "undefined" || !window.matchMedia) return;
    const query = window.matchMedia("(prefers-reduced-motion: reduce)");
    const update = () => setReducedMotion(query.matches);
    update();
    query.addEventListener?.("change", update);
    return () => query.removeEventListener?.("change", update);
  }, []);

  useEffect(() => {
    if (reducedMotion) {
      previousPositionRef.current = effectiveMotionPosition;
      snapToAuthoritative(effectiveMotionPosition.fen);
      return;
    }

    const plan = planBoardMotion(
      previousPositionRef.current,
      effectiveMotionPosition,
      false,
    );
    previousPositionRef.current = effectiveMotionPosition;

    if (plan.kind === "snap") {
      snapToAuthoritative(plan.fen);
      return;
    }
    if (plan.kind === "none") return;

    const knownKeys = new Set([
      activeMotionRef.current?.step.key,
      ...queueRef.current.map((step) => step.key),
    ]);
    const additions = plan.steps.filter((step) => !knownKeys.has(step.key));
    if (additions.length === 0) return;
    queueRef.current.push(...additions);
    setMotionBusy(true);
    startNextMotion(generationRef.current);
  }, [effectiveMotionPosition, reducedMotion]);

  useEffect(
    () => () => {
      generationRef.current += 1;
      clearMotionTimers();
      queueRef.current = [];
      activeMotionRef.current = null;
    },
    [],
  );

  useEffect(() => setSelected(null), [fen, disabled, mode, motionBusy]);

  const interactionBlocked = Boolean(disabled || motionBusy);
  const movableSide = interactiveSide === undefined
    ? mode === "play"
      ? "red"
      : null
    : interactiveSide;
  const hiddenMotionSquares = activeMotion
    ? new Set([activeMotion.step.from, activeMotion.step.to])
    : new Set<string>();
  const reviewErrorSquare =
    mode === "replay" && !motionBusy && reviewHint?.markPlayedAsError
      ? reviewHint.playedTo
      : null;
  const reviewBestSquare =
    mode === "replay" && !motionBusy ? reviewHint?.bestTo ?? null : null;

  function handleSquare(square: string) {
    if (interactionBlocked) return;
    const piece = pieceBySquare.get(square);

    if (!selected) {
      if (canSelectBoardPiece(piece?.side, turn, movableSide)) setSelected(square);
      return;
    }

    if (square === selected) {
      setSelected(null);
      return;
    }

    if (piece?.side === movableSide) {
      setSelected(square);
      return;
    }

    if (legalMoves.length === 0 || legalTargets.has(square)) {
      onMove(`${selected}${square}`);
      setSelected(null);
    }
  }

  const squares = Array.from({ length: 90 }, (_, index) => {
    const row = Math.floor(index / 9);
    const col = index % 9;
    const square = squareToIccs(row, col);
    const position = pointStyle(square)!;
    const piece = visualPieceBySquare.get(square);
    const isSelected = selected === square;
    const isLegal = legalTargets.has(square);
    const isLast = !motionBusy && (square === lastFrom || square === lastTo);
    const isReviewError = square === reviewErrorSquare;
    const isReviewBest = square === reviewBestSquare;
    const hasReviewMarker = isReviewError || isReviewBest;
    const markerDescription = [
      isReviewError ? "实战错误落点" : null,
      isReviewBest ? "皮卡鱼推荐正手落点" : null,
    ].filter(Boolean).join("；");

    return (
      <button
        className={`board-point${isSelected ? " is-selected" : ""}${isLegal ? " is-legal" : ""}${
          isLast ? " is-last" : ""
        }${hasReviewMarker ? " has-review-marker" : ""}`}
        key={square}
        type="button"
        data-square={square}
        data-review-marker={isReviewError ? "error" : isReviewBest ? "best" : undefined}
        style={position}
        aria-label={`${piece ? `${piece.side === "red" ? "红方" : "黑方"}${piece.label} ${square}` : square}${
          markerDescription ? `；${markerDescription}` : ""
        }`}
        disabled={interactionBlocked}
        onClick={() => handleSquare(square)}
      >
        {isLegal && !piece ? <span className="legal-dot" /> : null}
        {piece ? (
          <span className={`piece piece-${piece.side}${hiddenMotionSquares.has(square) ? " is-motion-hidden" : ""}`}>
            <span>{piece.label}</span>
          </span>
        ) : null}
        {isReviewError ? <span className="board-review-marker is-error" aria-hidden="true" /> : null}
        {isReviewBest ? <span className="board-review-marker is-best" aria-hidden="true" /> : null}
      </button>
    );
  });

  const motionFrom = activeMotion ? pointStyle(activeMotion.step.from) : null;
  const motionTo = activeMotion ? pointStyle(activeMotion.step.to) : null;
  const motionStyle: MotionStyle | undefined = motionFrom && motionTo
    ? {
        "--motion-from-left": motionFrom.left,
        "--motion-from-top": motionFrom.top,
        "--motion-to-left": motionTo.left,
        "--motion-to-top": motionTo.top,
      }
    : undefined;

  const reviewAnnouncement = reviewHint && !motionBusy
    ? reviewHint.markPlayedAsError
      ? `第 ${reviewHint.frameIndex} 手，实战落点 ${reviewHint.playedTo?.toUpperCase()} 为错误，皮卡鱼推荐正手落点 ${reviewHint.bestTo.toUpperCase()}。`
      : `第 ${reviewHint.frameIndex} 手，皮卡鱼推荐正手落点 ${reviewHint.bestTo.toUpperCase()}。`
    : "";

  return (
    <section
      className={`board-wrap${mode === "replay" ? " is-replay" : ""}`}
      aria-busy={motionBusy || undefined}
      aria-label={mode === "replay" ? `中国象棋复盘棋盘，${replayLabel ?? "只读局面"}` : "中国象棋棋盘"}
    >
      <div className="board-corner corner-one" />
      <div className="board-corner corner-two" />
      <div className="board-canvas">
        <BoardLines />
        <div className="board-points">{squares}</div>
        {activeMotion && motionStyle ? (
          <div className="board-motion-layer" aria-hidden="true">
            <div
              key={activeMotion.step.key}
              className="board-moving-point"
              data-motion={activeMotion.step.move}
              data-motion-direction={activeMotion.step.direction}
              style={motionStyle}
              onAnimationEnd={() => finishMotion(activeMotion.step.key, activeMotion.generation)}
            >
              <span className={`piece piece-${activeMotion.piece.side}`}>
                <span>{activeMotion.piece.label}</span>
              </span>
            </div>
          </div>
        ) : null}
      </div>
      {reviewAnnouncement ? <p className="sr-only">{reviewAnnouncement}</p> : null}
      <div className="board-caption">
        <span>{motionBusy ? "落子中" : mode === "replay" ? "复盘局面" : turn === "red" ? "轮到你" : "DS 娘正在想"}</span>
        <span className="caption-separator" />
        <span>{mode === "replay" ? (replayLabel ?? "只读回看") : selected ? `已选 ${selected.toUpperCase()}` : "执红先行"}</span>
      </div>
    </section>
  );
}
