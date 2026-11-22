# Hosting the Rive adapter

The `rive` adapter renders a Rive 2D puppet through the engine's
`.riv` asset and a per-appearance manifest. It is a **separate entry point** with
an **optional peer dependency**: hosts that never render Rive neither install
the runtime nor bundle it, and the adapter never loads it until `mount()`.

```ts
import "@soulbitsai/avatar-stage/adapters/rive"; // registers the "rive" variant
import { createStage } from "@soulbitsai/avatar-stage";

const stage = await createStage({
  variant: "rive",
  manifest,                        // engine-resolved manifest (assets included)
  canvas: canvasElement,
  transitionMs: 300,              // reported; the state machine owns timing
  adapterOptions: { locateFile: () => riveWasmUrl },
});
```

## 1. Install the peer

```bash
npm install @rive-app/canvas-advanced@^2.54.0
```

It is declared as `peerDependencies` with `peerDependenciesMeta.optional`, so a
host that only ships `sheet`/`vrm` is not forced to install it (npm 7+ would
otherwise install every peer automatically). The package ships its WASM:

```
node_modules/@rive-app/canvas-advanced/rive.wasm          (SIMD build)
node_modules/@rive-app/canvas-advanced/rive_fallback.wasm (non-SIMD fallback)
```

The runtime bundle requests a file named `canvas_advanced.wasm`; `locateFile`
receives that name and **returns the URL of `rive.wasm`** — the name argument is
not a path to resolve, and the built-in default (relative to the bundle) is not
usable from a bundled WebView. Always pass `locateFile` (or `wasmBinary`).

The adapter imports the peer with a dynamic `import("@rive-app/canvas-advanced")`
inside `mount()`; the library build keeps it external (`tsup` `external`), so in
Vite it becomes a lazy chunk and in an esbuild stage bundle it stays a runtime
import. Do not add the runtime to the stage entry's bundle.

## 2. Desktop (Wails webview, Vite)

Prefer Vite's asset handling so hashing/caching is automatic:

```ts
import wasmUrl from "@rive-app/canvas-advanced/rive.wasm?url";

createStage({ /* … */ adapterOptions: { locateFile: () => wasmUrl } });
```

Alternative that also works without `?url` support: copy the file once into the
public directory (`public/rive.wasm`) and return `"/rive.wasm"`. If the browser
lacks WebAssembly SIMD, serve `rive_fallback.wasm` under the same URL (both files
are 2.3 MB; cache them immutably).

## 3. App (single WebView, esbuild stage bundle)

The stage bundle is loaded from the app's asset server, so the WebView can fetch
a wasm placed beside it. In the `stage-web` build:

1. copy `node_modules/@rive-app/canvas-advanced/rive.wasm` next to the built
   stage bundle (same directory, same cache-busting revision as the bundle);
2. pass `locateFile: () => new URL("rive.wasm", document.baseURI).href`;
3. keep `@rive-app/canvas-advanced` **external** in the stage bundle's esbuild
   config (the import is lazy; bundling it would inline 190 KB of JS and then
   still need the wasm).

If the WebView's CSP or storage layout blocks fetching a local wasm, deliver the
bytes from the native side and hand them in directly — the loader forwards them
to the runtime's `wasmBinary`:

```ts
adapterOptions: { wasmBinary: await readBundledWasmBytes() };
```

Content-Security-Policy: WebAssembly compilation needs
`script-src 'wasm-unsafe-eval'` (older WebKit builds: `'unsafe-eval'`). No
network origin is needed beyond the engine asset route.

## 4. The `.riv` file and the manifest

- `.riv` bytes come from the resolved manifest's `assets` (`url`, an immutable
  `/api/avatar/assets/:id` route) through the injected fetch. The adapter never
  bundles a rig; the file is a normal library asset.
- The authored variant document (`manifest_json`) carries
  `{artboard, stateMachine, defaultState, mappings, visemes, stances, triggers}`;
  see `manifest.ts` and `validateRiveManifest()` — host editors call the validator
  and show its structured issues. Missing artboard/state-machine names are
  warnings (the runtime falls back to the file's first ones); a missing `.riv`
  source is an error.
- Transition timing lives in the Rive state machine, not in `transitionMs`
  (`getDiagnostics().budget === "state-machine"`). Authors tune blends in Rive.

## 5. Lifecycle cost

`mount()` loads the runtime once per adapter (≈2.3 MB wasm compiled), then one
`.riv` decode per appearance. `destroy()` frees the renderer, state machine,
artboard and file reference; it does **not** call the runtime-wide `cleanup()`
(the runtime is shared with any other Rive stage in the same WebView, and it is
reused by the next `mount()`).
