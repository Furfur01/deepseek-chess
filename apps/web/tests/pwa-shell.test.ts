import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const manifest = JSON.parse(
  readFileSync(new URL("../public/manifest.webmanifest", import.meta.url), "utf8"),
) as {
  id?: string;
  scope?: string;
  display?: string;
  prefer_related_applications?: boolean;
  icons?: Array<{ purpose?: string; sizes?: string; type?: string }>;
};
const serviceWorker = readFileSync(
  new URL("../public/sw.js", import.meta.url),
  "utf8",
);
const indexHtml = readFileSync(new URL("../index.html", import.meta.url), "utf8");

describe("cross-platform PWA shell", () => {
  it("declares one root-scoped standalone application", () => {
    expect(manifest.id).toBe("/");
    expect(manifest.scope).toBe("/");
    expect(manifest.display).toBe("standalone");
    expect(manifest.prefer_related_applications).toBe(false);
    expect(manifest.icons?.some((icon) => icon.purpose === "any")).toBe(true);
    expect(manifest.icons?.some((icon) => icon.purpose === "maskable")).toBe(true);
  });

  it("includes safe standalone metadata for Apple web apps", () => {
    expect(indexHtml).toContain('name="apple-mobile-web-app-capable"');
    expect(indexHtml).toContain('name="apple-mobile-web-app-status-bar-style"');
    expect(indexHtml).toContain('rel="apple-touch-icon"');
  });

  it("never substitutes the HTML shell for a failed static asset", () => {
    expect(serviceWorker).toContain('request.mode === "navigate"');
    expect(serviceWorker).toContain('pathname.startsWith("/api/")');
    expect(serviceWorker).toContain('(await caches.match(request)) ?? Response.error()');
    expect(serviceWorker.match(/caches\.match\("\/"\)/gu)).toHaveLength(1);
  });
});
