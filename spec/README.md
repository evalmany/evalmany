# spec

Language-neutral contracts that the TypeScript and Python packages share. Each implementation tests against these files, so the two languages give the same results.

- `schemas/events.schema.json`: the event stream and the JSON Lines record (design section 11). Core and contract tests validate every event they produce against it.
- `fixtures/`: inputs and expected outputs: Wilson intervals, rate differences, canonical JSON (numbers, strings, key order, invalid values) and the dataset hash. Tests in `packages/*/test` and `python/*/tests` read them.
- Planned: the judge templates (design section 8).

Change a contract here first, then update each implementation in the same commit.
