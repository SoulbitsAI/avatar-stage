# @soulbitsai/avatar-stage

Framework-free core of the Soulbits avatar stage: the engine **event model**, a
pure **event reducer**, an **adapter registry** with a lifecycle contract, the
canonical **viseme model**, the **RN ↔ WebView bridge protocol**, and the shared
**mode contract** (view modes, lazy stage lifecycle, reserved ⚑ capability flags).

One bundle, two hosts:

- **Desktop** (Wails webview) imports the bundle directly.
- **App** (React Native) hosts the bundle inside a single WebView and talks to it
  over `postMessage` envelopes.

Nothing in this package touches host APIs. The clock, the frame scheduler, the
fetch implementation and the renderer are injected, so the core runs unchanged in
a browser, a WebView, a React Native shim and in Node tests.

> **Status: 0.x.** Semver applies from `0.1.0`: breaking changes bump the minor
> while the major is `0`. The wire contract (engine payload tags, bridge envelope
> version) is versioned independently — see [Contract checks](#contract-checks).

```bash
npm install @soulbitsai/avatar-stage
```

## Model

```
engine events ──► bridge envelope (v:1, ≤60 Hz) ──► reducer (pure state)
                                                     │
                                                     ▼
                                    adapter registry ──► variant adapter
                                       (sheet/rive/vrm)
```

### 1. Reducer — `src/reducer.ts`

`reduce(state, event) => state` is pure: no clock, no randomness, no host APIs.
The only time source is the optional `t` (host-clock ms) on each event, which is
what makes snapshot replay deterministic.

State:

```ts
interface AvatarStageState {
  entityId: string | null;
  expression: {
    key: string; set: string | null; source: string | null;
    intensity: number;          // 0.11.0: dominant_intensity / 10, clamped 0..1, 1 when absent
    dominantEmotion: string | null; // 0.11.0: dominant_emotion
    entityId; messageId;
  };
  stance: string | null;
  appearance: { bindingId; libraryItemId; label; visibility; expressionKeys; stanceKeys; preview; reason } | null;
  speaking: { active: boolean; amplitude: number; viseme: Viseme | null; startedAt; until };
  listening: boolean;
  thinking: boolean;
  lastEventAt: number | null;   // host-clock ms
  warnings: StageWarning[];     // deduplicated by (code, detail)
  vocabulary: { set; pluginId; expressions; stances; mergeNote } | null;
  // 0.2.0 — zoom/view state (see §5):
  view: {
    current: { center: [number, number]; scale: number };  // eased, at rest == target
    target: { center: [number, number]; scale: number };
    name: string | null;        // "body" | "face" | declared view name | null (custom geometry)
    source: "default" | "auto" | "gesture" | "host";
    override: boolean;          // user/explicit gesture view holds against auto-zoom
  };
  // 0.12.1 — the adapter's effective built-in render style (avatar's own default):
  builtInStyle: "pbr" | "toon" | "anime" | null; // null when the adapter reports none
  // 0.15.0 — applied gaze and life layer, mirrored from the adapter:
  gaze: {
    kind: "user" | "glance" | "thinking" | "expression" | "none";
    yaw: number; pitch: number;   // applied degrees relative to the user
    headShare: number;            // share the neck and head follow (0..1)
  };
  life: { idle: "life" | "sine" | "none" };
}
```

Rules worth knowing:

- **Unknown expression keys never crash.** Once the effective vocabulary is
  known (`EXPRESSION_SET`), an unknown key degrades to `neutral` and adds an
  `unknown_expression_key` warning. Before a vocabulary exists there is nothing
  to validate against, so keys pass through. Unknown stances resolve to `null`
  with `unknown_stance_key`.
- **The face holds its last key between events.** An `AI_EXPRESSION_UPDATE`
  without `expression_key` (legacy payload) does not reset the expression.
- **Intensity is on 0..1 (0.11.0, D303).** The engine's `dominant_intensity`
  (0..10) is kept as `expression.intensity = clamp(dominant_intensity / 10,
  0, 1)`, and `1` when absent; `dominant_emotion` is kept as
  `expression.dominantEmotion` (`null` when absent). Both are carried by the
  snapshot and the state handed to adapters; Rive and sheet ignore them, the
  VRM face channel scales composed morph weights by them.
- **Foreign-entity events are ignored** with one `foreign_entity` warning: the
  engine broadcasts expression updates to every session of the entity owner.
- **Replay converges.** Re-applying the same event stream, or re-applying the
  snapshot, yields an identical state (tested). Warnings dedupe, the speaking
  window is derived (`until`), nothing counts up.

### 2. Adapters — `src/adapter.ts` + `src/stage.ts`

```ts
interface StageAdapter {
  readonly variant: string;
  mount(target, state): void | Promise<void>;
  update(state, dtMs): void;                 // pose only — never the mouth
  setSpeaking(viseme: Viseme | null, amplitude: number): void; // mouth — always last
  loadAppearance(manifest: AppearanceManifest): void | Promise<void>;
  transition(state, { crossfadeMs, reason }): void;
  setView(view: string | { center, scale }, { durationMs }): ViewApplyResult; // 0.2.0
  getViewMetrics?(): ViewMetrics | null;     // optional gesture geometry
  destroy(): void;
}
```

Register one factory per variant:

```ts
import { registerAdapter, createStage } from "@soulbitsai/avatar-stage";

registerAdapter("sheet", (options) => createSheetAdapter(options));

const stage = await createStage({
  variant: "sheet",
  manifestUrl: "/api/avatar/appearances/<id>/manifest",
  canvas: document.getElementById("stage")!,
  transitionMs: 300,          // host passes its budget (see below)
  now: () => performance.now(),
  onWarning: (warning) => console.warn(warning),
});

stage.dispatch({ type: "AI_EXPRESSION_UPDATE", payload: expressionPayload, t: Date.now() });
stage.applySnapshot(snapshot);  // GET /api/avatar/entities/:id/state
stage.start();                  // begins the rAF/timer loop
```

Frame order guarantees the viseme-compositing-last rule at the orchestration
level: `transition` → `update` (pose) → `setSpeaking` (mouth), every frame.

`createStage` never starts itself (`autoStart` is opt-in); the host owns the
lifecycle. If `requestAnimationFrame` exists it is used, otherwise a 16 ms timer
drives the loop; tests can inject a scheduler or call `stage.tick(now)` directly.

#### Crossfade budget (shared with the sheet adapter)

The plan adopts **300 ms desktop / 180–220 ms phone / 0 reduced-motion**. The
host chooses and passes it at creation; the core never guesses the device class:

```ts
import { TRANSITION_BUDGETS, resolveTransitionMs } from "@soulbitsai/avatar-stage";

TRANSITION_BUDGETS.desktop;      // 300
TRANSITION_BUDGETS.phone;        // 200 (inside the 180-220 range)
TRANSITION_BUDGETS.reducedMotion; // 0
resolveTransitionMs("phone", { reducedMotion: true }); // 0
```

#### Manifest assets + plugin-namespaced keys (host-facing cleanups)

`AppearanceManifest.assets` is the engine's **resolved asset array**
(`AppearanceAsset[]`, mirroring `management/routes_avatar.go`'s
`avatarManifestAssetDTO`): `url` is the id-addressed asset route, plus `id`,
`kind`, `mime`, `poster_url`, `content_sha256`, `flags`, `usable` and forward
compatibility for unknown fields. Hosts no longer need to cast it.

Expression/stance keys registered by plugins arrive from the engine namespaced
(`plugin:<pluginID>:<key>`, e.g. `plugin:soulbits.desktop.ui:wink`) while
appearance manifests are authored against the bare key. `matchAvailableKey()`
(exported from the package root) is the shared, exact-then-namespace match the
sheet and Rive adapters use before their `neutral` fallback:

```ts
import { matchAvailableKey, parsePluginKey, pluginNamespacedKey } from "@soulbitsai/avatar-stage";

matchAvailableKey("plugin:soulbits.desktop.ui:wink", ["neutral", "wink"]);
// -> { key: "wink", reason: "namespace" }
```

#### Rive adapter — `@soulbitsai/avatar-stage/adapters/rive`

A separate entry point that registers the `rive` variant. `@rive-app/canvas-advanced`
is an **optional peer dependency**, loaded lazily inside `mount()`; the entry is
tree-shakeable and hosts that never render Rive never load the runtime. The
state machine owns transition timing (`getDiagnostics().budget ===
"state-machine"`), and viseme inputs are written after expression/stance inputs
every frame. Host plumbing (peer install, WASM serving for desktop and the app
WebView, CSP) is documented in
[`src/adapters/rive/HOSTING.md`](src/adapters/rive/HOSTING.md).


### 3. Visemes — `src/viseme.ts`

Canonical set (VRM-ecosystem naming):

```
sil  aa  E  I  O  U  MB  FV  TH  DD  kk  CH  SS  nn  RR
```

Hosts map their analyzer output into this set (`normalizeViseme()` handles
VRM 0.x `A/I/U/E/O`, VRM 1.0 `aa/ih/ou/ee/oh`, Oculus `PP/FF` and single-letter
phoneme aliases). Adapters map it onto native morphs/inputs; `toVrm1Preset()`
gives the VRM 1.0 vowel plus a documented fallback for consonants.

Shared helpers: `rmsAmplitude()` (PCM window → 0..1 with gain/noise floor) and
`envelopeStep()` / `envelopeFromLevels()` (attack/release smoothing with a
floor).

**Viseme-compositing-last** is the rule that the mouth wins over pose morphs:

- adapters apply expression/stance pose in `update()` and must leave the mouth
  neutral there;
- `compositeVisemesLast()` writes pose then viseme by construction;
- `createMouthWriteGuard()` is an optional guard that throws `VisemeOrderError`
  when a viseme is written before the pose (use it in adapter tests).

### 4. Bridge — `src/bridge.ts`

Envelopes, both directions, `v: 1`:

| type          | direction      | carries                                        |
| ------------- | -------------- | ---------------------------------------------- |
| `stage/event` | host → stage   | one `StageEvent` (engine payloads verbatim)    |
| `stage/state` | stage → host   | wire projection of the state (telemetry)       |
| `stage/ready` | stage → host   | `variant`, `manifestId`, `transitionMs`         |
| `host/clock`  | both           | host clock reading / stage clock request       |

```ts
import {
  createHostClock, createBridgeBatcher, decodeEnvelope, encodeEnvelope,
} from "@soulbitsai/avatar-stage";

// stage side
const clock = createHostClock({ now: () => performance.now() });
const onMessage = (raw: string) => {
  const decoded = decodeEnvelope(raw);
  if (!decoded.ok) return; // log-and-drop; never throw on foreign traffic
  if (decoded.envelope.type === "host/clock") clock.apply(decoded.envelope);
  if (decoded.envelope.type === "stage/event") stage.dispatch(decoded.envelope.event);
};
```

- **Clock:** `offset = hostNow − stageNow` at handshake; half of a reported
  round trip is added for one-way compensation. Stage timestamps become host
  timestamps via `toHostClock()`.
- **Batching:** at most one flush per `1000/60` ms (≤60 Hz). Pose channels keep
  one envelope per channel, **latest-wins**; the viseme channel **coalesces**
  into a single envelope carrying the window's peak amplitude, so a fast
  lip-sync source never loses a loud frame. The state/lifecycle channel is
  **ordered FIFO** and never coalesces (a playback stop followed immediately by
  an STT start must deliver both events in order).
- **Backpressure:** a slow consumer drops the oldest pose, never queues a
  backlog. `stats()` exposes `enqueued / flushed / coalesced / dropped`.

### Event contract

Consumed engine events (values copied verbatim from `events/events.go`):

| event                            | drives                      |
| -------------------------------- | --------------------------- |
| `AI_EXPRESSION_UPDATE`           | `expression`, `stance`      |
| `APPEARANCE_UPDATE`              | `appearance` (hot swap)     |
| `EXPRESSION_SET`                 | `vocabulary` (effective set)|
| `ENTITY_UTTERANCE`               | `speaking` window           |
| `ENTITY_UTTERANCE_EDIT`          | `speaking` window           |
| `STT_SPEECH_STARTED/STOPPED`     | `listening`                 |
| `STT_START_LISTEN/STOP_LISTEN`   | `listening`                 |
| `TYPING_INDICATOR`               | `thinking`                  |
| `AVATAR_V1_REQUEST_CAPABILITIES` | (host answers a register)   |
| `AVATAR_V1_PRESENCE_REJECTED`    | (host tears down the stage) |

Also typed (outbound, for the register handshake): `AVATAR_V1_REGISTER_EXPRESSIONS`,
`AVATAR_V1_REGISTER_STANCES`. Stage-local events: `stage/snapshot`,
`host/viseme`, `host/playback`, `view_change` (0.2.0).

### 5. Views / zoom — `src/view.ts`, `src/gestures.ts` (0.2.0)

The same **view contract** for every adapter and host. Full-body is the default
view; the stage zooms in to the face while the character speaks or reacts
strongly and eases back out when idle; pinch, pan and double-tap are always
available and override automatic zoom until the next activity.

**Manifest grammar** (`views`, optional — unknown fields still tolerated; a
manifest without `views` parses with the defaults, so 0.1.3 appearances render
identically at rest):

```json
{
  "views": {
    "body": { "center": [0.5, 0.5], "scale": 1.0 },
    "face": { "center": [0.5, 0.17], "scale": 2.4 }
  }
}
```

`center` is a normalised artboard point (0–1 from the top-left), `scale` is
magnification relative to the whole-artboard fit (`1` = entire artboard
visible). Defaults when undeclared: `body` = `{[0.5, 0.5], 1}`; `face` =
`{[0.5, 0.22], 2}`, or derived from `anchors.face` / `anchors.head`
(`[x, y]` or `{center|x,y, scale?}`) when present. Extra named presets are
kept. Malformed entries are skipped with a `malformed_view` manifest warning.

**Adapter transform** — every adapter implements
`setView(target: string | {center, scale}, { durationMs })` returning
`{ ok: true, view }` or `{ ok: false, code, reason }`:

- **Rive**: resolves named views against the manifest `views`, clamps explicit
  geometry (`scale` 1–4, `center` 0–1), eases over `durationMs` in `update()`'s
  `dt`, and applies the transform **inside the alignment step**
  (`viewFrameForAlign()` transforms the frame passed to `renderer.align`, the
  runtime's contain/cover/fill math stays intact). `getViewMetrics()` exposes
  the fitted geometry for gestures.
- **Sheet**: explicitly **unsupported** (`{ ok: false, code: "unsupported",
  reason }`) — its surfaces are DOM `<img>/<video>` layers with
  `object-fit: cover`; there is no artboard coordinate space to anchor a view.
- **VRM** (0.9.0, D295): answers named `face` / `body` and manifest geometry
  presets as a 3D camera framing instead of an artboard transform; `face`
  frames head and shoulders (head ~60 % of the view in the upper part, centred,
  using the humanoid head bone when present), `body` / clear keeps the
  whole-model 10 %-margin framing, other valid geometry presets frame from
  their `center`/`scale`, and unknown/malformed views hold with a one-time
  warning. The adapter keeps the chosen view across garment switches and
  stance changes without a remount.

**State + event** — `state.view` carries `current` (eased) and `target`.
Stage-local event `view_change`:

```ts
stage.dispatch({
  type: "view_change",
  payload: { view: "face" },                     // or {center, scale}; omitted = hold
});
stage.setView("face", { durationMs: 500 });       // convenience (source: "host")
// view: null | "" clears to the default body view.
```

Reducer semantics mirror `stance_key`: explicit set holds; omitted `view`
holds; `null`/`""` clears to `body`. `source` is `default | auto | gesture |
host`. `override` defaults to true for explicit selections (`gesture`/`host`)
and false for `auto`/`default`; a speaking start or a strong (non-neutral)
expression key change clears it. Unknown names / bad geometry hold with
`unknown_view` / `invalid_view` warnings. `toWireState()` projects `view`
(additive field; envelope stays `v: 1`).

**Auto-zoom selector** — pure function `selectAutoView(input, options)` with a
unit-tested truth table (speaking → `face`; non-neutral expression change →
`face` for the hold; within hold → `face`; otherwise `body`; `override` →
no automatic change):

```ts
import { selectAutoView } from "@soulbitsai/avatar-stage";
selectAutoView({
  speaking: false, expressionKey: "joy", expressionChanged: true,
  lastActivityAt: null, now: 1000, override: false,
});
// => { view: "face", reason: "reaction", active: true, remainingHoldMs: 1200 }
```

Defaults: ease **500 ms** (`viewTransitionMs` / `autoZoom.transitionMs`),
hold **1200 ms** (`autoZoom.holdMs`). `createStage({ autoZoom: false })`
disables automatic changes; `autoZoom: { faceView, bodyView, neutralKey }`
tunes it. An in-flight transition is never restarted unless the target changes.

**Gestures** (WebView bootstrap / desktop host): `attachViewGestures(element,
stage, options)` attaches pointer handlers for pinch-to-zoom + pan (continuous
`center`/`scale`), double-tap toggles `face` ↔ `body`; scale is clamped to
`[1, 4]` (configurable `maxScale`), centre stays inside the artboard, pan is
active only while zoomed. It sets `touch-action: none` and calls
`preventDefault()` so the page never scrolls, and it only emits `view_change`
events (which ride the STATE channel's ordered FIFO queue — bridge event
ordering is untouched).

Normative details: [`docs/view-contract.md`](./docs/view-contract.md).

## Mode contract

Both hosts implement the same **normative** mode contract:
[`docs/mode-contract.md`](./docs/mode-contract.md). Short version:

- three modes — `chat-only` · `side-by-side` · `fullscreen`;
- **no appearances or `avatarsOff` ⇒ `chat-only`, always**; otherwise the
  per-entity stored preference applies; **never auto-enter** a stage mode;
- `chat-only` is a **zero-rendering** baseline: no stage instance, WebGL context,
  WASM module, decoder or media element exists;
- entering a stage mode creates the stage, leaving destroys it, and re-entry
  restores from `GET /api/avatar/entities/:id/state` (no warm state);
- reserved controls are ⚑ capability flags (`camera` → Phase 10,
  `realtime-chat-in-fullscreen` → later), rendered disabled with a tooltip.

```ts
import {
  CAPABILITY_FLAGS, capabilityFlagsForMode, resolveModeSwitcher,
  resolveStageMode, stageTransitionAction,
} from "@soulbitsai/avatar-stage";

resolveStageMode({ appearanceCount: 2, avatarsOff: false, storedPreference: "side-by-side" });
// => "side-by-side"
resolveStageMode({ appearanceCount: 2, avatarsOff: false });
// => "chat-only"   (never auto-enter)
resolveStageMode({ appearanceCount: 2, avatarsOff: true, storedPreference: "fullscreen" });
// => "chat-only"   (the global opt-out wins; the stored value survives)
stageTransitionAction("chat-only", "fullscreen"); // => "create"
stageTransitionAction("fullscreen", "side-by-side"); // => "none" (same instance)
resolveModeSwitcher({ appearanceCount: 0, avatarsOff: false });
// => { visible: true, enabled: false, reason: "no-appearances" }
capabilityFlagsForMode("fullscreen").map((f) => f.id); // => ["camera", "realtime-chat-in-fullscreen"]
CAPABILITY_FLAGS.map((f) => f.phase); // => ["10", "later"]
```

Hosts assert against the shared tables rather than re-typing them (dependency-free,
side-effect-free):

```ts
import { resolveStageMode } from "@soulbitsai/avatar-stage";
import {
  MODE_RESOLUTION_CASES, STAGE_TRANSITION_CASES, MODE_SWITCHER_CASES,
  CAPABILITY_FLAG_SNAPSHOT,
} from "@soulbitsai/avatar-stage/testdata";

for (const c of MODE_RESOLUTION_CASES) expect(resolveStageMode(c)).toBe(c.expected);
```

`StageHost { mount(): Promise<StageHandle> }` and
`StageHandle { dispatch(); snapshot(); destroy(); }` are the lazy lifecycle seam;
`Stage` from `createStage()` satisfies `StageHandle` structurally.

## Lip sync

`src/lipsync.ts` is the shared, **host-agnostic** lip-sync producer: `classifyViseme(rms, bands)` maps coarse analyzer bands (`low`, `midMid`, `midHigh`, `high`) onto a canonical viseme, and `createVisemeClassifier()` wraps it in the 2-frame hysteresis both hosts use — a one-frame blip never moves the mouth, and `changed` marks the real transitions a host should dispatch. Every threshold lives in the frozen `VISEME_CLASSIFIER_TUNING`, so calibration is data, not a fork: hosts only supply `rms` plus band magnitudes from their own audio stack (desktop `AnalyserNode`, app native RMS), scale the level with a `rmsAmplitude`-style gain, smooth it through `envelopeStep()`, and never re-implement the classifier per host.

## Contract checks

Engine payload tags are **snake_case and mirrored exactly** — `expression_key`,
`expression_set`, `stance_key`, `source`, `emotional_state`, `facial_expression`,
`dominant_emotion`, `dominant_intensity`, `intensity_label`,
`emotion_intensities`, `emotion_baselines`, `active_dyads`, `top_emotions`,
`entity_id`, `message_id`; utterance `message_id / entity_id / type / content /
audio / audio_file / audio_type / audio_duration`; appearance binding
`expression_keys_json / stance_keys_json / is_active / …`; snapshot
`current_expression / active_appearance / available_appearances /
expression_set_ref`.

Sources: `modules/cognition/base.go`, `events/events.go`, `avatar/handlers.go`,
`management/routes_avatar_state.go`, `database/models/avatar.go`,
`modules/cognition.go`.

**This is a manual diff until an auto-generated schema exists.** `test/fixtures/`
holds raw JSON samples copied from the Go shapes and
`test/payload-fidelity.test.ts` asserts their **exact key sets** plus the event
type strings — so an engine rename fails CI instead of shipping silently. When
the engine changes a tag, update the fixture, the interface and the key list in
one commit (see `test/fixtures/README.md`).

## Development

```bash
npm install
npm run typecheck   # tsc --noEmit, strict
npm test            # vitest (pure logic, no DOM required)
npm run build       # tsup -> dist/{index,testdata,adapters/sheet/index}.{js,cjs} + .d.ts/.d.cts
```

CI (`.github/workflows/ci.yml`) runs typecheck, tests and the build on Node 20
and 22 for every push to `main` and every pull request.

### Publishing

**Publishing is gated on the operator.** Tagging `v<version>` (matching
`package.json`) triggers `.github/workflows/publish.yml`, which:

1. re-runs typecheck, tests and the build,
2. verifies the tag matches the package version,
3. **fails with a clear error when `NPM_TOKEN` is not configured**, and
4. publishes `@soulbitsai/avatar-stage` (`--access public`) only then.

The job also sits behind the `npm-publish` environment, so a manual reviewer can
be required. Before the first publish the operator has to create/hold the
`@soulbitsai` npm scope and add the `NPM_TOKEN` repository secret. Provenance
(`--provenance`) can be enabled afterwards; it is intentionally not on while the
wiring is pending.

## Version history

- **0.15.0** — Gaze, head pose and the life layer (phase 7-4e): the eyes at the
  viewer, natural non-repeating movement, occasional nods and a breath before
  she speaks. The style stays Anime; no manifest is required for the defaults.

  **Gaze** (`src/adapters/vrm/gaze.ts`, pure). Each frame returns a pose
  relative to the user: yaw and pitch in degrees, a weight 0..1 and a kind
  (`user`, `glance`, `thinking`, `expression`, `none`). At the user the eyes
  hold the camera; glances away every 3–8 s for 0.4–1.2 s go 15–35° to a side
  and 2–6° up or down; listening grows the first glance interval to 6–15 s;
  speaking turns look away at the start of about seven turns in ten and
  return at the end, with 2–6 s intervals and 0.5–2 s holds between. Saccades
  every 0.9–3.2 s target ±4.6° yaw / ±2.9° pitch (four in ten to the centre),
  scale by 0.35 while speaking, and jump over 25 ms plus 2.4 ms per degree;
  microsaccades (0.5–1 s, 0.1–0.6°, any direction) and a ±0.25° fixation
  jitter keep the eyes alive. Saccades pause while the expression has the eyes
  closed. Thinking looks up and to her left (yaw −18°, pitch 14°) with slow
  drift and returns to the user over 300 ms. Expressions map `sadness` to
  `down` (`-12°` pitch), `anger` to `user`, and a descriptor `gaze` word
  (`user`, `down`, `away`, `none`) wins. The head follows `headShare` (0.3 by
  default) of the gaze's target pose only (the user, a glance, thinking, the
  expression's word), eased over a 150 ms time constant so the eyes lead and
  split two fifths on the neck and three fifths on the head; saccades,
  microsaccades and fixation jitter move the eyes only and leave the head
  still.

  **Look-at and eyes.** The rig computes the direction from the posed head to
  the camera through the new optional `VrmViewport.getCameraWorldPosition()`
  accessor (the default viewport returns the camera's world position; the
  adapter passes it in every view). Head and camera world transforms are read
  from `matrixWorld` elements (position and normalized basis columns; the
  rig never hands plain objects to Three's `Vector3`/`Quaternion` methods),
  with a structural fallback for fakes. It drives `vrm.lookAt.yaw` and
  `.pitch` in degrees before `vrm.update`, with `autoUpdate` off and `target`
  null, so the model's range maps apply (`VrmLookAtLike` joins `VrmLike` in
  `runtime.ts`). A model without look-at gets its normalized `leftEye` and
  `rightEye` bones rotated directly, clamped to 30° yaw and 15° pitch; the
  report carries the angles actually applied. A camera-direction read failure
  is visible in diagnostics (`motion.gaze.camera`: `applied`, `unavailable`
  or `error`, and `cameraError`), including a throwing camera accessor.

  **Head pose per expression.** The built-in table (`VRM_EXPRESSION_HEAD_POSE`
  — joy up 3° with a 3° tilt, trust 4° tilt, fear back 4°, surprise back 5°,
  sadness down 6°, disgust 8° turned and 3° down, anger 4° down, anticipation
  5° turned with the opposite tilt, neutral none) is scaled by the expression
  intensity; a descriptor `expressions[key].head` block wins. The pose is
  split two fifths on the neck and three fifths on the head. Changes ease over
  250 ms; at the start of a speaking turn the head and the face change on the
  same frame. Between turns a 0.5 s buffer holds against flickering keys and
  the pose eases over 600 ms.

  **Life layer** (`src/adapters/vrm/life.ts`, pure). Breathing cycles 12–20
  times a minute, two fifths in and three fifths out, with slow wandering of
  rate and depth (by a third) and a deeper 1.5× breath over 2 s every 20–60 s,
  on the upper chest and shoulders. Seeded noise micro-movements move the
  head, neck, upper chest, hips and arms with the document's amplitudes and
  scales; a state profile scales them (idle 1, listening 0.5, thinking 0.6,
  speaking 1.3), blended in over 1.6 s and out over 3 s. Idle head drift
  retargets ±1–2.6° every 6–15 s with a critically damped spring (stiffness 6);
  speech accents of 0.5–1.5° every 0.9–2.5 s use stiffness 15. Listening leans
  the spine 2° and tilts the head 3°; the listening profile and pose hold for
  2 s after the flag falls (restarted on any rise) so short voice-detector
  pauses do not fade them out. A nod of 4° down and back over 0.6 s comes in
  about a third of listening ends after a continuous 1.5 s or more, doubles in
  a fifth, at most once in 8 s, near once a minute in a long unbroken listen,
  and never while she speaks. A breath before speaking lifts the chest 1.5°
  over 0.35 s and releases over 1.2 s in a third of the starts, at most once
  in 20 s. The same seed gives the same motion; the seed comes from
  `motion.random` at rig creation (`motion.seed` wins), with a fixed fallback
  seed for reproducible renders and tests. The idle mode defaults to `"life"`;
  `"sine"` is the exact 0.14.0 idle (same quaternions for a fixed time) and
  `"none"`/`false` leaves the rest pose only.

  **Behaviour block.** A look's `manifest_json` may carry a top-level
  `behaviour` object (the US spelling `behavior` is accepted at the root; an
  authored `manifest.behaviour` layer works too), read from raw and validated
  leniently with structured issues: `gaze` (`mode`: life/user/none,
  `headShare`, `glance.every`, `glance.hold`, `saccade.every`,
  `saccade.degrees` as a number or `{yaw, pitch}`), `life` (`idle`: life/sine,
  `breath` `{enabled, rate, depth}`, `micro`, `listeningNod`
  `{enabled, chance, minGap, double}`, `breathBeforeSpeaking`
  `{enabled, chance, minGap}`, `blink` `{speakingEvery, double}`) and
  `states` (`thinking`, `listening`, `speaking`: a `gaze` word, a `glance`
  factor and a `blink` factor). Unknown fields become `unknown_field` warnings
  (one per field) and wrong types `malformed_behaviour` warnings; valid parts
  are kept and the block never throws.

  **Reports.** `snapshot().gaze` gains the kind, applied yaw/pitch and head
  share; `snapshot().life` the idle mode; the wire projection carries `gaze`;
  `getDiagnostics().motion` gains `gaze` (including the camera read state
  `camera` and `cameraError`), `life` and `state` (`listening`, `thinking`,
  `speaking` as the rig sees them).

  **Blink modulation.** Speaking couples blinks to speech at 1.4–3.2 s with a
  double blink in a fifth; thinking slows them ×1.5; listening leaves the
  schedule unchanged; the behaviour block sets the intervals, the double
  probability and the state factors. The shared `BlinkScheduler` gained
  `setSchedule`, `getIntervalMs` and a double-blink option; its defaults are
  unchanged.

  **Composition order.** Each frame: rest pose, idle (sine or life),
  expression head pose, the gaze's share (neck and head, two fifths / three
  fifths), nod and breath, the pose probe; then the eyes through the look-at
  or eye bones; then the face, blink and expression weights and, in the
  adapter, `vrm.update`. Nothing resets the springs.

  **Implementation.** New `src/adapters/vrm/gaze.ts` and `life.ts`;
  `motion.ts` (head pose table, gaze/life application, look-at/eye fallback,
  blink modulation, composition and diagnostics), `manifest.ts` (behaviour
  grammar), `adapter.ts` (block read, camera/speaking-until plumbing, reports),
  `runtime.ts` (`VrmLookAtLike`, world-quaternion seam, camera accessor),
  `blink.ts` (dynamic schedule), `reducer.ts`, `adapter.ts`, `stage.ts`,
  `bridge.ts` and `index.ts` (reports and wire). No render-contract change;
  `package.json` and its lock at `0.15.0`.

  **Tests.** 890 tests in 53 files passing (the 821 existing stay green; 69 new
  across `gaze.test.ts`, `life.test.ts`, `behaviour.test.ts`,
  `gaze-life-rig.test.ts`, `gaze-life-adapter.test.ts` and the default
  viewport camera-accessor test). **Verification.** `npm.cmd run typecheck`
  clean; `npm.cmd test` clean; `npm.cmd run build` clean; work uncommitted.

  **Deviations.** The life/gaze seed falls back to a fixed constant when no
  `motion.random` is injected (tests and renders stay reproducible; an
  injected `random` still seeds from it and `motion.seed` wins); the
  between-turn emotion ease is a 600 ms exponential time constant while the
  same-turn start uses a 250 ms time constant; `headShare` shares the gaze
  module's target pose (the user, a glance, thinking, the expression's word;
  not the camera direction, saccades, microsaccades or fixation jitter) with
  the neck and head, eased over a 150 ms time constant; the listening profile
  and lean/tilt hold for 2 s after the listening flag falls and a rise
  restarts the hold; diagnostics `motion.gaze` adds `camera` and `cameraError`
  for the camera-direction read; with no speaking duration
  (`speaking.until`) the speaking turn's gaze holds its promised return 1.5 s
  past the falling edge; the thinking head tilt is 2.5°; the behaviour block adds
  `life.blink` (`speakingEvery` in seconds, `double`) and `blink` factors
  under `states` for the modulation defaults; a descriptor's `head` block is
  scaled by the expression intensity like the built-in table; the exact
  0.14.0 `idle: "sine"` quaternions require the gaze share to be off
  (`behaviour.gaze.mode: "none"`), since gaze is on by default; the fallback
  eye report returns the clamped applied angles while the look-at path
  reports the written angles for the model's own range maps to clamp.

- **0.14.0** — The pose probe: a test aid for the emulator motion run
  (phase 7-5, 7-4's "gaze and head" first stone).

  **What it is.** A test aid, not a look or behaviour setting: an additive
  rotation probe on the humanoid `head` and `hips` bones, in degrees, set by
  the host or a development route (`setPoseProbe`), absent from every manifest,
  `RenderSettings` and persisted state. The style is Anime; the probe is for
  measuring the spring bone motion live.

  **Action and validation.** `setPoseProbe` takes
  `{ headYaw?, headPitch?, headRoll?, hipsYaw? }` in degrees: absent or `null`
  is 0; the head axes clamp to ±60° and `hipsYaw` to ±45°; a non-number field
  is dropped with one `invalid_pose_probe` warning (once per field) and the
  rest applies. `Stage.setPoseProbe(action)` queues the stage-local action;
  `StageAdapter.setPoseProbe` is optional (Rive and sheet ignore it).

  **Motion rig.** In `src/adapters/vrm/motion.ts` the probe rotations are added
  each frame after the rest pose and the idle and before `vrm.update`, on the
  normalized humanoid `head` (`headYaw` about Y, `headPitch` about X,
  `headRoll` about Z) and `hips` (`hipsYaw` about Y) bones — the axes the idle
  already uses. The applied value approaches the target exponentially with a
  120 ms time constant (`POSE_PROBE_TIME_CONSTANT_MS`), frame-rate independent
  on the rig's real delta; nothing resets the springs on its account.

  **Lifecycle and reports.** Zero unless set; a look change builds a new
  session whose rig starts at zero; `setPoseProbe({})` zeroes it at once; it is
  not persisted. `snapshot().poseProbe` and the adapter/motion diagnostics
  carry the applied probe in degrees.

  **Implementation.** `src/events.ts` (action, parser, limits, issue type),
  `src/reducer.ts` (state field, action warning), `src/stage.ts` (dispatch and
  snapshot mirror), `src/adapter.ts` (optional methods), `src/adapters/vrm/`
  `motion.ts` and `adapter.ts` (rig, smoothing, diagnostics, lifecycle). No
  change to the render contract or any manifest; `package.json` and its lock
  at `0.14.0`.

  **Tests.** 821 tests in 48 files passing (the 811 existing stay green plus 10
  new in `test/adapters/vrm/pose-probe.test.ts`: validation and clamping,
  reduction warnings, the four rotations on the right bones after idle, the
  120 ms frame-rate-independent smoothing and immediate clear, clamping and
  missing bones, no spring resets, diagnostics and snapshot reports, and a
  look change clearing the probe). **Verification.** `npm.cmd run typecheck`
  clean; `npm.cmd test -- --run` clean; `npm.cmd run build` clean; work
  uncommitted.

- **0.13.1** — The material classifier speaks only generic English words
  (phase 7-6a, D311).

  **Rule. The convention.** Toon and Anime tell the six material kinds apart
  only by plain English words in the material's name, then the node's name. A
  model's exporter names its materials and nodes in this vocabulary; the
  classifier carries no source-model terms:

  - `face`: contains `face`
  - `skin`: contains `skin`; a node named `body` or starting with `body_`
  - `hair`: contains `hair`
  - `eyes`: one of `eye`, `brow`, `lash`, `nose`
  - `cloth`: one of `cloth`, `dress`, `shirt`, `jacket`, `skirt`, `bottom`,
    `bra`, `panties`, `shorts`, `socks`, `shoes`, `glove`, `bag`, `accessory`,
    `garment`, `outfit`
  - `other`: one of `tooth`, `teeth`, `tongue`, `mouth`

  A name that matches none keeps today's default (`other`). The per-kind rules,
  outline, shade and rim scales are unchanged. A shape used by a face block is
  named `eyes_…`, `brows_…` or `mouth_…`, so the face channel finds its group by
  name (the manifest's explicit `mouth` and `brows` keys remain the first word
  on a group).

  **Implementation.** `src/adapters/vrm/render.ts`: the token lists and comment
  now carry only the generic words; the source-model terms are gone. The
  `classifyFaceMorph` comment in `src/adapters/vrm/face.ts` states the shape
  naming convention; its logic is unchanged.
  **Tests.** 811 tests in 47 files passing (the 807 existing stay green plus 4
  new: generic-word, default, node-fallback classification; a guard test that
  scans every file under `src` for source-model fragments; and shape-name
  classification and a graded eyes/brows group-routing test).
  **Verification.** `npm.cmd run typecheck` clean; `npm.cmd test -- --run`
  clean; the build is deferred (dist is left at 0.13.0 for the on-going proof),
  work uncommitted.

- **0.13.0** — Spring bone update and resets; garments follow simulated bones
  (phase 7-5 B1, B2, B4).

  **Rule. The clamp.** The seconds handed to `vrm.update` are at most 50 ms a
  frame (`VRM_MAX_SPRING_STEP_SECONDS = 0.05`, exported from
  `@soulbitsai/avatar-stage/adapters/vrm`); the motion rig keeps the frame's
  real delta. A stall, a hidden tab or a slow frame therefore advances the
  spring bones by at most one 50 ms step instead of a leap. The frame order is
  unchanged: the rig, then `vrm.update`, then the face (`applyFace` after it).

  **Rule. The resets.** The springs return to their rest state when the pose
  jumps: on a stance change (once, in the frame the new stance is applied), on
  a mount (the model shown again after it was hidden), and on the explicit
  `VrmAdapter.resetSpringBones()` call that a teleport will use later. The
  adapter tracks the applied stance from the loaded document and in
  `transition()`/`update()`, calling the spring manager's `reset()` through the
  structural `springBoneManager` seam; a model without springs or a fake
  without the seam is a no-op. A look change builds a new model and runtime
  (its own reset). A form S state reuse and a garment switch change no pose
  and reset nothing. A reset error is warned once and contained.

  **Rule. Garments follow.** A garment mesh's skeleton holds the body's own
  bone objects, by name, whichever of the body's skeletons owns the bone: the
  adapter gathers all body skeletons (`findSkeletons`), `findSkeleton(root,
  boneName?)` finds the skeleton that owns a named bone, and `attachGarment`
  accepts one skeleton or all of them, building its name → bone map across
  them. A bone the body lacks stays the garment's own (rigid), as today, and a
  simulated bone the garment names carries the garment with it.

  **Implementation.** `src/adapters/vrm/runtime.ts`: `VrmSpringBoneManagerLike`
  (`update?`, `reset?`, `setInitState?`) and `VrmLike.springBoneManager`.
  `src/adapters/vrm/adapter.ts`: the exported
  `VRM_MAX_SPRING_STEP_SECONDS`, the clamp on the delta given to `vrm.update`,
  the stance bookkeeping, the reset helper, the reset in `mount()`, the public
  `resetSpringBones()`, and the all-skeletons body lookup in
  `loadFormBAtCap`. `src/adapters/vrm/garment.ts`: `findSkeletons`,
  `findSkeleton`'s optional bone name, and `attachGarment` over one or more
  body skeletons. `src/adapters/vrm/index.ts` re-exports them. No core stage
  API, render contract or manifest change; `package.json` and its lock at
  `0.13.0`.

  **Tests.** 807 tests in 46 files passing (the 795 existing stay green plus 12
  new: `test/adapters/vrm/physics.test.ts` with `FakeSpringBoneManager` and
  `fakeSpringVrm` in `fakes.ts` covering the 50 ms clamp on a 5 s gap, normal
  frames, the rig's real delta, one reset on a stance change and none after or
  on an expression change, mount and explicit resets, no reset on form S reuse
  or a garment switch, a fresh runtime after a look change, a spring-less
  model unchanged, and a garment following a simulated joint across two body
  skeletons; plus `test/adapters/vrm/garment.test.ts` for the named-bone
  lookup and the two-skeleton bind). **Verification.** `npm.cmd run typecheck`
  clean; `npm.cmd test -- --run` clean; `npm.cmd run build` clean; work
  uncommitted.

- **0.12.2** — The blink yields to closed eyes (phase 7-4a, D310).

  **Rule.** While the expression has the eyes closed — a `closesEyes` grade is
  showing its closed face, from the moment its blend weight starts rising
  (positive weight while the closing-eyes rule allows it) — a running blink is
  released at once and no blink starts. When the eyes open again (intensity
  leaves the closing grade, the speaking window closes, or the closed-eyes
  budget is spent), the shared blink scheduler resumes as after a start: a
  fresh first delay of 1.5 to 4 s (bounded by the manifest interval when one is
  declared), so the eyes do not shut again right after opening. Open eyes keep
  the blink additive (D305). A model blinked through the `blink` preset
  follows the same rule. `blink: "none"` is unchanged (it still resumes with a
  regular interval).

  **Implementation.** `VrmFaceChannel.hasClosedEyes()`
  (`src/adapters/vrm/face.ts`) reports whether a `closesEyes` grade has
  positive blend weight at the current intensity and is allowed to show its
  closed eyes (speaking condition and budget). The VRM motion rig
  (`src/adapters/vrm/motion.ts`) syncs blink suppression from it in
  `setExpression`, `setSpeakingActive`, `setSpeaking` and each `update` (also
  after `face.update()` spends the budget). While closed it disables the
  scheduler and clears `blinkWeight` at once; on the open transition it calls
  `BlinkScheduler.setEnabled(true, { freshFirstDelay: true })`.
  `BlinkScheduler.setEnabled` gained optional `BlinkEnableOptions`
  (`freshFirstDelay`, default `false`, keeping the existing regular-interval
  reschedule for other callers and `blink: "none"`); `BlinkEnableOptions` is
  exported from the package root.

  **Tests.** With fakes: `hasClosedEyes()` reports from the first positive
  closing-grade weight and follows speaking, the budget and resets; a blink
  scheduled inside a closed grade never shows; an in-flight blink is released
  when the grade closes (tested from the first rising weight); the scheduler
  resumes with a fresh first delay (1500 ms vs regular 2500 ms) when the eyes
  open; a non-closing graded expression keeps additive blinks; the `blink`
  preset follows the same yield; `blink: "none"` still resumes with a regular
  interval; scheduler re-enable with `freshFirstDelay` is tested directly.
  **795 tests in 45 files passing** (the 787 existing tests stay green plus 8
  new).

  **Proof (2026-12-29, head-only per D306).** Under
  `avatar-assets/.current_work/render-20261228/blink-yields/`:
  `blink-yields-proof.html`, `capture-blink-yields.mjs`,
  `analyze-and-compose.py`, `face-block.json` (her body look's face block from
  the dev descriptor, verbatim), `crop-boxes.json`, `before-strip.png` and
  `after-strip.png` (2892×1919; 300 frames each at 40 ms over 12 s; head-only
  camera `visibleHeight` 0.3, `centerY` 1.515, fov 30°; full-frame crop
  `0,0,600,800`). Every frame was checked: hair top y 152, chin line y 776,
  frame bottom y 800, all 300 per run OK. Her manifest `joy` at intensity 1
  with the speaking window open and the scheduler running with her manifest
  `blink.morphs` (`Eye Closed`) at the default intervals; the run is
  repeatable through a seeded LCG random source (seed 20261229) for the
  scheduler. Before the change (stage 0.12.1): 16 blank frames in 2 runs of 8 frames
  (320 ms) each, 2840–3120 ms and 3240–3520 ms (a double blink inside the 5 s
  closed window); after: 0 blank frames (blinks still appear after the budget
  opens the eyes at 5 s, at 6600–6880 ms and 11680–11960 ms). Diagnostics
  reported ready with zero warnings and zero issues; model SHA-256
  `5FF5F325…D77589B3`.

  **Verification.** `npm.cmd run typecheck` clean; `npm.cmd test -- --run`
  **795 tests in 45 files passing**; `npm.cmd run build` clean;
  package/package-lock at `0.12.2`; work uncommitted.

- **0.12.1** — The built-in style follows the model (phase 7-4a, D309).

  **Rule.** When the render document does not author `style` — neither through
  the set's `render` (`authoredRender`) nor through the user's overrides
  (`mergeRender` / `setRender`) — the VRM adapter's built-in style follows the
  loaded model: `anime` when the model carries at least one toon material
  (`VRMC_materials_mtoon`, loaded by three-vrm as an `MToonMaterial` with
  `isMToonMaterial === true`), else `pbr` (Soft). An authored `style` always
  wins. Soft's and Toon's looks are unchanged, and Anime's built-in defaults
  are the D300 ones already in `src/render.ts`.

  **Implementation.** `resolveRenderSettings(settings, builtInStyle?)` in
  `src/render.ts` gains an optional second argument used only when the
  settings do not author `style` (default stays `"pbr"`, so direct callers
  keep the 0.10.0 behaviour). `modelHasToonMaterials(root)` in
  `src/adapters/vrm/runtime.ts` walks the loaded model's nodes and their
  `material` surface(s) (`VrmNodeLike.material`, `VrmMaterialLike`). The VRM
  adapter evaluates the built-in style at load over the appearance's loaded
  models (the look/body in forms R/S, the body plus its garments in form B),
  re-evaluates it when a look changes (including a form S state reuse), and
  re-resolves the last render input so a `style` absent from `document.render`
  or from `setRender` (including `null` / `{}`) follows the model while an
  authored `style` stays. Clearing a session returns the built-in style to
  `"pbr"`.

  **Contract field (0.12.1).** The effective built-in style is readable by the
  host as:
  - `Stage.snapshot().builtInStyle` (also `getState().builtInStyle`, type
    `"pbr" | "toon" | "anime" | null`, `null` before a load or for adapters
    that render no styles);
  - `VrmAdapterDiagnostics.builtInStyle` (`"pbr" | "anime"`, from
    `getDiagnostics()`, via the optional `StageAdapter.getBuiltInStyle?()`);
  - `WireStageState.built_in_style` in the bridge's `stage/state` projection
    (`null` when unreported).

  The app's sheet treats it as the avatar's own default, so the highlighted
  style is the one the stage draws (D287's tiers: the user's change, then the
  avatar's own default, then this one).

  **Tests.** With fakes: a model with toon materials starts in Anime (D300
  defaults), one without in Soft (`DEFAULT_RENDER_SETTINGS`); an authored
  style wins from the set tier (`document.render`) and from the user tier
  (`setRender`), and an absent style falls back to the model's built-in style;
  a look change re-evaluates; a form B outfit considers its garments; the
  model scan handles single/array materials; the snapshot/diagnostics/wire
  fields report the style; `resolveRenderSettings`'s second argument is tested
  directly (the 777 existing tests stay green with the new field added to the
  wire-key expectation).

  **Proof (2026-12-29, head-only per D306).** Under
  `avatar-assets/.current_work/render-20261228/built-in-style/`:
  `built-in-style-proof.html`, `capture-built-in-style.mjs`,
  `built-in-style.png` (1264×1004, side by side), `built-in.png` and
  `soft.png` (600×800 head-only cells, full-frame crop `0,0,600,800`, top of
  the hair y 152/155 to just below the chin, no shoulders), and
  `crop-boxes.json` (camera `visibleHeight` 0.3, `centerY` 1.515, fov 30°;
  stage `face` view unchanged). Her calm face is a composed `neutral` with
  `Eye Impatient` and `Mouth Excited (Broad), Closed` at 1. Left: no render
  settings at all — diagnostics reported `builtInStyle: "anime"` and
  `render.style: "anime"`, ready with zero warnings/issues. Right: the same
  face and camera with `{ style: "pbr" }` chosen explicitly.

  **Verification.** `npm.cmd run typecheck` clean; `npm.cmd test -- --run`
  **787 tests in 45 files passing**; `npm.cmd run build` clean;
  package/package-lock at `0.12.1`; work uncommitted.

- **0.12.0** — Graded faces and the rule for closing eyes (phase 7-4a, D305):
  an extension of the 0.11.0 face channel.

  **Manifest grammar (`adapters/vrm/manifest.ts`; `VrmGradeSpec`).**
  An expression has either the 0.11.0 single form (`preset` / `morphs` /
  `mouth`) or `grades`, never both; declaring both is a warning-level
  `malformed_expressions` issue at the expression path and the grades form is
  used. A graded expression's `grades` is one to four entries, ascending by
  `at`, the first at `0` and the last below `1`; invalid entries are skipped,
  bad counts/order/endpoints produce `malformed_expressions` warnings, and
  non-ascending entries are sorted ascending after the issue. Each grade has
  required `at` (number 0..1), optional `preset` (default null), `morphs` and
  `mouth` (empty maps), `closesEyes` (boolean, default false), `eyesOpen`
  (morph-weight map or null), `closedEyesMaxSeconds` (non-negative finite
  number, default 5), and `closedEyesWhile` (`"speaking"` default, or
  `"always"`). Unknown fields are warning-level `unknown_field` issues; wrong
  types are warning-level `malformed_expressions` issues with defaults kept.
  `blink`, `head` and `gaze` stay at expression level; `scaleWithIntensity`
  defaults to **false** for a graded expression (true for the single form).

  ```jsonc
  "joy": {
    "grades": [
      { "at": 0,    "morphs": { "Eye Smiling": 1 },       "mouth": { "Mouth Happy (Slight)": 1 } },
      { "at": 0.45, "morphs": { "Eye Happy": 1 },         "mouth": { "Mouth Happy (Moderate)": 1 } },
      { "at": 0.75, "morphs": { "Eye Happy, Closed": 1 }, "mouth": { "Mouth Happy (Broad)": 1 },
        "closesEyes": true, "eyesOpen": { "Eye Happy": 1 },
        "closedEyesMaxSeconds": 5, "closedEyesWhile": "speaking" }
    ],
    "blink": "additive", "head": { "pitch": -4 }, "gaze": "user"
  }
  ```

  **Blend (`adapters/vrm/face.ts`; exported `blendGradeWeights`).**
  The engine intensity (0..1) selects the grade row: below the first grade's
  `at` and above the last the nearest grade holds at full weight; between two
  neighbouring grades the two weights are linear in intensity
  (`t = (I - atLower) / (atUpper - atLower)`, weights `1 - t` and `t`, summing
  to 1) and each grade's eye/brow/mouth maps are blended by those weights.
  Graded blends do not scale by intensity by default because the grades carry
  it; `scaleWithIntensity: true` scales the blended result by intensity as
  well. Mouth yield (`1 - mouthYield`) and the raw viseme/blink additive layers
  are unchanged.

  **The rule for closing eyes (`adapters/vrm/face.ts`).** A grade with
  `closesEyes: true` shows the eyes of its `morphs` only while allowed:
  `closedEyesWhile: "speaking"` requires the speaking window active
  (`state.speaking.active` from the adapter; `"always"` skips that condition),
  and no closing grade may accumulate more than `closedEyesMaxSeconds` (default
  5) of time while its closed eyes are actually shown, counted per expression
  activation. The budget counts only while the closed eyes are shown: it pauses
  while silent (speaking condition false), while the closing grade has no blend
  weight, and after it is spent; it resets only when the expression key changes
  (an intensity update for the same key keeps the elapsed budget). Once spent,
  the open alternative holds until the key changes. When closed eyes are not
  allowed, the grade's eyes come from `eyesOpen` if declared; otherwise from
  the nearest lower grade that does not close its eyes; if there is none, the
  grade writes no eye shapes. Brows and mouth of the grade stay; blink remains
  additive on top of whichever eyes are shown. Graded expressions mark a pose
  transition like other expressions; their manager preset base (when a grade
  declares `preset`) blends with the grade weights and is not halved.

  **Proof (2026-12-29; content is a test fixture using the grammar example's
  names, not final calm-face content).** Under
  `avatar-assets/.current_work/render-20261228/face-grades/`:
  `face-grades-proof.html` and `capture-face-grades.mjs` load the candidate
  body, face view, blink off, idle motion off. Contact sheet
  `face-grades.png` (1290×1144) and seven 600×800 cell pictures:
  `joy_i02.png`, `joy_i045.png`, `joy_i075.png`, `joy_i10.png` (joy along its
  row at intensities 0.2, 0.45, 0.75 and 1.0, speaking window active, fresh
  activation per cell) and `intense_silent.png` (open `eyesOpen`),
  `intense_speaking.png` (closed within the 5 s budget), `intense_spent.png`
  (open after the budget is spent). Diagnostics reported ready with zero
  warnings and zero issues; the candidate file stayed at SHA-256
  `5FF5F325…D77589B3` during capture (no reload needed).

  **Verification.** `npm.cmd run typecheck` clean; `npm.cmd test -- --run`
  **777 tests in 45 files passing** (the 0.11.0 tests green plus grade
  parsing/issue/exclusivity tests, blend at/between `at` tests, closing-eyes
  rule branch/budget/speaking/open-alternative/fallback/reset tests with fake
  clocks and speaking windows, and rig/blink-additive tests);
  `npm.cmd run build` clean; package/package-lock at 0.12.0; work uncommitted.

- **0.11.0** — Face channel from raw morphs, and intensity in the core (phase
  7-4a):

  **Core (`events.ts`, `reducer.ts`, `stage.ts`).**
  `StageExpressionState` gains `intensity` (0..1, the engine's
  `dominant_intensity` divided by 10 and clamped, `1` when absent) and
  `dominantEmotion` (`dominant_emotion`, `null` when absent). Initial state is
  `intensity: 1`, `dominantEmotion: null`; `AI_EXPRESSION_UPDATE` and the
  `stage/snapshot` anchor carry both; `Stage.snapshot()` is the state including
  both; the stage marks a changed intensity as a pose change and hands the
  state (key, intensity, dominantEmotion) to `adapter.transition`/`update`.
  Rive and sheet ignore the new fields. `dominant_intensity` of 0 / 5 / 10
  yields 0 / 0.5 / 1; out-of-range values clamp.

  **Manifest grammar (`adapters/vrm/manifest.ts`; `VrmManifest` gains
  `expressions`, `visemes`, `blink`).**
  A VRM look, body or garment may carry the 7-4a grammar:

  ```jsonc
  {
    "expressions": {
      "joy": {
        "preset": "happy",                                  // optional preset base
        "morphs": { "Eye Happy": 1, "Eyebrow Smug": 0.3 },  // eyes and brows
        "mouth": { "Mouth Happy (Broad)": 0.8 },            // mouth group; yields to visemes
        "blink": "additive",                                // "additive" (default) or "none"
        "head": { "pitch": -4, "yaw": 0, "roll": 6 },       // parsed for the head slice
        "gaze": "user",                                     // parsed for the gaze slice
        "scaleWithIntensity": true                          // default true
      }
    },
    "visemes": { "aa": { "morphs": { "Mouth Big A": 1 } }, "I": { "preset": "ih" } },
    "blink": { "morphs": { "Eye Closed": 1 }, "interval": [2, 6], "duration": 220 }
  }
  ```

  Parsed types are exported as `VrmExpressionSpec`, `VrmVisemeSpec`,
  `VrmBlinkSpec`, `VrmHeadSpec`; every part is optional. `expressions` entries
  default to `preset: null`, empty `morphs`/`mouth`, `blink: "additive"`,
  `head: null`, `gaze: null`, `scaleWithIntensity: true`, and
  `composed = morphs or mouth non-empty`. Unknown fields in the new blocks get a
  warning-level `unknown_field` issue; wrong types get warning-level
  `malformed_expressions` / `malformed_visemes` / `malformed_blink` issues
  (valid parts kept); non-object blocks are ignored with the same warning
  codes. A manifest without `expressions`, `visemes` and `blink` yields empty
  maps + `blink: null` and behaves exactly like 0.10.0 (the existing 0.4.0
  motion tests stay green).

  **Face channel (`adapters/vrm/face.ts`, exported from the VRM entry).**
  `VrmFaceChannel` reads the structural mesh surface added to `VrmNodeLike`
  (`morphTargetDictionary`, `morphTargetInfluences`) across every mesh carrying
  it. It writes three groups — `eyes`, `brows`, `mouth` (`morphs` names are
  classified `Eyebrow`/`Brow` → brows, `Mouth` → mouth, otherwise eyes; the
  explicit `mouth` map is always mouth). Per-target weights cross-fade from
  their current values to the new expression within the stage transition
  budget (`crossfadeMs`, `<= 0` snaps) via `envelopeStep`; the mouth group is
  multiplied by `1 − mouthYield` (the viseme weight) so a viseme yields only
  the mouth while eyes and brows stay. `scaleWithIntensity: false` leaves a
  composed expression's weights unscaled; default true multiplies all groups by
  intensity. Raw viseme morphs and blink morphs add as separate layers (sum
  clamped to 0..1). A morph name the model lacks is never written; the rig
  collects the referenced names once and the adapter adds one structured
  `missing_morph` warning issue per missing name at load (also logged).

  The adapter calls `VrmMotionRig.applyFace()` after `vrm.update()` every frame
  so the raw weights survive three-vrm's expression-manager clear/reapply of
  its bound morph targets.

  **Motion rig (`adapters/vrm/motion.ts`).**
  `setExpression(key, crossfadeMs, intensity = 1)` resolves the key in order:
  manifest `expressions[key]`, legacy `expression_map`, `VRM_EMOTION_ALIASES`,
  then a VRM preset name (else none). A composed entry writes its raw morph
  groups through `VrmFaceChannel` and scales by intensity; a preset-only entry
  (or any expression resolved to a file preset through map/alias/preset) keeps
  the 0.4.0 manager preset path and its `1 − 0.5 × mouthWeight` halving.
  `neutral` may be composed and is applied at rig construction. A composed
  expression's manager base preset (when `preset` is also given) is applied as
  a base and is not halved. `expressions[key].blink: "none"` suspends the
  shared blink scheduler while that expression is active and restores it
  afterward, keeping the host's `setBlink` switch.

  Viseme resolution is `visemes[viseme]` (raw morphs and/or a preset), else
  legacy `viseme_map`, else the core VRM preset table / vowel fallback; `sil`
  is closed unless a `visemes` or `viseme_map` entry maps it. Raw viseme
  weights use the same ~40 ms attack / ~120 ms release smoothing and write
  through the face channel.

  `blink.morphs`, when present, replace the `blink` preset (raw morphs at the
  blink weight; the manager `blink` preset is not written) and let a model
  blink without a standard `blink` expression. `BlinkSchedulerOptions` gains
  optional `intervalMs: [min, max]` (used for the first delay and regular
  intervals) and `durationMs` (whole blink curve; phases keep the 80:70:170
  proportions); manifest `blink.interval` seconds × 1000 and `blink.duration`
  ms feed them, so both are applied.

  **Proof (2026-12-28, content is a test fixture — the calm-face study is in
  progress and her content is not final).** Scratch page
  `avatar-assets/.current_work/render-20261228/face-channel/face-channel-proof.html`
  and script `capture-face-channel.mjs` load the candidate body with a test
  manifest composing `neutral`, `joy` and `anger` plus `visemes.aa` and
  `blink.morphs`, face view, blink off, idle motion off. Contact sheet
  `avatar-assets/.current_work/render-20261228/face-channel/face-channel.png`
  (976×1646; 3 rows × 3 columns: intensity 0.3, intensity 1.0, intensity 1.0
  with viseme `aa`) and the nine cell pictures
  `neutral_i03.png`, `neutral_i10.png`, `neutral_i10aa.png`, `joy_i03.png`,
  `joy_i10.png`, `joy_i10aa.png`, `anger_i03.png`, `anger_i10.png`,
  `anger_i10aa.png` (600×800 each) show the face changing with intensity and
  only the mouth yielding to the viseme; diagnostics reported ready with zero
  warnings and zero issues.

  **Verification.** `npm.cmd run typecheck` clean; `npm.cmd test -- --run`
  **768 tests in 45 files passing** (741 baseline + intensity/snapshot tests,
  grammar/issues tests, face-channel group/cross-fade/yield/intensity/missing
  tests, composed expression/fallback/viseme-raw/blink-morph/blink-none tests,
  custom blink scheduler timing tests, stage/adapter hand-off and missing-morph
  issue tests); `npm.cmd run build` clean; package/package-lock at 0.11.0; work
  uncommitted.

- **0.10.0** — Anime tuning round D297: cast shadows from the key light (step
  1), measured shadow looks (step 2), the proposal picture (step 3) and the
  owner's pick of proposal B for Anime's defaults (D300).
  `RenderSettings` gains one shared field, optional like the others
  (an absent field keeps the style's default, so Soft and Toon keep their
  looks):

  | Field | Type and range | Default |
  | --- | --- | --- |
  | `light.shadows` | `"off"` \| `"soft"` \| `"strong"` | style built-in: `"off"` for Soft and Toon, `"strong"` for Anime (D300) |

  The core exports `RenderShadowMode`, `RENDER_SHADOW_MODES`,
  `RENDER_SHADOW_STRENGTHS` (`{ off: 0, soft: 0.6, strong: 1 }`) and
  `RENDER_SHADOW_RADIUS` (2). Validation reports `light.shadows` for wrong types
  or values and drops only that field (`invalid_render` / `malformed_render`);
  resolution/merge behave like the other light fields. `light.shadows` is
  style-dependent through `RENDER_STYLE_DEFAULTS`; it is `"off"` for Soft and
  Toon and `"strong"` for Anime's D300 defaults.

  **Implementation (VRM viewport).** The key `DirectionalLight` gets a
  1024×1024 shadow map (`VRM_SHADOW_MAP_SIZE`) with one fixed filter
  (`PCFShadowMap` plus `shadow.radius = RENDER_SHADOW_RADIUS = 2`; three r188
  removed `PCFSoftShadowMap`, which warns and falls back to PCF anyway) and
  strength through `shadow.intensity = RENDER_SHADOW_STRENGTHS[mode]`.
  `shadow.bias = VRM_SHADOW_BIAS = -0.0005` and
  `shadow.normalBias = VRM_SHADOW_NORMAL_BIAS = 0.02` were tuned on the
  candidate's face with no acne. The orthographic shadow camera is fitted to
  the attached root's bounds by the exported pure helper
  `fitDirectionalShadowCamera(lightPosition, bounds)` (also exported:
  `DirectionalShadowCameraFit`, `VRM_SHADOW_MAP_SIZE`, `VRM_SHADOW_BIAS`,
  `VRM_SHADOW_NORMAL_BIAS`): it keeps the light aimed at the origin, measures
  the box half-diagonal plus its centre's offset from the light axis, sets the
  ortho square radius to `(half + offset) × 1.05` (min 0.25) and near/far to the
  light-to-box distance ± half-diagonal ± 0.5, and updates the projection; with
  no usable bounds it falls back to ±1.5 / near 0.1 / far 10. It refits when
  the properties change or a root attaches, so the frustum follows the light
  height/direction and the model bounds. `light.castShadow` and the renderer's
  `shadowMap.enabled` are true only while the mode is not `"off"` (the mode
  stays configured with intensity 0 when off), so the default costs no shadow
  pass.

  **Casters and receivers.** Every surface mesh is flagged
  `receiveShadow = true` and `castShadow = (kind !== "eyes")` in every style:
  hair, body, face and garments cast; body, garments and face receive; eyes
  (eye whites, lashes, brows, eyelines, nose line) never cast but still sit in
  the receiving body. The original flags are restored on clear/dispose.
  Outlines neither cast nor receive (`castShadow = false`,
  `receiveShadow = false`): the stage's Toon outline already sets them, and the
  Anime native MToon outline — previously a second material in the mesh's
  material array, which would have drawn front-face depth in the shadow pass —
  is now split onto a child overlay mesh built by the exported
  `createHullMesh` helper (shared geometry, skeleton, bind matrix and morph
  targets, `userData.__vrmOutline = true`). The child is removed and its
  material disposed on clear; Toon still owns its own outline instead of the
  file's. three-vrm 3.7.0's `MToonMaterial` fragment shader consumes the same
  three shadow chunks and honours `mesh.receiveShadow`
  (`#include <lights_fragment_begin>` / `getShadow`), verified by the mesh
  flags tests and the proof render; no material-level shadow flag is needed.

  **Alpha cut-outs.** Hair cards and other alpha-cut-out meshes keep `map` and
  `alphaTest` on both the Toon-built `MToonMaterial` and the Anime cloned
  material. three r188's shadow map (`WebGLShadowMap.getDepthMaterial`) already
  clones the depth material with `material.map` and `material.alphaTest` (and
  `alphaMap`) when present, so the depth pass cuts the hair cards out; no
  custom `customDepthMaterial` is installed. A test covers map + alphaTest
  preservation and casting on both styles.

  **Anime shading fix found while adding shadows.** In 0.9.0
  `patchAnimeMToon`'s direct density mix endpoints were swapped
  (`mix(shade, diffuse, density)`), which made direct shading always lit at
  density 1 and hid cast shadows. The mix is now
  `mix( mix( material.diffuseColor, material.shadeColor, uShadingDensity ), material.diffuseColor, shading )`,
  restoring the authored direct toon shade at density 1 and letting the shadow
  map darken direct light; the density-0 lit endpoint and the ambient route are
  unchanged. This changes Anime's direct shading from the 0.9.0 preview to the
  intended authored shade (no field/API change).

  **Proof (2026-12-28).** New scratch page
  `avatar-assets/.current_work/render-20261228/cast-shadows.html` and capture
  script `capture-cast-shadows.mjs` (existing tuning sheets untouched) load the
  candidate body and garments through the built VRM adapter and render 12 cells
  for the Anime style — face and upper-body views, key light height 40 and 60,
  `light.shadows` off / soft / strong — composed with the game card at the left
  into `avatar-assets/.current_work/render-20261228/anime-tune/cast-shadows.png`
  (2894×1372). Inspected at full resolution with 4× difference images: no face
  acne or detached shadows; soft shadows fall under the bangs, chin/neck,
  collar and along the body, the earring is shadowed by hair, and the earring's
  changing brightness is shadowing (not an outline artifact).

  **Cost (rough, software renderer).** The proof page counts WebGL draw calls
  and triangles by wrapping `drawArrays`/`drawElements` and benchmarks
  `adapter.update + gl.finish` over 20 runs in headless Edge with SwiftShader
  at light height 40. Turning shadows on adds one shadow pass: +33 draw calls
  and roughly +70k–83k triangles per frame. Face view: 60 calls / 123,690 tris
  (off) → 93 / 194,348 (soft or strong), average 5.5 ms → ~5.4 ms. Body view:
  68 / 136,620 → 101 / 207,278, average 5.48 ms → 6.24 ms (soft) / 6.33 ms
  (strong). Upper body: 64 / 129,796 → 97 / 200,454, average 3.17 ms → 5.33 ms
  / 5.76 ms. Software timings are short and noisy; expect a much smaller GPU
  cost on device, which was not measured.

  **Measured shadow looks (D297 step 2).** The 0.9.0 by-eye `toony`/`shift`
  table is replaced by values measured from the game's 256-pixel half-Lambert
  ramps (`u = dot × 0.5 + 0.5`: 0 is the shade end, 1 the lit end). Each look
  is a smoothstep edge over a span around its 50 % boundary; a smoothstep's
  10-90 % width is 0.61 of its span, so `span = clamp(measuredWidth / 0.61,
  0.01, 1)`. `RENDER_SHADOW_TYPES` now has ten values (the seven built-in
  looks and the three variants of one shadow ramp: the same boundary in the
  middle with a short, a medium and a long soft edge), and
  `RenderShadowTypeRule` carries `boundary`, `width`, `span` and optional
  `noShadow` / `reachScale`:

  | `shading.type` | Boundary (50 %) | Measured 10-90 % width | Span | Look |
  | --- | ---: | ---: | ---: | --- |
  | `perfectSmooth` | 0.505 | 0.625 | 1.000 | gentle S over the whole axis (clamped at 1) |
  | `deepSharp` | 0.500 | 0.004 | 0.010 | hard step (clamped at 0.01) |
  | `deepSmooth` | 0.380 | 0.534 | 0.875 | smooth S, boundary early (shadow persists past 0.5) |
  | `boundary` | 0.500 | 0.012* | 0.020* | *approximation: the game's ramp has a mid plateau and a black line inside it; one edge cannot draw both, so this keeps the 15-2 crisp band at 0.5 with the material reach halved (`reachScale` 0.5) |
  | `slightSmooth` | 0.253 | 0.264 | 0.433 | smooth, early boundary |
  | `slightSharp` | 0.210 | 0.020 | 0.033 | near-step, early boundary |
  | `none` | 0.500 | 0 | 0.010 | lit only (`noShadow`, density forced to 0) |
  | `deepSmooth1` | 0.500 | 0.104 | 0.170 | the short soft edge of the same ramp (straight; smoothstep of this width is our match) |
  | `deepSmooth2` | 0.501 | 0.170 | 0.279 | the medium soft edge of the same ramp (smooth S) |
  | `deepSmooth3` | 0.502 | 0.432 | 0.708 | the long soft edge of the same ramp, the owner's favourite: broad sigmoid over nearly the whole axis, steeper in the middle with long tails; a smoothstep of the same width is our match |

  In Anime the cloned material's shader replaces MToon's `linearstep` in
  `getShading` with `smoothstep(uShadowBoundary - 0.5 * uShadowSpan,
  uShadowBoundary + 0.5 * uShadowSpan, shading * 0.5 + 0.5)` on the cloned
  material only; `uShadowBoundary` is the rule's `boundary` and `uShadowSpan`
  its `span` (the uniforms are added to the clone, the loaded material is
  untouched). The type sets the boundary and softness for every material.
  The material's authored `shadingShiftFactor` and `shading.reach` still shift
  its boundary as the game does: `shadingShiftFactor = authoredShift × reach ×
  (reachScale ?? 1)`, and MToon's half-Lambert `u` converts that shift to
  `boundary - shadingShift / 2`. `boundary` keeps its 0.5 approximation and
  halves the shift; `none` forces density 0. Validation accepts all ten values
  (and drops unknown ones as before). No game ramp texture is shipped — only
  these measured numbers.

  **Step 2 proof (2026-12-28).** New scratch page
  `avatar-assets/.current_work/render-20261228/anime-round2-proof.html` and
  script `capture-anime-round2.mjs` (existing tuning sheets untouched):
  `anime-tune/shadow-types-measured.png` (3464×1144) shows the face and upper
  body in all ten types with `light.shadows` off, labels carrying boundary,
  width and span, and the game card at the left; `anime-tune/anime-shadow-524.png`
  (1100×963) shows the face close up in `deepSmooth3` beside today's default
  Anime look (both cast shadows off, height 40). Inspected: the measured edges
  render cleanly with no face acne or detached shadows.

  **Proposals (D297 step 3; the owner picked B — D300).** `anime-tune/proposals.png`
  (1884×1412; script and page above) shows the game card, today's Anime
  defaults and three proposals, face close up and upper body, with a caption
  each: **A** — `outline.width` 0.2 (40 % of 0.5, about 0.8 mm) and
  `tone.mode` `"neutral"`; render confirms finer lines closer to the game's
  card and a cooler neutral cast, at no extra draw calls or pass. **B** — A
  plus `light.shadows` `"strong"` (chosen over `"soft"` after comparing both;
  the stronger cast shadow reads closer to the game's under-bang and chin
  shadows) and `shading.type` `"deepSmooth3"`. Fresh 15-run SwiftShader
  benchmarks: A face 60 calls / 123,690 triangles, 4.01 ms; upper body 64 /
  129,796, 4.13 ms; body 68 / 136,620, 3.53 ms. B adds the shadow pass (+33
  draw calls, +70,658 triangles on every view): face 93 calls / 194,348,
  4.32 ms; upper 97 / 200,454, 4.59 ms; body 101 / 207,278, 4.77 ms. **C** — B
  with `light.height` 60; same pass and cost as B (face 93 / 194,348, 4.06 ms;
  upper 97 / 200,454, 4.38 ms); on these views the higher light changes the
  shading only subtly. All timings are noisy software (SwiftShader) numbers and
  no device GPU cost was measured. The owner picked B (D300); it is now
  Anime's built-in default below.

  **Default values per style (D294, D300).** The exact resolved objects from
  `resolveRenderSettings({ style })`, compared whole by a table test:

  | Field | Soft (`pbr`) | Toon | Anime (D300: proposal B) |
  | --- | --- | --- | --- |
  | `outline.width` | `0` | `0.25` | **`0.2`** |
  | `outline.color` | `"#1f1a2e"` | `"#1f1a2e"` | `"#1f1a2e"` |
  | `outline.density` | `1` | `1` | `1` |
  | `outline.colorMode` | `"model"` | `"model"` | `"model"` |
  | `shading.softness` | `0.3` | `0` | `0.3` |
  | `shading.depth` | `0.5` | `0.5` | `0.5` |
  | `shading.tint` | `"#c08a9a"` | `"#c08a9a"` | `"#c08a9a"` |
  | `shading.rim` | `0.3` | `0.3` | `0.3` |
  | `shading.type` | `"perfectSmooth"` | `"perfectSmooth"` | **`"deepSmooth3"`** |
  | `shading.density` | `1` | `1` | `1` |
  | `shading.reach` | `1` | `1` | `1` |
  | `shading.colorOverride` | `null` | `null` | `null` |
  | `light.direction` | `"frontRight"` | `"left"` | `"frontRight"` |
  | `light.height` | `40` | `40` | `40` (built-in; no override) |
  | `light.color` | `"#ffffff"` | `"#ffffff"` | `"#ffffff"` |
  | `light.strength` | `1` | `1` | `1` |
  | `light.ambient` | `1` | `1` | `1` |
  | `light.shadows` | `"off"` | `"off"` | **`"strong"`** |
  | `tone.exposure` | `1` | `1` | `1` |
  | `tone.mode` | `"none"` | `"none"` | **`"neutral"`** |

  Anime's D300 defaults are proposal B: `outline.width` 0.2, `tone.mode`
  `"neutral"`, `light.shadows` `"strong"` and `shading.type` `"deepSmooth3"`;
  `light.height` stays at the built-in 40 and everything else stays as it was
  for Anime. Soft and Toon are unchanged (Soft still resolves to the exact old
  look, `DEFAULT_RENDER_SETTINGS`). `outline.width` 0.5 remains the scaling
  reference that preserves the model's authored outline width; 0.2 scales it
  to 40 %. The user can change every one of these fields in the app's sheet;
  those choices override the built-ins per field. The shadow pass that Anime's
  default turns on costs one extra pass of the avatar, about 33 draw calls
  (and about 70,658 triangles) more per frame — see the measured frame times
  above. Proof: `anime-tune/default-after-pick.png` renders Anime with no
  overrides and beside the same views with B's values written out by hand.

  **Verification.** `npm.cmd run typecheck` clean; `npm.cmd test -- --run`
  **741 tests in 44 files passing** (740 baseline + the D300 full defaults table
  test across `render.test.ts`, plus updates in `anime.test.ts` for Anime's new
  default shadow type and outline width; the suite also covers validation/
  merge/authored, shadow strengths and radius, shadow-map enable/disable, PCF
  type, bias/normalBias, intensity, fitted camera and refit on light height
  change, fit helper math, mesh cast/receive flags and restore, Anime outline
  child split, map/alphaTest preservation, corrected Anime density mix, the
  ten measured shadow types with boundary/width/span clamping, and
  boundary/softness per material with reach shifting each material's
  boundary); `npm.cmd run build` clean; package/package-lock at 0.10.0; all
  work uncommitted.
- **0.9.0** — The Anime style and the shadow/outline controls (phase 15-2):
  `RenderSettings` gains the following fields; every field remains optional and
  an absent field keeps its default:

  | Field | Type and range | Default |
  | --- | --- | --- |
  | `style` | `"pbr"` \| `"toon"` \| `"anime"` | `"pbr"` |
  | `shading.type` | `"perfectSmooth"` \| `"deepSharp"` \| `"deepSmooth"` \| `"boundary"` \| `"slightSmooth"` \| `"slightSharp"` \| `"none"` | `"perfectSmooth"` |
  | `shading.density` | number, 0..1 (1 full shaded texture, 0 no shadow) | `1` |
  | `shading.reach` | number, 0..2 (multiplier on the model's own shadow reach) | `1` |
  | `shading.colorOverride` | absent, or `#rrggbb` (replaces the shadow colour) | absent |
  | `outline.density` | number, 0..1 (outline opacity) | `1` |
  | `outline.colorMode` | `"model"` (file's line colour; for Toon derived from the part colour) or `"fixed"` (`outline.color`) | `"model"` |
  | `light.height` | number, 5..85 (key light elevation in degrees above the horizon) | style built-in: `40` for Soft, Toon and Anime |

  The core exports `RenderShadowType`, `RenderOutlineColorMode`,
  `RENDER_SHADOW_TYPES`, `RENDER_OUTLINE_COLOR_MODES`,
  `RENDER_SHADOW_TYPE_RULES` and the existing validator/resolver/merge/authored
  helpers now cover the new fields (invalid new fields are dropped with the
  same `invalid_render` / `malformed_render` path warnings; `shading.colorOverride`
  is absent or lowercase `#rrggbb`). `RENDER_OUTLINE_WIDTH_DEFAULTS` is
  `{ pbr: 0, toon: 0.25, anime: 0.5 }`; `DEFAULT_RENDER_SETTINGS` keeps the
  Soft look and resolves the new defaults (the resolved
  `shading.colorOverride` is `null` when absent).

  **Style-dependent defaults (D294, follow-up 2026-12-28):** when the style is
  `toon` and the host sets nothing, the built-in values are `outline.width`
  0.25, `shading.softness` 0, `shading.depth` 0.5, `shading.tint` `#c08a9a`,
  `light.direction` `"left"`, `light.color` `#ffffff` and `light.strength` 1
  (with `light.ambient` 1). Soft without settings is still exactly the 0.8.0
  look (`light.direction` `"frontRight"` and every other default unchanged);
  Anime keeps its own defaults (`outline.width` 0.5, `shading.softness` 0.3,
  `light.direction` `"frontRight"`; the model's file carries its material
  values). The core exports `RENDER_STYLE_DEFAULTS` with the style-dependent
  entries; `RENDER_DEFAULTS` and `DEFAULT_RENDER_SETTINGS` remain the Soft
  (0.8.0) baseline. A test resolves `{ style: "toon" }` to the table above and
  proves Soft without settings still equals the old scene.

  **Light elevation (`light.height`, D297 follow-up 2026-12-28):** the key
  light's elevation above the horizon is an optional number from 5 to 85
  degrees; absent it uses the style's built-in value, which stays 40 for Soft
  and Toon (and today's Anime default is also 40). Validation reports
  `light.height` for wrong types/NaN/out-of-range values and drops only that
  field, like the other light fields. `lightDirectionPosition(direction,
  heightDegrees = 40)` keeps `frontRight` at exactly `(1, 2, 2)` at 40 degrees
  so Soft and Toon do not change, and otherwise places the key on the radius-3
  hemisphere at the chosen elevation (the Toon fill uses the same elevation on
  the opposite azimuth). `RENDER_STYLE_DEFAULTS` carries the built-in
  `light.height` (40 for all three styles today).

  **Face / Body view (D295, follow-up 2026-12-28):** the VRM adapter now
  answers the core's view selection through `setView`. `view: "face"` frames
  the head and shoulders: the head occupies about 60 % of the view height,
  centred horizontally with its centre at 40 % from the top (upper part), and
  shoulders are visible below. The framing reads the model's `Box3` bounds as
  Body does and uses the loaded VRM humanoid head bone when present (head
  height = clamp((top - headY) * 1.15, 0.12H..0.22H), head centre 0.35 of the
  head height above the bone); without a head bone it assumes the head is the
  top 15 % of the model. `"body"`, `""` and `null` restore the whole-model
  framing with 10 % margins above and below. Any other named view declared by
  the manifest frames from its normalised `center`/`scale` geometry (clamped
  to the core limits); an unknown name or malformed geometry changes nothing
  and warns once. The view applies while the avatar is on screen without a
  remount and is kept across garment switches and stance changes. The head
  bone is passed to the viewport on each draw (`VrmViewport.render(root, dt,
  headBone?)`). Hosts send `view_change` with `{ view: "face" }` or
  `{ view: "body" }` (or clear with `{ view: null }`); the default core names
  are `body` and `face` plus any `views` names in the manifest.

  **Anime** draws the model's own `MToonMaterial`s as the file carries them
  (lit/shade textures, per-material shift/toony/rim/outline; the loaded
  materials are cloned, never mutated). A model that carries no toon material
  falls back to Toon and warns once per model through the adapter warning sink
  (`VrmViewport.onWarning` forwards it to the adapter's log/diagnostics). Soft
  on a file whose materials load as `MToonMaterial` (`VRMC_materials_mtoon`)
  builds a `MeshStandardMaterial` from the glTF core properties (colour, maps,
  normal map, emissive, alpha/side/depth), so the Soft look remains the PBR
  look as in 0.8.0; standard glTF materials stay untouched. Eyes (eyelines,
  eye whites, iris, brows, nose line) are always lit with no outline and no
  rim in Toon and Anime; the face has no outline. Without `render` the
  Soft defaults remain the 0.8.0 look (tested).

  The seven shadow types map onto MToon's `shadingToonyFactor` (edge softness,
  lower is smoother) and a multiplier on the model's authored
  `shadingShiftFactor` (shadow reach; higher is a deeper/wider band):

  | `shading.type` | `toony` | `shiftScale` | Look |
  | --- | --- | --- | --- |
  | `perfectSmooth` | 0.5 | 1 | smooth edge, neutral band (default) |
  | `deepSharp` | 0.95 | 1.2 | sharp edge, deeper/wider band |
  | `deepSmooth` | 0.5 | 1.2 | smooth edge, deeper/wider band |
  | `boundary` | 0.985 | 0.5 | crisp, thin boundary band |
  | `slightSmooth` | 0.5 | 0.8 | smooth edge, lighter band |
  | `slightSharp` | 0.95 | 0.8 | sharp edge, lighter band |
  | `none` | 0 | 0 | no shadow |

  In Anime the effective shift is `authoredShift * shading.reach *
  shiftScale`, `toony` comes from the table, `shading.density` blends the
  direct/ambient shade toward the lit material through an injected MToon
  uniform (`uShadingDensity`; 1 = authored shade, 0 = exactly lit, applied to
  direct diffuse and the ambient route so shadow density is visible under the
  stage's ambient light), `shading.colorOverride` replaces the material's
  `shadeColorFactor`, and `shading.rim` multiplies the file's authored
  `parametricRimColorFactor` (0 = off, 1 = full authored rim). Toon keeps its
  0.7.0 `softness`/`depth`/`tint`/`rim` controls; `shading.colorOverride`
  overrides `shading.tint` there and the type/density/reach fields are
  Anime's. `outline.density` sets outline opacity; `outline.colorMode`
  `"model"` keeps the file's native MToon `outlineColorFactor` in Anime and
  derives a dark outline from the part colour in Toon, while `"fixed"` sets
  `outline.color`. In Anime the native MToon outline material generated by
  three-vrm is cloned and controlled: `outline.width` 0 hides outlines, 0.5
  (default) preserves the authored width, other values scale it around 0.5;
  `outline.density` scales its opacity; eyes and the face disable the outline.
  No stage inverted hull is added on top of native MToon outlines.

  **Garment GLBs (settled with 15-1):** three-vrm 3.7.0's MToon loader is
  independent of `VRMC_vrm` and applies `VRMC_materials_mtoon` to a plain
  garment GLB when `VRMLoaderPlugin` is registered on the loader (yielding a
  `MToonMaterial`, still with no `gltf.userData.vrm`). The stage's
  `loadVrmModel` now registers `VRMLoaderPlugin` for `.glb` as well as `.vrm`,
  so garment GLBs can carry standard `VRMC_materials_mtoon` and need no
  `extras` conversion. The hand-made unit test builds such a GLB in memory and
  verifies both the no-plugin (`MeshStandardMaterial`) and plugin
  (`MToonMaterial`) cases.

  **Lash handling:** 15-0's check (recorded 2026-12-28) found the sharded
  upper lashes are an export fault: `cf_m_eyeline_00_up` and
  `cf_m_eyeline_kage` share duplicate coincident faces on the same vertices and
  the VRM export splits the faces between the two primitives; the stage draws
  the delivered triangles faithfully and no blend/depth/order/offset change
  restores faces absent from the primitive. 15-2 needs no stage change for this
  fault (15-1 fixes the export); the existing transparency/depth fields of the
  file's materials are preserved by all styles.

  **Proof (hand-made model, 2026-12-28):** the scratch page
  `avatar-assets/.current_work/render-20261228/anime-hand-model.html` and
  its 23 captures `anime-hand-*.png` (Soft, Toon, Anime default, all
  seven shadow types, density 0/0.5, reach 0/2, rim 0/1, colour override,
  outline model/fixed, density 0/0.5, width 0.2/0.9/0, and off) were rendered
  with headless Edge; the default Anime look, the densities and the native
  outline controls were inspected. The 15-1 candidate proof is pending the
  candidate files (not present at completion); the ready scratch page
  `anime-proof.html` and `capture-anime.mjs` sit beside the hand page
  under `render-20261228/`. **Follow-up proof (2026-12-28, D294/D295):**
  `anime-followup-proof.html` and `capture-anime-followup.mjs` (same folder)
  rendered the then-available candidate body and six garments with headless
  Edge: `anime-followup-soft-body.png`, `anime-followup-toon-body.png`,
  `anime-followup-soft-face.png`, `anime-followup-toon-face.png`, plus the
  side-by-side sheets `anime-followup-soft-vs-toon.png` and
  `anime-followup-body-vs-face.png`. The Toon pictures resolved through
  `{ style: "toon" }` alone (width 0.25, softness 0, left light) and visibly
  sit beside the unchanged Soft look; the Face picture shows the head and
  shoulders with the head ~60 % of the view in the upper part. See
  `avatar-feature` plan 15-2.
- **0.8.0** — Texture quality, the memory budget and the notice (phase 14-5):
  `document.textureQuality` is optional and defaults to `"auto"`; the named
  levels cap a texture's longest edge at `high` 2048, `medium` 1024 and `low`
  512 pixels (aspect ratio preserved; a texture already under the cap is left
  alone), and an unknown value falls back to `"auto"` with a warning.
  `document.textureBudgetBytes` optionally replaces the device budget (meant
  for checks and the emulator; an invalid value warns and falls back). The
  renderer-free core `src/texture.ts` exports the quality/cap constants, the
  texture size metadata read from `.vrm`/`.glb` headers before decode (PNG
  IHDR, JPEG SOF, WebP, GIF; one entry per referenced texture), the estimate
  `width × height × 4` bytes plus a third for mips, rounded up per texture,
  the budget formula **128 MiB per GiB of `navigator.deviceMemory`, clamped
  256..768 MiB, or 384 MiB when the device does not report memory**, and
  `auto` picks one level for the whole model (body plus every on/off garment):
  the highest of high/medium/low whose capped estimate fits the budget (if
  none fits, `low`, leaving the shortage path to the 256 px floor). On the
  clothes-form VRM (41 textures; original estimate 739,945,158 bytes, two
  4096² and 23 2048²) the estimates are high 2048 = 605,727,430 bytes, medium
  1024 = 186,297,030 bytes and low 512 = 56,273,606 bytes, so 2 GiB and 4 GiB
  pick medium while 8 GiB picks high. The real decode hook is a
  `GLTFLoader.register` plugin (`AVATAR_STAGE_TEXTURE_CAP`,
  `createTextureCapPlugin`) whose `loadTexture(index)` runs before
  `GLTFLoader`'s built-in texture loader in three 0.188: an oversized texture
  is decoded straight to the capped dimensions with `createImageBitmap` resize
  options, so the full-size bitmap is never created, while a texture under the
  cap is delegated unchanged. The default VRM loader pre-scans the model bytes
  once (the adapter fetches each body/garment file once and passes the buffer
  to `parseAsync`), registers the plugin with the chosen cap, and collects the
  decoded texture sizes; custom loaders can supply `inspectModel`. The scratch
  proof under `avatar-assets/.current_work/render-20261228/` logged every
  texture name and size on the clothes-form VRM at high/medium/low: 41
  textures each, largest 2048/1024/512, all within cap; `shrunk` counts were
  2/25/31 (the 6 textures at 1024² are under the medium cap, not shrunk).
  When anything was shrunk, the stage emits the host event `texture_quality`
  through `CreateStageOptions.onEvent` (and `VrmAdapterOptions.onEvent`):
  `{ type: "texture_quality", payload: { quality, cap, shrunk,
  estimated_bytes, reason } }`, where `quality` echoes the requested value
  (`auto` stays `auto`), `cap` is the actual pixel cap, `estimated_bytes` is
  the capped estimate and `reason` is `"level"`, `"auto"` or `"shortage"`.
  A load-time or runtime graphics shortage (lost WebGL context or
  out-of-memory error, classified by `isGraphicsMemoryError`) steps down one
  level (2048→1024→512→256), disposes and reloads with a new notice carrying
  `reason: "shortage"`; at the 256 px floor it stops, leaves status `failed`,
  and reports `VrmAdapterError` code `texture_memory_exhausted` through
  `onError` (and rejects the load when the shortage happened during load;
  `StageErrorCode` gains the same code). `VrmViewport` gains the optional
  `onGraphicsMemoryError(handler)` seam; the default viewport listens for
  `webglcontextlost`, checks context loss/`OUT_OF_MEMORY`, and forwards the
  shortage. **The shortage path is proven with fakes only** — a fake context
  loss and a fake out-of-memory error in the adapter tests — not by inducing a
  real GPU failure. VRM diagnostics gain `textureQuality`; the core bundle
  still has no `three` reference. No emulator and no Docker were used.
- **0.7.0** — Host-controlled render settings, Toon shading, outline and the
  light rig (phase 14-1): the core exports the `RenderSettings` types,
  `validateRenderSettings`, `resolveRenderSettings`, `mergeRender(base,
  overrides)` (deep merge, overrides win, inputs untouched), `authoredRender(document)`
  (form B `body.manifest.render`, form R/S `look.manifest.render`; ignores
  `document.render`), `DEFAULT_RENDER_SETTINGS` / `RENDER_DEFAULTS` /
  `RENDER_OUTLINE_WIDTH_DEFAULTS` and the light-direction helpers; every field
  is optional, `render` absent / `{}` / `null` means the built-in defaults
  (`style: "pbr"`, `outline: { width: 0, color: "#1f1a2e" }`, `shading:
  { softness: 0.3, depth: 0.5, tint: "#c08a9a", rim: 0.3 }`, `light:
  { direction: "frontRight", color: "#ffffff", strength: 1, ambient: 1 }`,
  `tone: { exposure: 1, mode: "none" }`; Toon defaults outline width 0.5),
  ranges are `outline.width`/`shading.softness`/`shading.depth`/`shading.rim`
  0..1, `light.strength`/`light.ambient` 0..2 and `tone.exposure` 0.5..2,
  `style` is `pbr|toon`, `light.direction` is
  `left|frontLeft|front|frontRight|right`, `tone.mode` is `none|neutral|agx|aces`;
  unknown keys are ignored and a field of the wrong type or out of range is
  dropped with an `invalid_render` warning while the rest applies. New host
  action `setRender` (`{ type: "setRender", payload: { render } }`,
  `Stage.setRender({ render })`, `SetRenderPayload` / `SetRenderEvent` /
  `parseSetRenderPayload`, on the `appearance` bridge channel; malformed payload
  → `unhandled_event`), optional `StageAdapter.setRender` applied live by the
  VRM adapter without a remount (`latest wins`; `null` restores Soft). The VRM
  manifest parser reads `manifest.render` (invalid fields → `malformed_render`
  warnings) and `VrmAdapter` reads `document.render` at mount (diagnostics
  gain `render`). The default VRM viewport reads no render as exactly the 0.6.0
  scene (`AmbientLight(0xffffff, 1.6)` and `DirectionalLight(0xffffff, 1.4)` at
  `(1, 2, 2)`, loaded materials untouched, no outline, no tone mapping);
  `light` drives a key at the five directions (radius 3, 40° elevation,
  `frontRight` exactly `(1,2,2)`), key intensity `strength × 1.4`, ambient
  `ambient × 1.6`, a Toon-only opposite fill at 20 % of the key; `tone` maps to
  renderer `toneMapping`/`toneMappingExposure`. Toon converts every loaded
  material (garments included) to `@pixiv/three-vrm`'s `MToonMaterial` in
  `adapters/vrm/render.ts` (colour map, normal map, transparency, side and
  opacity preserved; ambient routed through the shade colour so `depth`/`tint`
  shape the shadow; the original material stays on the mesh so Soft restores it
  exactly). Material kinds come from the Draconia material/node names
  (`face`, `skin`, `hair`, `eyes`, `cloth`, `other`); eyes/brows/lashes have no
  outline and a lighter shadow, and the Anime face mesh is excluded from the
  inverted-hull outline because its geometry produced artifacts around the
  mouth/eyes. The outline (`adapters/vrm/outline.ts`) is a back-face inverted
  hull on opaque meshes with constant canvas-pixel width (`outline.width × 5`
  px, so 0.5 = 2.5 px; `0` draws nothing), colour `outline.color`, skinning and
  morph influences shared with the source mesh, and a small depth bias so
  layered cloth silhouettes do not bleed through. Rive and sheet adapters ignore
  `render` and answer `setRender` without error. Core `dist/index.*` stays
  renderer-free (no `three` import).
- **0.6.0** — One blink scheduler for Rive and VRM (phase 13-2): `BlinkScheduler`
  (`src/blink.ts`, exported with its constants `BLINK_CLOSE_MS` 80,
  `BLINK_HOLD_MS` 70, `BLINK_OPEN_MS` 170, `BLINK_DURATION_MS` 320,
  `BLINK_FIRST_MIN_MS` 1500 / `BLINK_FIRST_MAX_MS` 4000,
  `BLINK_INTERVAL_MIN_MS` 2500 / `BLINK_INTERVAL_MAX_MS` 6000,
  `BLINK_DOUBLE_PROBABILITY` 0.12, `BLINK_DOUBLE_GAP_MIN_MS` 280 /
  `BLINK_DOUBLE_GAP_MAX_MS` 420) schedules the first blink 1.5–4 s after start,
  then 2.5–6 s intervals with a 0.12 chance of a double blink 280–420 ms after
  the first; `update(dtMs, {paused?, hidden?})` returns `{weight, trigger,
  triggerAt}`, advances nothing and fires nothing while disabled, paused or
  hidden, and the random source is injectable (`options.random`, default
  `Math.random`); `setEnabled`, `isEnabled`, `getTimeMs`, `getWeight`. The VRM
  motion rig uses the scheduler for its blink weight (`motion.random` injects
  the random source; the old 70/40/110 ms curve and 2–6 s timer are gone) and
  `VrmMotionRig.setBlinkEnabled`; the Rive adapter fires the manifest
  `triggers.blink` input (or a trigger input literally named `blink` when
  undeclared) once per scheduler blink, read via `RiveManifest.blinkTrigger`,
  and ignores a rig without that trigger; `blinkRandom` injects its random
  source; both adapters check a hidden document. New host action `setBlink`
  (`{type: "setBlink", payload: {enabled: boolean}}`, `Stage.setBlink({enabled})`,
  `SetBlinkPayload` / `SetBlinkEvent` / `parseSetBlinkPayload`, on the
  `appearance` bridge channel), validated by the reducer (malformed →
  `unhandled_event`) and dispatched by the stage tick to the mounted adapter's
  optional `StageAdapter.setBlink` without a remount; disabled stops the
  scheduler at once and leaves expression, visemes, stance and idle untouched.
- **0.5.0** — Garment switches without a remount (AvatarBundle phase 8-2): the
  appearance document now carries `garments_off` (the resolved garment looks
  that are off, in outfit order; `parseAppearanceDocument` reads it and the VRM
  form B parser returns it as `garmentsOff` with the document's `appearanceId`).
  In form B the VRM adapter loads and attaches every garment of the outfit at
  mount — the `garments` visible, the `garments_off` hidden — so a switch never
  reloads the body; `applyGarmentHides` recomputes hidden nodes from the on
  garments' `hides` alone and hides every off garment's own meshes
  (`setGarmentVisible`), while off garments stay attached and skinned. New host
  action `setGarments`: event `{ type: "setGarments", payload: { appearance_id,
  garments: string[], garments_off: string[] } }` (`Stage.setGarments(action)`,
  `SetGarmentsPayload` / `SetGarmentsEvent` / `parseSetGarmentsPayload`, on the
  `appearance` bridge channel) validated by the reducer (malformed →
  `unhandled_event`) and dispatched by the stage tick to the mounted adapter's
  optional `StageAdapter.setGarments(action)` without a remount. Each loaded
  garment becomes visible when its library item id is in `garments` and hidden
  otherwise; unknown ids and an action for another appearance are ignored with
  an adapter warning; forms R and S ignore the action; expression, visemes,
  blink and idle are untouched. Diagnostics gain `garmentsOn` / `garmentsOff`.
- **0.4.0** — VRM motion rig (phase 7-1, first slice): `VrmMotionRig`
  (`adapters/vrm/motion.ts`, exported from the VRM entry) with `VRM_REST_POSE`
  (relaxed standing rest pose on the normalized bones: upper arms ±66° about Z,
  lower arms ±14° about Y, shoulders ±3° about Z, finger proximal bones ±14° and
  intermediate bones ±18° about Z; missing bones skipped) and additive
  deterministic `VRM_IDLE_MOTION` (breathing `upperChest`→`chest`→`spine` ±0.9°
  X @ 0.26 Hz and shoulders ±0.6° Z in phase, hips ±0.7° Z @ 0.07 Hz / ±1.0° Y @
  0.11 Hz, `spine` ∓0.4° Z @ 0.07 Hz, `head` ±1.6° Y @ 0.05 Hz / ±0.9° X @
  0.09 Hz, upper arms ±0.9° Z @ 0.09 Hz and lower arms ±1.0° Y @ 0.13 Hz;
  `motion.idle: false` writes the rest pose only); blink (`setValue('blink', w)`,
  next blink after a random 2–6 s via `options.motion.random`, 70 ms close /
  40 ms hold / 110 ms open, skipped without a `blink` expression); expression
  channel (`setExpression(key, crossfadeMs)`: the manifest `expression_map`
  target when it exists, else the default `VRM_EMOTION_ALIASES` table from the
  engine's core names to the presets (`joy`→`happy`, `sadness`→`sad`,
  `trust`→`relaxed`, `anger`→`angry`, `surprise`→`surprised`, `disgust`→`angry`
  and `fear`→`surprised` as approximations; `anticipation` and `neutral` → no
  preset; an alias resolves only when the model has its target), else the
  plain preset name, one-pole crossfade settling within `crossfadeMs` (`<= 0`
  snaps), `neutral`/unknown keys → all emotion weights 0); viseme channel
  (`setSpeaking(viseme, amplitude)`: manifest `viseme_map` target else
  `toVrm1Preset`, except `sil` with no manifest mapping is silence — every
  viseme weight goes to 0 whatever the amplitude, a manifest `viseme_map`
  entry for `sil` still wins; ~40 ms attack / ~120 ms release via
  `envelopeStep`, `null` closes every viseme); mouth-wins scaling
  `1 - 0.5 × mouthWeight` on the applied emotion weights; `VrmAdapter` creates
  the rig per session fed by the look/body `expression_map`/`viseme_map`
  (dropped when the session is cleared or destroyed; models without a humanoid
  or expression manager are unaffected), `update` writes the pose + expression
  and blink weights then `vrm.update(dt)` (never a viseme preset),
  `setSpeaking` writes only the mouth channel, `transition` sets the expression,
  `update` also reconciles the rig to a non-empty `state.expression.key` that
  differs from the rig's key using the remembered transition budget (the stage's
  `transitionMs` until a `transition()` supplies its own), so a fresh rig after
  `loadAppearance` keeps the state's expression instead of staying neutral,
  `VrmAdapterOptions.motion: { idle?, random? }` and `getDiagnostics().motion:
  { restPose, expression, blink }`; the core stays renderer-free (`dist/index.*`
  has no `three` import).
- **0.3.3** — VRM clearing, framing and cross-variant appearance swaps:
  `defaultVrmViewportFactory`'s `render(null)` detaches the previous root and
  draws the empty scene once the renderer exists (a failed/cleared load never
  leaves a stale frame; lazy creation stays for non-null roots only), and an
  attached root is framed from its bounds (`Box3().setFromObject(root)`: full
  height with a 10 % margin above and below, camera at the box centre's x/y on
  the +Z side at `(height / 2 × 1.1) / tan(fov / 2)`, `lookAt` the centre;
  an empty box keeps the current camera); `stage.loadAppearance` with an input
  whose variant differs from the current adapter (a document's own
  `look.variant`/`body.variant`, or a legacy manifest's `variant`) destroys the
  current adapter, creates the new one through the registry with the same
  create options, loads the input and mounts it on the current mount target
  (`stage.adapter` is `StageAdapter | null`; a failed swap leaves no adapter
  and nothing drawn, `update`/`tick`, `setSpeaking`, `setView`, `destroy` and a
  later `loadAppearance` tolerate the missing adapter).
- **0.3.2** — VRM mounts into a container and never reports ready with nothing
  to draw: `defaultVrmViewportFactory` accepts a container element
  (`ownerDocument.createElement('canvas')` appended to the target, backed at
  `clientWidth`/`clientHeight` × `devicePixelRatio`, removed on `dispose()`; a
  canvas target is used unchanged and left alone on `dispose()`) and follows
  the canvas size between renders (`setSize(width, height, false)` + camera
  aspect/`updateProjectionMatrix`); `VrmAdapter.mount` throws
  `VrmAdapterError("mount_failed")` naming the missing WebGL2 canvas when the
  viewport factory returns `null`.
- **0.3.1** — VRM adapter authenticated bytes fetch: `VrmBytesFetch`
  (`(url: string) => Promise<Response>`, the Rive adapter's `fetchBytes` shape)
  and an optional third parameter on `loadVrmModel(url, format, { fetchBytes })`
  — with `fetchBytes` the default loader fetches the bytes itself, throws
  `VrmRuntimeLoadError` naming the URL and status on a non-ok response, and
  parses the buffer with `loader.parseAsync(buffer, "")` instead of
  `loader.loadAsync(url)`; `VrmAdapterOptions.fetchBytes` passes it to the
  default loader when `loadModel` is not given (no other behaviour change).
- **0.3.0** — appearance-level document and VRM adapter: the appearance document
  type (`AppearanceDocument`, outfit forms R/S/B, `parseAppearanceDocument`,
  `documentForm`/`documentLook`/`documentLookId`, `documentRenderRefusal`); the
  VRM adapter entry point (`@soulbitsai/avatar-stage/adapters/vrm`, registers
  the `vrm` variant; forms R/S load `look`, form S applies
  `outfit_states[state]` and switches state without reloading the model, form B
  loads `body` + `garments` with armature comparison, skinned attach, `hides`
  and `removeGarment`); `createStage` / `stage.loadAppearance` accept either the
  legacy manifest (unchanged) or the appearance document as fetched (adapter
  variant from `look.variant`/`body.variant`, typed refusal before anything is
  mounted, `getMountedLookId` for the re-seed comparison); `APPEARANCE_UPDATE`
  re-seeds from a document's `look.library_item_id`/`body.library_item_id`; the
  form S default state is the `outfit_states` `"default"` key when it exists
  (no `defaultState`/`default_state` lookup and no "first declared state"
  fallback — without it no state is applied and authored node visibility is
  kept); `three` and `@pixiv/three-vrm` as optional peer dependencies.
- **0.2.0** — view contract: manifest `views` grammar (defaults `body`/`face`,
  `anchors` derivation, backwards compatible with manifests without `views`),
  `StageAdapter.setView` + Rive align-frame transform + sheet explicit
  `unsupported`, pure auto-zoom selector (`selectAutoView`), state `view`
  (current/target), `view_change` event, `Stage.setView`/`getViews`,
  `attachViewGestures` (pinch/pan/double-tap, no page scroll, ordered
  `view_change` events), `toWireState().view`, `setViewCurrent()`. Fix:
  `parseKeyList()` treats the JSON literal `null` as "not set" (no more false
  `malformed_stance_keys` warning for the engine's default `stance_keys_json`).
- **0.1.3** — bridge STATE-channel FIFO ordering; default stage clock is
  `Date.now()` (host clock domain).
- **0.1.2** — Rive state-machine inputs through `asBool()`/`asNumber()` and
  triggers through `asTrigger().fire()` on `@rive-app/canvas-advanced@2.54.0`.

## License

Apache-2.0 — see [LICENSE](./LICENSE). That file is the upstream Apache-2.0 text
and does not require a separate `NOTICE`; source files carry no per-file license
header (the repository-level license governs). Do not edit `LICENSE`.
