import type { Expression } from "../types";

const position: Record<Expression, string> = {
  happy: "0% 0%",
  smug: "50% 0%",
  thinking: "100% 0%",
  tense: "0% 100%",
  hurt: "50% 100%",
  comfort: "100% 100%",
};

export function CompanionPortrait({
  expression,
  compact = false,
}: {
  expression: Expression;
  compact?: boolean;
}) {
  return (
    <div
      className={`companion-portrait${compact ? " is-compact" : ""}`}
      role="img"
      aria-label={`DS 娘当前表情：${expression}`}
      style={{ backgroundPosition: position[expression] }}
    />
  );
}
