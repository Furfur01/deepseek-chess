import { useEffect, useMemo, useState } from "react";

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
  disabled?: boolean;
  mode?: "play" | "replay";
  replayLabel?: string;
  onMove: (move: string) => void;
};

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
  disabled,
  mode = "play",
  replayLabel,
  onMove,
}: BoardProps) {
  const [selected, setSelected] = useState<string | null>(null);
  const pieces = useMemo(() => parseFen(fen), [fen]);
  const pieceBySquare = useMemo(
    () => new Map(pieces.map((piece) => [squareToIccs(piece.row, piece.col), piece])),
    [pieces],
  );

  const legalTargets = useMemo(() => {
    if (!selected) return new Set<string>();
    return new Set(legalMoves.filter((move) => move.startsWith(selected)).map((move) => move.slice(2, 4)));
  }, [legalMoves, selected]);

  const lastFrom = lastMove?.slice(0, 2);
  const lastTo = lastMove?.slice(2, 4);

  useEffect(() => setSelected(null), [fen, disabled, mode]);

  function handleSquare(square: string) {
    if (disabled) return;
    const piece = pieceBySquare.get(square);

    if (!selected) {
      if (piece?.side === turn && turn === "red") setSelected(square);
      return;
    }

    if (square === selected) {
      setSelected(null);
      return;
    }

    if (piece?.side === "red") {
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
    const point = iccsToSquare(square)!;
    const piece = pieceBySquare.get(square);
    const isSelected = selected === square;
    const isLegal = legalTargets.has(square);
    const isLast = square === lastFrom || square === lastTo;

    return (
      <button
        className={`board-point${isSelected ? " is-selected" : ""}${isLegal ? " is-legal" : ""}${
          isLast ? " is-last" : ""
        }`}
        key={square}
        type="button"
        style={{
          left: `${6 + point.col * 11}%`,
          top: `${5 + point.row * 10}%`,
        }}
        aria-label={piece ? `${piece.side === "red" ? "红方" : "黑方"}${piece.label} ${square}` : square}
        disabled={disabled}
        onClick={() => handleSquare(square)}
      >
        {isLegal && !piece ? <span className="legal-dot" /> : null}
        {piece ? (
          <span className={`piece piece-${piece.side}`}>
            <span>{piece.label}</span>
          </span>
        ) : null}
      </button>
    );
  });

  return (
    <section
      className={`board-wrap${mode === "replay" ? " is-replay" : ""}`}
      aria-label={mode === "replay" ? `中国象棋复盘棋盘，${replayLabel ?? "只读局面"}` : "中国象棋棋盘"}
    >
      <div className="board-corner corner-one" />
      <div className="board-corner corner-two" />
      <div className="board-canvas">
        <BoardLines />
        <div className="board-points">{squares}</div>
      </div>
      <div className="board-caption">
        <span>{mode === "replay" ? "复盘局面" : turn === "red" ? "轮到你" : "DS 娘正在想"}</span>
        <span className="caption-separator" />
        <span>{mode === "replay" ? (replayLabel ?? "只读回看") : selected ? `已选 ${selected.toUpperCase()}` : "执红先行"}</span>
      </div>
    </section>
  );
}
