/// <reference types="vite/client" />
import { describe, expect, it } from "vitest";

const sources = import.meta.glob("../src/**/*", {
  query: "?raw",
  import: "default",
  eager: true,
}) as Record<string, string>;

const SOURCE_FRAGMENTS = [
  "cf_m_",
  "cf_d_",
  "cf_s_",
  "cf_j_",
  "cf_J_",
  "cf_hit",
  "KK_Colliders",
  "mayuge",
  "sirome",
  "hitomi",
  "noseline",
  "heteacher",
  "acs_m_",
  "top_deco",
  "top_inner",
  "MalfoyDraco",
] as const;

describe("the stage speaks only generic identifiers (0.13.1)", () => {
  it("no file under src carries a source-model identifier fragment", () => {
    const names = Object.keys(sources);
    expect(names.some((name) => name.endsWith("/src/adapters/vrm/render.ts"))).toBe(true);
    expect(names.some((name) => name.endsWith("/src/adapters/vrm/index.ts"))).toBe(true);
    expect(names.some((name) => name.endsWith("/src/index.ts"))).toBe(true);
    expect(names.some((name) => name.endsWith("/src/adapters/rive/HOSTING.md"))).toBe(true);
    for (const [name, text] of Object.entries(sources)) {
      for (const fragment of SOURCE_FRAGMENTS) {
        expect(text, `${name} contains ${fragment}`).not.toContain(fragment);
      }
    }
  });
});
