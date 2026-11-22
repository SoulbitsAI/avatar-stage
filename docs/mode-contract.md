# Mode contract — state model, preferences, lazy lifecycle, capability flags

> **Normative.** Phase 3-1 of the avatar feature plan. Both hosts (desktop
> `soulbits.desktop.ui`, app `soulbits.app.ui`) implement this document; where a
> host lays out pixels, this document stops talking.
>
> Runtime implementation: [`src/modes.ts`](../src/modes.ts) — exported from the
> package root. Shared conformance tables: [`src/testdata.ts`](../src/testdata.ts)
> — exported as `@soulbitsai/avatar-stage/testdata`.
> Related: [`src/stage.ts`](../src/stage.ts) (`createStage`), [`src/adapter.ts`](../src/adapter.ts)
> (`StageAdapter`), snapshot type `AvatarStateSnapshot` in [`src/events.ts`](../src/events.ts).

## 1. The three modes

```ts
type StageMode = "chat-only" | "side-by-side" | "fullscreen";
```

| mode | meaning | stage instance | host layout (host-owned) |
| --- | --- | --- | --- |
| `chat-only` | Zero-rendering baseline. The chat surface only. | **none** | desktop: existing chat canvas; app: existing `ChatDetailScreen` |
| `side-by-side` | Stage and chat coexist. | **one live stage** | desktop: resizable stage panel with full chrome; app: vertical split, stage top ~40% |
| `fullscreen` | Voice-first "call mode". | **one live stage** | desktop: chromeless + optional OS-level fullscreen (hover/edge reveal), transcript drawer; app: full-bleed stage, HUD + mic FAB, transcript bottom sheet, `ScreenHeader` collapsed into the HUD |

`side-by-side` and `fullscreen` are the **stage modes** (`requiresStageInstance()`
in `src/modes.ts`). There is no fourth mode and hosts must not add one.

## 2. Chat-only is a zero-rendering guarantee

`chat-only` is not "the stage is hidden". It is a guarantee about resource
instantiation:

- **No stage instance exists.** No WebView (app), no stage container with a
  renderer (desktop), no `createStage()` call.
- **No WebGL context, WASM module, decoder, or media element is created** for the
  avatar stage — not hidden, not paused, not `display:none`.
- **No frame loop runs** and no bridge channel is open for the avatar.

This applies in **both** of these situations:

1. the entity has **no appearance bindings** (`available_appearances` empty), and
2. the user has **avatars off** (user-level preference), regardless of what the
   entity has.

Hosts should assert it in tests: after switching to `chat-only`, the stage host's
`destroy()` ran, and no stage-owned `<canvas>`/`<video>`/`WebView` remains
mounted.

### Appearance-less entities

An entity with zero appearances stays in `chat-only` permanently (the resolution
cannot return a stage mode — see §4). Instead of a mode switcher it shows a quiet
**+ Add appearance** affordance.

Pinned behaviour of that affordance:

- It **routes to appearance management** (the entity's appearance/library UI). It
  is a plain navigation affordance with no side effects.
- It **never auto-creates, auto-imports, or auto-binds** an appearance, and never
  opens a wizard that binds one implicitly. Nothing is embedded or shipped
  (no bundled default appearance).
- It is **not** a stage placeholder: showing it must not instantiate anything.
- Wording, iconography, placement and styling are host UI details. The behaviour
  above is the contract.

## 3. Preferences

Two preference layers, both **host-owned**:

| preference | scope | storage (host-owned) |
| --- | --- | --- |
| `avatarsOff: boolean` | user-level, global | desktop: settings/local storage; app: AsyncStorage |
| per-entity `StageMode` | one entity | desktop: existing settings/local-storage pattern; app: AsyncStorage |

Type surface in `src/modes.ts`: `AvatarUserPreferences`, `StoredStageModePreference`,
`StageModeInputs`.

**The engine stays out of view-mode state.** The mode is presentation, not data:
it is never sent to the engine, never part of `avatar/state`, never synced. The
snapshot endpoint is read-only input for seeding (§5). Host storage keys are the
host's business; the only requirement is that a stored value survives restarts
and is stored **per entity**.

A stored value is **untrusted input**: an older build, a newer build, or a
hand-edited store may hold anything. Resolution validates it (§4) and never
throws.

## 4. Resolution rules

One pure function, used by both hosts:

```ts
resolveStageMode(inputs: {
  appearanceCount: number;
  avatarsOff: boolean;
  storedPreference?: StageMode | null;
}): StageMode
```

`resolveStageModeDetailed()` returns `{ mode, reason }` with the same answer plus
why it was chosen (`"avatars-off" | "no-appearances" | "stored-preference" |
"never-auto-enter" | "invalid-preference"`) — for telemetry, debugging and
host-side test assertions.

### Precedence (highest first)

1. **`avatarsOff === true` ⇒ `chat-only`.** This wins over everything: a stored
   stage preference, any number of appearances, any context.
2. **`appearanceCount === 0` ⇒ `chat-only`.** A stale stored stage preference
   cannot resurrect a stage for an appearance-less entity.
3. **A valid stored preference is honoured verbatim**, including an explicit
   `storedPreference: "chat-only"` (a real user choice, not "unset").
4. **Nothing stored (or unreadable) ⇒ `chat-only`.** *Never auto-enter.*

Rules 1 and 3 interact deliberately: `avatarsOff` does **not** delete or rewrite
the stored per-entity preference — it overrides its application. Turning avatars
back on restores the user's previous mode.

**Never auto-enter** means: the presence of appearances never puts an entity into
a stage mode. A first visit with three appearances available is `chat-only` until
the user picks a stage mode. There is no "default to side-by-side because it has
an avatar" behaviour anywhere.

`appearanceCount` is normalized: non-finite or `<= 0` counts as `0`; fractions
floor. Unknown `storedPreference` values (`""`, `"FULLSCREEN"`, `"stream"`, …)
resolve to `chat-only` with reason `invalid-preference`.

### The matrix

`appearanceCount` ∈ {0, 1, 3}, `avatarsOff` ∈ {false, true}, stored preference ∈
{unset, chat-only, side-by-side, fullscreen}. This table is executable — it is
`MODE_RESOLUTION_CASES` in `src/testdata.ts`.

| appearances | avatarsOff | stored preference | resolved mode | reason |
| --- | --- | --- | --- | --- |
| 0 | true | unset | `chat-only` | `avatars-off` |
| 0 | true | `chat-only` | `chat-only` | `avatars-off` |
| 0 | true | `side-by-side` | `chat-only` | `avatars-off` |
| 0 | true | `fullscreen` | `chat-only` | `avatars-off` |
| 1 | true | unset | `chat-only` | `avatars-off` |
| 1 | true | `chat-only` | `chat-only` | `avatars-off` |
| 1 | true | `side-by-side` | `chat-only` | `avatars-off` |
| 1 | true | `fullscreen` | `chat-only` | `avatars-off` |
| 3 | true | unset | `chat-only` | `avatars-off` |
| 3 | true | `chat-only` | `chat-only` | `avatars-off` |
| 3 | true | `side-by-side` | `chat-only` | `avatars-off` |
| 3 | true | `fullscreen` | `chat-only` | `avatars-off` |
| 0 | false | unset | `chat-only` | `no-appearances` |
| 0 | false | `chat-only` | `chat-only` | `no-appearances` |
| 0 | false | `side-by-side` | `chat-only` | `no-appearances` |
| 0 | false | `fullscreen` | `chat-only` | `no-appearances` |
| 1 | false | unset | `chat-only` | `never-auto-enter` |
| 1 | false | `chat-only` | `chat-only` | `stored-preference` |
| 1 | false | `side-by-side` | `side-by-side` | `stored-preference` |
| 1 | false | `fullscreen` | `fullscreen` | `stored-preference` |
| 3 | false | unset | `chat-only` | `never-auto-enter` |
| 3 | false | `chat-only` | `chat-only` | `stored-preference` |
| 3 | false | `side-by-side` | `side-by-side` | `stored-preference` |
| 3 | false | `fullscreen` | `fullscreen` | `stored-preference` |

Plus the standalone documented case:

| appearances | avatarsOff | stored preference | resolved mode | reason |
| --- | --- | --- | --- | --- |
| 3 | false | unset | `chat-only` | `never-auto-enter` |

## 5. Transitions and the lazy lifecycle

Any mode may transition to any mode (`any → any`). What changes is the **stage
instance**:

| from | to | stage action |
| --- | --- | --- |
| `chat-only` | `chat-only` | `none` |
| `chat-only` | `side-by-side` | **`create`** |
| `chat-only` | `fullscreen` | **`create`** |
| `side-by-side` | `chat-only` | **`teardown`** |
| `side-by-side` | `side-by-side` | `none` |
| `side-by-side` | `fullscreen` | `none` (layout/chrome only) |
| `fullscreen` | `chat-only` | **`teardown`** |
| `fullscreen` | `side-by-side` | `none` (layout/chrome only) |
| `fullscreen` | `fullscreen` | `none` |

Executable as `STAGE_TRANSITION_CASES`, with `stageTransitionAction(from, to)`
returning `"create" | "teardown" | "none"`.

- **`create`** — instantiate the stage (§5.1), then render.
- **`teardown`** — `handle.destroy()`: adapter teardown, frame loop stopped,
  decoder/media release, GL context dropped. Idempotent.
- **`none`** — the instance survives. A stage-mode change never re-creates or
  re-seeds the stage; it only re-lays-out the host container. Resizing is not a
  remount.

### 5.1 The host seam

```ts
interface StageHost {
  mount(): Promise<StageHandle>;
}

interface StageHandle {
  dispatch(event: StageEvent): void;
  snapshot(): AvatarStageState;
  destroy(): void;
}
```

`StageHandle` is structurally satisfied by the `Stage` returned from
`createStage()` (`src/stage.ts`): `dispatch`, `snapshot`, `destroy` — the only
three calls the shell makes. Hosts may wrap `Stage` to add bridge plumbing, but
must keep these semantics.

`mount()` is the **only** way a stage comes into existence, and it is called only
for stage modes:

| host | mounts on | destroys on |
| --- | --- | --- |
| desktop | entering a stage mode (mode store change) | leaving the stage modes for `chat-only` |
| app (RN) | the stage component's mount effect (conditional render) | component unmount — RN's unmount destroys the WebView |

Desktop's "WebView" collapses to an in-page stage container + stage instance; the
lifecycle is identical (create on entry, destroy on leave, one per host).

### 5.2 Mount = snapshot-replay, not warm state

```
mount()
  ├─ resolve appearance (+ variant) for the entity
  ├─ createStage({ variant, manifest|manifestUrl, canvas, transitionMs })
  ├─ GET /api/avatar/entities/:id/state        → AvatarStateSnapshot
  │     dispatch({ type: "stage/snapshot", payload })       // reduce/seed
  ├─ (optional) EXPRESSION_SET / REST expression-set fallback
  ├─ start()                                    // frames begin
  └─ resolve StageHandle
```

Mandatory properties:

- **Every mount seeds from `GET /api/avatar/entities/:id/state`** and reduces the
  snapshot through the shared reducer before live events. Posture, expression,
  stance and the active appearance all come back from that snapshot.
- **No warm state is assumed.** A new stage instance shares nothing with the one
  it replaces: no in-memory vocabulary, no cached manifest, no decoder left
  running, no retained pose. The snapshot endpoint + the manifest are the whole
  seed.
- **Re-entry is therefore safe.** Enter → leave → re-enter restores the same
  presentation from the snapshot. In particular the sheet adapter's **resident
  manager (§2-3) does not survive a teardown**; a re-created stage re-warms its
  single live decoder and its preloaded entry from the snapshot/manifest alone.
- **Loss of the substrate is the same path.** WebGL context loss or WebView
  process death is recovered by `destroy()` + `mount()` — never by patching a
  half-alive stage.
- Bridge open/close follows the stage instance: no stage modes ⇒ no bridge
  channel for the avatar.
- App-specific hardening (backgrounding, OS freeze rules) is Phase 3-3/9-1 scope;
  the contract-level default is teardown on leaving the stage modes, snapshot-
  restore on return.

## 6. Capability flags (⚑)

Reserved controls are declared **once**, in `CAPABILITY_FLAGS` (`src/modes.ts`).
Hosts do not invent flags locally and do not implement placeholder behaviour:
they map each id onto their own UI kit as a **disabled control with a tooltip**
that states what it will do and where it comes from. A flag never silently
no-ops, and a disabled control never pretends to be interactive.

| id | label | phase origin | shown in | status |
| --- | --- | --- | --- | --- |
| `camera` | Camera | **Phase 10** (perception inputs) | `side-by-side`, `fullscreen` | reserved |
| `realtime-chat-in-fullscreen` | Realtime chat | **later** (unscheduled) | `fullscreen` | reserved |

- `camera` reserves camera streaming into entity perception; the streaming
  implementation, consent UI and envelope are Phase 10 (§8).
- `realtime-chat-in-fullscreen` reserves realtime speech-to-speech chat in call
  mode. Not scheduled by this plan.
- **Not a flag:** the former `stream variant` control left with the soulbits-cloud
  split. It must not appear in the registry, in host UI, or in tests.
- Helpers: `isCapabilityFlag()`, `getCapabilityFlag(id)`,
  `capabilityFlagsForMode(mode)` (chat-only ⇒ none, side-by-side ⇒ `camera`,
  fullscreen ⇒ both). `CAPABILITY_FLAG_SNAPSHOT` in the testdata package pins the
  id/label/phase/mode-placement contract (copy may be re-worded; ids may not).
- Content of the tooltip is host copy, but it must include the availability
  reason (⚑ / "coming in a later update") and the control must be `disabled`, not
  hidden, while its mode is active.

## 7. Mode-switcher dock

A three-state pill (chat-only · side-by-side · fullscreen) with the current mode
selected. **Behaviour is pinned here; visual design, motion, iconography and
placement live with the hosts** (desktop glass pill dock; app bottom-corner compact
variant).

| context | appearances | avatarsOff | visible | enabled |
| --- | --- | --- | --- | --- |
| main chat | ≥1 | false | yes | **yes** |
| main chat | 0 | false | yes | no |
| main chat | any | true | no | no |
| `FloatingChat` (desktop) | any | any | **no** | no |
| chat-only-locked surface | any | any | **no** | no |

- **Enabled only for entities with ≥1 appearance** and avatars on.
- **Disabled (visible) with zero appearances**: the pill advertises the feature
  and pairs with the **+ Add appearance** affordance (§2). Selecting a disabled
  state does nothing.
- **Hidden — not disabled — in `FloatingChat`**, which stays chat-only by default,
  and in any host surface that is chat-only-locked.
- **Hidden under `avatarsOff`**: the pill could not change anything, and a
  permanently disabled pill at the centre of the chat UI is noise. The settings
  toggle is the documented way back.
- The dock's state is always derived from `resolveStageMode()` — it never keeps a
  parallel truth. Selecting a mode writes the per-entity preference (§3) and lets
  the resolution + transition table drive the stage.

Executable as `resolveModeSwitcher()` + `MODE_SWITCHER_CASES`.

## 8. Alternation × modes

`APPEARANCE_UPDATE` (the AI-driven alternation / reveal event, Phase 1-4 payload,
emitted from Phase 8) behaves per mode:

- **Stage modes:** hot-swap the live stage —
  `stage.loadAppearance(manifest)` for the new binding, no mode change, no
  teardown (`reason: "appearance"` transition, crossfade per the host budget).
  A swap to an appearance-less state is impossible: bindings are only ever
  swapped for another binding.
- **`chat-only`:** no stage exists, so nothing is swapped. The **reveal flow of
  Phase 8** applies instead: the accompanying message is shown together with
  preview media carried on the payload — `AppearancePreview.poster_url`
  (dependency-free poster/thumbnail) or `AppearancePreview.generated_image_ref`
  (imagination-module character photo where supported). Short video previews are
  a separate, later dependency decision.
  **Forward reference only:** this document does not implement the reveal flow;
  it pins that chat-only never spins up a stage to show a reveal.

An appearance count dropping to zero (unbind/delete) re-resolves the entity to
`chat-only` and, if it was in a stage mode, follows the `teardown` row of §5.
The stored preference is kept, so re-binding an appearance does not auto-enter a
stage mode.

## 9. Camera streaming is decoupled

Camera streaming is **Phase 10**. The mode layer reserves only the toggle:
`camera` is a disabled ⚑ control in `side-by-side` and `fullscreen` (§6). Modes
do not implement capture, permissions, consent, indicators, presets or frames;
`fullscreen` being voice-first does not imply any camera behaviour.

## 10. Conformance

Because both hosts consume `resolveStageMode`, `stageTransitionAction` and
`resolveModeSwitcher` from this same package, conformance is **structural** —
there is no second implementation to drift. The shared tables make each host's
integration testable anyway:

```ts
// desktop: frontend/src/store/avatarStageStore.test.js
// app:     src/store/avatarStageStore.test.ts
import { resolveStageMode, stageTransitionAction } from "@soulbitsai/avatar-stage";
import {
  CAPABILITY_FLAG_SNAPSHOT,
  MODE_RESOLUTION_CASES,
  MODE_SWITCHER_CASES,
  STAGE_TRANSITION_CASES,
} from "@soulbitsai/avatar-stage/testdata";

for (const c of MODE_RESOLUTION_CASES) {
  expect(resolveStageMode(c)).toBe(c.expected);           // JS/TS: spread works, extra fields ignored
}
for (const c of STAGE_TRANSITION_CASES) {
  expect(stageTransitionAction(c.from, c.to)).toBe(c.expected);
}
for (const c of MODE_SWITCHER_CASES) {
  const state = resolveModeSwitcher(c);                    // visible/enabled vs c.expectedVisible/Enabled
  expect(state.visible).toBe(c.expectedVisible);
  expect(state.enabled).toBe(c.expectedEnabled);
}
expect(CAPABILITY_FLAGS.map(({ id, phase, modes, status }) => ({ id, phase, modes, status })))
  .toEqual(CAPABILITY_FLAG_SNAPSHOT.map(({ id, phase, modes, status }) => ({ id, phase, modes, status })));
```

Hosts should also assert the *integration* side, which no shared table can cover:

1. chat-only ⇒ no stage instance / WebView / `<canvas>` / `<video>` / frame loop;
2. entering a stage mode mounts exactly one stage and seeds it from the state
   endpoint;
3. leaving destroys it, and re-entering restores from the snapshot (not from the
   previous instance);
4. the dock is hidden in `FloatingChat` and under `avatarsOff`;
5. each ⚑ control renders disabled with a tooltip explaining its phase.

## 11. Non-goals

- Engine involvement in view-mode state (it is presentation, not data).
- Visual specification of any mode, the dock or the flags (host documents).
- Camera streaming, perception, consent UI (Phase 10).
- The reveal choreography and generated-photo injection (Phase 8).
- `stream` delivery mode and its former variant-taxonomy flag (soulbits-cloud
  plan).
- OS background/freeze policy per host (Phase 3-3 / 9-1 hardening).
