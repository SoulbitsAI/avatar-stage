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
