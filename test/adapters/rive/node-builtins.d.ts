/**
 * Minimal Node builtin typings for `real-runtime.test.ts`.
 *
 * The package is a browser/WebView library: `tsconfig.json` deliberately sets
 * `"types": []` and has no `@types/node`, so the two builtins the real-runtime
 * test needs are declared here, narrowly, instead of adding a toolchain-wide
 * type dependency for one test file.
 */

declare module "node:fs" {
  export function readFileSync(path: string | URL): Uint8Array;
}

declare module "node:module" {
  export function createRequire(url: string | URL): {
    resolve(id: string): string;
  };
}
