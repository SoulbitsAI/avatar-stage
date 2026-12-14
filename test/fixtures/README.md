# Engine payload fixtures

These fixtures are **copied by hand** from the Go engine and exist to keep the
TypeScript payload types honest.

- `engine-payloads.ts` holds one raw JSON sample per event/response shape the
  stage consumes, exactly as the Go engine serializes it (snake_case tags,
  `omitempty` fields omitted where the sample leaves them empty).
- `test/payload-fidelity.test.ts` diffs the **exact key set** of each parsed
  fixture against a manually maintained key list, checks every `EVENT_TYPE_*`
  string, and type-assigns the fixture to its `src/events.ts` interface.

## Sync policy

This is manual until schema generation from Go exists (a nice-to-have backlog
item, explicitly not part of phase 2-1). When an engine payload changes:

1. change the JSON tag in Go,
2. change the sample here,
3. change the interface in `src/events.ts` (and the key list in the test if a
   field was added/removed),
4. all in the same commit. The fidelity test fails loudly otherwise — that is
   its whole job.

Do not "fix" a failing fixture by loosening the key list; the key list is the
contract diff an orchestrator reads.

## `plumbing-rig.riv`

A Rive binary fixture, unrelated to the engine payloads above: the 4 412-byte
payload produced by the `riggen` pipeline (`SoulbitsAI/avatar-assets`,
`draconia/rigs/plumbing/`) — **placeholder art, test-only provenance, not a
product asset**. Header `52 49 56 45 07 03` (`RIVE`, major 7, minor 3); sha256
`b6bb53c16407aaa3e1f1344878e35658db4f6da3db1f32dab7cd8e6f6cf4a984`.

Why it is committed: it is the only `.riv` in this repo's test reach, and it is
what lets `test/adapters/rive/real-runtime.test.ts` drive the **pinned**
`@rive-app/canvas-advanced@2.54.0` build instead of a fake:

- artboard `PlumbingRig`, state machine `Main`;
- 28 state-machine inputs, including the three triggers `on_speak`,
  `on_listen`, `on_think`, whose accent states (`props_speaking`,
  `props_listening`, `props_thinking` in layer `L4_props`) are observable
  through `StateMachineInstance.stateChangedNameByIndex()`;
- no scripts, no watermark section.

It is used for trigger-write regression coverage only. Regenerate it with the
generator rather than editing it by hand:

```powershell
cd C:\Users\sge20\go\src\github.com\SoulbitsAI\avatar-assets\draconia\rigs
node _toolchain\riggen\riggen.mjs --rig plumbing\rig.json --work plumbing --clean
```

Copy `plumbing/src/plumbing-rig/build/plumbing-rig.riv` over this file and
update the sha256 above. See
`harmony-link-private/.current_work/avatar-feature/research/R10-rive-authoring-automation.md`
§6 for the build log.
