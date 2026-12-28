/// <reference types="vite/client" />
import { describe, expect, it } from "vitest";

const coreSources = import.meta.glob("../src/*.ts", {
  query: "?raw",
  import: "default",
  eager: true,
}) as Record<string, string>;

const builtCore = import.meta.glob("../dist/index.{js,cjs}", {
  query: "?raw",
  import: "default",
  eager: true,
}) as Record<string, string>;

const RENDERER_IMPORT =
  /(?:from\s+|import\s*\(\s*|require\s*\(\s*)["'](?:three(?:\/[^"']*)?|@pixiv\/three-vrm)["']/;

describe("core stays renderer-free (0.7.0)", () => {
  it("no core source module imports three or @pixiv/three-vrm", () => {
    const names = Object.keys(coreSources);
    expect(names.some((name) => name.endsWith("/src/render.ts"))).toBe(true);
    expect(names.length).toBeGreaterThan(10);
    for (const [name, text] of Object.entries(coreSources)) {
      expect(RENDERER_IMPORT.test(text), name).toBe(false);
      expect(text).not.toMatch(/from\s*["']three["']|require\(["']three["']\)/);
      expect(text).not.toContain("@pixiv/three-vrm");
    }
  });

  it("built dist/index.js and dist/index.cjs (when present) have no three reference", () => {
    const entries = Object.entries(builtCore).filter(([name]) =>
      /dist\/index\.(js|cjs)$/.test(name),
    );
    // In CI the test step runs before build; the source check above always
    // guards the core graph, and locally the built artifacts are checked too.
    for (const [name, text] of entries) {
      expect(RENDERER_IMPORT.test(text), name).toBe(false);
      expect(text).not.toMatch(/from\s*["']three["']|require\(["']three["']\)/);
      expect(text).not.toContain("@pixiv/three-vrm");
    }
  });
});
