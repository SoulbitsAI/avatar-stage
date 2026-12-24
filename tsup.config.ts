import { defineConfig } from "tsup";

export default defineConfig({
  entry: {
    index: "src/index.ts",
    "adapters/sheet/index": "src/adapters/sheet/index.ts",
    "adapters/rive/index": "src/adapters/rive/index.ts",
    "adapters/vrm/index": "src/adapters/vrm/index.ts",
    testdata: "src/testdata.ts",
  },
  format: ["esm", "cjs"],
  target: "es2022",
  dts: true,
  sourcemap: true,
  clean: true,
  treeshake: true,
  platform: "neutral",
  // The Rive runtime and the VRM renderer (three + three-vrm) are optional peer
  // dependencies: hosts install them. Never bundle them — the adapters reach
  // them through dynamic imports that stay lazy chunks in every host.
  external: ["@rive-app/canvas-advanced", "three", "three/*", "@pixiv/three-vrm"],
  outExtension({ format }) {
    return { js: format === "cjs" ? ".cjs" : ".js" };
  },
});
