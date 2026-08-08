import type { ThemeName } from "../types";

const themes: Array<{ id: ThemeName; label: string; short: string }> = [
  { id: "sea", label: "海蓝棋室", short: "海蓝" },
  { id: "night", label: "夜航私语", short: "夜航" },
  { id: "manga", label: "漫画棋局", short: "漫画" },
];

export function ThemeSwitcher({
  value,
  onChange,
}: {
  value: ThemeName;
  onChange: (theme: ThemeName) => void;
}) {
  return (
    <div className="theme-switcher" role="radiogroup" aria-label="界面主题">
      {themes.map((theme) => (
        <button
          className={value === theme.id ? "is-active" : ""}
          key={theme.id}
          type="button"
          role="radio"
          aria-checked={value === theme.id}
          title={theme.label}
          onClick={() => onChange(theme.id)}
        >
          {theme.short}
        </button>
      ))}
    </div>
  );
}
