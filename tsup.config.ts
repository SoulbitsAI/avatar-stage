import { defineConfig } from "tsup";

export default defineConfig({
  entry: {
    index: "src/index.ts",
    "adapters/sheet/index": "src/adapters/sheet/index.ts",
    "adapters/rive/index": "src/adapters/rive/index.ts",
    testdata: "src/testdata.ts",
  },
  format: ["esm", "cjs"],
  target: "es2022",
  dts: true,
  sourcemap: true,
  clean: true,
  treeshake: true,
  platform: "neutral",
  // The Rive runtime is an optional peer dependency: hosts install it and serve
  // its wasm. Never bundle it — the adapter reaches it through a dynamic import
  // that stays a lazy chunk in every host.
  external: ["@rive-app/canvas-advanced"],
  outExtension({ format }) {
    return { js: format === "cjs" ? ".cjs" : ".js" };
  },
});
