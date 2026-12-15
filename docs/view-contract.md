# View contract (`views`, `setView`, auto-zoom, gestures) — 0.2.0

Normative prose for the shared zoom/view layer of `@soulbitsai/avatar-stage`.
Every adapter (Rive today; sheet explicitly `unsupported`; a future VRM/3D
adapter) and every host (app WebView, desktop webview) implements the same
contract. Types and pure helpers live in `src/view.ts`; the DOM gesture
controller lives in `src/gestures.ts`.

## 1. Model

- The **whole-artboard fit** is the pre-0.2.0 rendering: `contain` fit, centred
  alignment, `scale = 1`. The default `body` view is the identity transform, so
  a rig that declares no views renders exactly as in 0.1.3 at rest.
- A **view preset** is `{ center: [x, y], scale }`:
  - `center` is a point in **normalised artboard coordinates** — `[0, 0]` is the
    artboard's top-left, `[1, 1]` its bottom-right, `[0.5, 0.5]` its centre;
  - `scale` is magnification relative to the whole-artboard fit (`1` = the
    entire artboard visible, `2` = 2×).
- The **viewport** is the stage box the artboard is drawn into (WebView body /
  desktop stage element). Consecutive presets are interpolated linearly in
  `center` and `scale` with a cubic ease-in-out curve.
- Interactive limits: `scale ∈ [1, 4]` (`VIEW_SCALE_LIMITS`, configurable
  `maxScale`) and each `center` coordinate `∈ [0, 1]`.

## 2. Manifest grammar

Optional `views` object on the variant manifest document (authored manifest,
`.sba` manifest JSON, or engine-resolved `manifest` object — the Rive parser
finds it in all the accepted places, like the other fields):

```json
{
  "views": {
    "body": { "center": [0.5, 0.5], "scale": 1.0 },
    "face": { "center": [0.5, 0.17], "scale": 2.4 }
  }
}
```

Rules:

- **Defaults when `views` is absent** (0.1.3 compatibility):
  `body = { center: [0.5, 0.5], scale: 1 }`,
  `face = { center: [0.5, 0.22], scale: 2 }`.
- `face` is derived from `anchors` when no explicit `views.face` is declared:
  `anchors.face` or `anchors.head` as `[x, y]` (scale defaults to 2) or
  `{ center: [x, y], scale? }` / `{ x, y, scale? }`.
- Any other named preset is kept (`bust`, `closeup`, …) and addressable by name
  in `view_change` and `adapter.setView`.
- Parsing is tolerant and never throws: a non-object `views` or a malformed
  entry is skipped, the built-in default stays, and the Rive manifest reports a
  `malformed_view` warning-severity issue (`views.<name>` path).
- Values are normalised: `center` clamped into `[0, 1]`, `scale ≥ 1`; declared
  presets are not capped at 4 (that cap is for interactive gestures/explicit
  geometry).
- Unknown manifest fields remain preserved/ignored as before.

Field names (`views`, `center`, `scale`) are the rig generator's contract —
do not rename them.

## 3. Adapter contract

```ts
interface StageAdapter {
  setView(view: string | { center: [number, number]; scale: number }, options: { durationMs?: number }): ViewApplyResult;
  getViewMetrics?(): ViewMetrics | null;
}

type ViewApplyResult =
  | { ok: true; view: ViewPreset; applied: boolean }
  | { ok: false; code: "unsupported" | "unknown_view" | "invalid_view" | "destroyed"; reason: string };
```

- `setView` applies a named manifest preset or explicit geometry, easing over
  `durationMs` (`0`/omitted = snap). Calling it with the same target while that
  transition is in flight does not restart or jump the transition; a different
  target retargets from the currently displayed view. Unknown names / invalid
  geometry / destroyed adapters return `{ ok: false, code, reason }` and leave
  the current view untouched — never throw.
- `getViewMetrics()` (optional) returns `{ viewport: {width, height}, content:
  {width, height} }` in CSS px (the scale-1 whole-artboard fit box inside the
  viewport) so gestures can map pointer deltas onto artboard coordinates.

### 3.1 Rive (implemented)

- Named views resolve against `RiveManifest.views` (defaults filled); explicit
  geometry is clamped to scale `[1, 4]` and centre `[0, 1]`.
- The transform is applied **inside the alignment step**: `viewFrameForAlign()`
  returns the frame box passed to `renderer.align(fit, alignment, frame,
  artboard.bounds)`; the runtime's own contain/cover/fill math is untouched.
  Derivation (centred alignment, the adapter default): scaling the frame box by
  `scale` and shifting it so the focus point lands on the frame centre gives
  `D(p) = viewportCentre + scale · fittedContent · (p − center)`. At the default
  `body` view the returned frame equals the canvas frame exactly.
- Transitions advance in `update(state, dtMs)`; `getDiagnostics().view` reports
  `{ current, target, name }`, `viewSets` counts accepted calls.
- `getViewMetrics()` reports the canvas frame and contain-fit content box scaled
  by `devicePixelRatio`.
- On `loadAppearance`, a named view re-resolves against the new manifest's
  presets; explicit geometry stays.

### 3.2 Sheet (explicitly unsupported)

`SheetAdapter.setView()` returns
`{ ok: false, code: "unsupported", reason: "sheet surfaces are DOM <img>/<video>
layers with object-fit: cover; no artboard coordinate space or intrinsic media
geometry to anchor a view transform" }`. The sheet media are per-entry DOM
elements cropped by CSS `object-fit: cover`; the surface factory contracts carry
no intrinsic frame size or artboard mapping to anchor a normalised `center` on,
and CSS-upscaling raster clips would only soften them. The sheet manifest still
parses the shared `views` grammar (defaults + declared presets) for consistency,
and the stage still tracks/announces `state.view` for every adapter.

### 3.3 Future 3D / VRM adapter

Implement the same `setView` (camera framing around the artboard/character
coordinates) and `getViewMetrics`; the stage, selector, bridge and gesture code
need no change.

## 4. Auto-zoom selector (pure)

`selectAutoView(input, options)` in `src/view.ts`. Inputs: `speaking`,
`expressionKey`, `expressionChanged`, `lastActivityAt` (host-clock ms of the
last activity: speaking start/stop or strong expression change), `now`,
`override`. Options: `holdMs` (1200), `transitionMs` (500), `faceView`
(`"face"`), `bodyView` (`"body"`), `neutralKey` (`"neutral"`).

| speaking | override | strong reaction | within hold | view   | reason    |
| -------- | -------- | --------------- | ----------- | ------ | --------- |
| any      | true     | any             | any         | `null` | override  |
| true     | false    | any             | any         | face   | speaking  |
| false    | false    | yes             | any         | face   | reaction  |
| false    | false    | no              | yes         | face   | hold      |
| false    | false    | no              | no          | body   | idle      |

- `null` view = keep the current (user's) view; the selector itself never
  triggers a transition. The stage compares the decision with the current
  target and only asks the adapter when it differs (no re-trigger while a
  transition is in flight unless the target changes).
- Strong reaction = the expression key changed this tick **and** the new key is
  non-neutral (`neutralKey`). A key changing back to neutral is not a reaction.
- Hold window: `now - lastActivityAt < holdMs`. Activity timestamps update on
  speaking start, speaking stop (including the stage's stale-window auto-close)
  and strong reaction changes.
- When speaking is active the face view holds regardless of the window; when
  speech ends the 1.2 s hold runs from the stop, then `body`.

## 5. Stage integration + state

`createStage` options (additive, 0.2.0):

- `autoZoom?: boolean | AutoZoomOptions` — default enabled; `false` disables
  automatic changes; object tunes `holdMs`, `transitionMs`, `faceView`,
  `bodyView`, `neutralKey`.
- `viewTransitionMs?: number` — ease duration for view transitions (default
  500; `reducedMotion: true` forces 0).

`Stage` additions:

- `setView(view, { durationMs?, source?, override? })` — queues a `view_change`
  event (`source` defaults to `"host"`).
- `getViews()` — the resolved preset table of the loaded manifest (defaults
  before any load).

Frame order in `tick()`: stale-window close → drain queued events (resolving
`view_change` named presets against the loaded manifest) → auto-zoom selector
(if enabled) → `adapter.setView(target, {durationMs})` only when the target
geometry changed → pose transition → `adapter.update()` → `adapter.setSpeaking()`
(mouth always last). The stage mirrors the adapter's easing with the same pure
`ViewTransition` helper on the same `dt`, updating `state.view.current`.

### 5.1 `state.view`

```ts
interface StageViewState {
  current: ViewPreset;         // eased view presented (equals target at rest)
  target: ViewPreset;          // desired view
  name: string | null;         // named preset of the target; null for explicit geometry
  source: "default" | "auto" | "gesture" | "host";
  override: boolean;           // explicit selection holds against auto-zoom
}
```

Initial state: `body` view, identity geometry, `source: "default"`,
`override: false`. `toWireState()` adds the same `view` projection (additive to
the `v: 1` envelope; hosts that ignore it keep working).

### 5.2 `view_change` event (stage-local, explicit-set / hold)

Payload: `{ view?: string | {center, scale} | null, name?: string | null,
source?: "default"|"auto"|"gesture"|"host", override?: boolean,
durationMs?: number }`.

Semantics mirror `stance_key` on `AI_EXPRESSION_UPDATE`:

- `view` omitted → **hold**: nothing changes (override included); only
  `lastEventAt` updates.
- `view: null` or `""` → **clear** to the default `body` view (`name: "body"`,
  `source: "default"`, `override: false`).
- `view: "<name>"` → explicit set; the stage resolves manifest-declared names
  before reducing; the reducer itself resolves the built-ins `body`/`face` and
  otherwise holds with an `unknown_view` warning.
- `view: {center, scale}` → explicit set (validated/clamped); invalid geometry
  holds with an `invalid_view` warning.
- `source` defaults to `"host"`. `override` defaults to **true** for explicit
  selections (`gesture` and `host`) and **false** for `auto`/`default`; pass
  `override: false` to hand the view back to auto-zoom.
- The **override ends** when speaking opens (`ENTITY_UTTERANCE`,
  `ENTITY_UTTERANCE_EDIT` while inactive, `host/playback {active:true}` while
  inactive) or a strong expression change arrives (resolved expression key
  changed to a non-neutral key). Stopping speech or changing to neutral does
  not clear it; while override is set the selector returns no automatic change
  (the user's pinch/double-tap/host selection wins until the next activity).
- `durationMs` is a stage easing hint only (default `viewTransitionMs`; `0`
  snaps — continuous gestures send 0).
- Replay: reducing the same `view_change` twice yields the same state; the
  snapshot seed does not reset the view.

## 6. Gestures (`attachViewGestures`)

`attachViewGestures(element, stage, options)` in `src/gestures.ts`:

- **Pinch**: two pointers scale by the distance ratio around the midpoint; the
  artboard point under the start midpoint stays under the current midpoint (so
  pinch also pans). Scale clamps to `[1, maxScale]` (default 4); centre clamps to
  the artboard.
- **Pan**: single-pointer drag while zoomed (`scale > 1`); ignored at scale 1 so
  a stray drag cannot shift the default view. Lifting one finger of a pinch
  continues as a pan from the remaining pointer (no jump).
- **Double-tap**: toggles to `body` when the target name is the face view,
  otherwise to `face`; eased over `transitionMs` (default 500). Slow taps,
  moved taps and multi-touch sequences do not toggle.
- Every gesture dispatches `view_change` with `source: "gesture"`,
  `override: true`, explicit geometry (continuous, `durationMs: 0`) or the
  named view (double-tap, `durationMs: transitionMs`). Gestures never touch
  bridge decoding or the frame loop; `view_change` rides the STATE channel's
  ordered FIFO queue (record 3-4), so ordering with lifecycle events is
  preserved.
- **No page scroll**: the target gets `touch-action: none` (previous value
  restored on `destroy()`), pointer/touch moves call `preventDefault()`. The
  WebView page already disables scroll/bounce; this keeps it that way.
- Geometry comes from `stage.adapter.getViewMetrics()` when available (Rive),
  mapped from the element's CSS box (handles DPR-scaled backing store), else a
  fallback box (`artboardAspect` optional).

## 7. Fix included in 0.2.0

`parseKeyList()` treats the JSON literal `null` (the engine's default for an
unset `stance_keys_json` / `expression_keys_json`) as an empty list instead of
malformed, so no false `malformed_stance_keys` warning is raised. Malformed
non-null JSON still warns.

## 8. Verification boundary

Unit-tested: preset parsing/defaults/anchors, transform math (contain/cover/
fill, non-square artboards and containers, identity at body), easing and
transitions, selector truth table, reducer semantics/override clearing, stage
auto-zoom timing/hold/retarget, adapter Rive align-frame math + metrics, sheet
`unsupported`, gesture controller against a fake pointer target, bridge FIFO
ordering and wire projection.

Not covered by unit tests: real touch latency/jank on a device, Android WebView
`pointer`/`touch-action` behaviour under WebView zoom gestures, and visual
sharpness of a raster rig at 2–4× (device pass).
