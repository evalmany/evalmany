# spec

Language-neutral contracts that the TypeScript and Python packages share. Each implementation tests against these files, so the two languages give the same results.

- `fixtures/`: inputs and expected outputs. Tests in `packages/*/test` and `python/*/tests` read them.
- Planned: the JSON Schema of the event stream and the JSON Lines record (design section 11), and the judge templates (design section 8).

Change a contract here first, then update each implementation in the same commit.
