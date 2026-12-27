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
  expression: { key: string; set: string | null; source: string | null; entityId; messageId };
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
- A future VRM/3D adapter implements the same `setView` (camera/framing) and
  can use the shared `viewFrameForAlign`-style contract.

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
