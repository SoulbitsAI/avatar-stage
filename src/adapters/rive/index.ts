/**
 * `@soulbitsai/avatar-stage/adapters/rive` — the Rive 2D-puppet adapter.
 *
 * Importing this entry point registers the `rive` variant with the core
 * (`registerAdapter("rive", …)`). It is a separate entry point on purpose: hosts
 * that never render Rive never bundle this code, and the peer runtime
 * (`@rive-app/canvas-advanced`) is only reached through a dynamic `import()`
 * inside `mount()`.
 *
 * Hosting (peer install + wasm serving) is documented in `HOSTING.md` beside
 * this file.
 */

import {
  DuplicateAdapterError,
  hasAdapter,
  registerAdapter,
} from "../../adapter.js";
import { createRiveAdapter } from "./adapter.js";
import { RIVE_VARIANT } from "./manifest.js";

export {
  RIVE_TRANSITION_BUDGET,
  RiveAdapter,
  RiveAdapterError,
  createRiveAdapter,
  registerRiveAdapter,
  type RiveAdapterDiagnostics,
  type RiveAdapterErrorCode,
  type RiveAdapterOptions,
  type RiveAdapterStatus,
  type RiveBytesFetch,
  type RiveBytesResponse,
  type RiveLog,
  type RiveTransitionBudget,
} from "./adapter.js";
export {
  RIVE_DEFAULT_STATE,
  RIVE_VARIANT,
  parseRiveAppearance,
  parseRiveManifest,
  resolveExpressionMapping,
  resolveStanceMapping,
  riveExpressionKeys,
  validateRiveManifest,
  type RiveInputMapping,
  type RiveManifest,
  type RiveManifestIssue,
  type RiveManifestIssueCode,
  type RiveManifestValidation,
  type RiveMappingResolution,
  type RiveMappingResolutionReason,
  type RiveSource,
  type RiveTriggerMap,
} from "./manifest.js";
export {
  RiveRuntimeLoadError,
  loadRiveRuntime,
  type LoadRiveRuntimeOptions,
  type RiveAabb,
  type RiveArtboardLike,
  type RiveFileLike,
  type RiveInputLike,
  type RiveInputTypes,
  type RiveRendererLike,
  type RiveRuntimeFactory,
  type RiveRuntimeLike,
  type RiveRuntimeLoader,
  type RiveStateMachineInstanceLike,
} from "./runtime.js";

// Side effect: importing `@soulbitsai/avatar-stage/adapters/rive` makes the
// variant available to `createStage({variant: "rive"})`.
if (!hasAdapter(RIVE_VARIANT)) {
  registerAdapter(RIVE_VARIANT, createRiveAdapter);
}

/** Re-exported for callers that only hold the entry point's type imports. */
export { DuplicateAdapterError };
