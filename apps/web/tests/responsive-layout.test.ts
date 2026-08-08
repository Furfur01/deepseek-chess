import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const baseCss = readFileSync(new URL("../src/styles/base.css", import.meta.url), "utf8");
const indexHtml = readFileSync(new URL("../index.html", import.meta.url), "utf8");

describe("responsive application shell", () => {
  it("does not force the desktop minimum width on small screens", () => {
    expect(baseCss).toMatch(
      /html,\s*body,\s*#root\s*\{[^}]*min-width:\s*0;/,
    );
    expect(baseCss).toContain("@media (max-width: 1119px)");
    expect(baseCss).toContain("grid-template-columns: minmax(0, 1fr)");
  });

  it("uses the dynamic viewport and mobile safe areas", () => {
    expect(indexHtml).toContain("viewport-fit=cover");
    expect(indexHtml).toContain("interactive-widget=resizes-content");
    expect(baseCss).toContain("height: 100dvh");
    expect(baseCss).toContain("env(safe-area-inset-bottom)");
    expect(baseCss).toContain("position: sticky");
  });

  it("keeps compact landscape as a two-column workspace", () => {
    expect(baseCss).toContain(
      "@media (min-width: 640px) and (max-width: 1119px) and (orientation: landscape)",
    );
    expect(baseCss).toContain(
      "grid-template-columns: minmax(0, 56fr) minmax(0, 44fr)",
    );
  });

  it("provides full-size mobile controls and bottom-sheet drawers", () => {
    expect(baseCss).toContain("button:not(.board-point)");
    expect(baseCss).toMatch(/button:not\(\.board-point\)\s*\{\s*min-height:\s*44px/);
    expect(baseCss).toContain("transform: translateY(105%)");
    expect(baseCss).toContain("max-height: min(92dvh, 820px)");
  });
});
