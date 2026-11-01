# spec

Language-neutral contracts that the TypeScript and Python packages share. Each implementation tests against these files, so the two languages give the same results.

- `schemas/events.schema.json`: the event stream and the JSON Lines record (design section 11). Its description also gives the order of the events in a run. Core and the contract tests validate every event they produce against it.
- `fixtures/`: inputs and expected outputs that every implementation must reproduce. Tests in `packages/*/test` and `python/*/tests` read them.
  - `wilson.json`: 95% Wilson intervals, to 1e-12.
  - `rate-difference.json`: Newcombe's published examples for the difference of two rates, to 1e-4.
  - `numbers.json`: canonical JSON number formatting (ECMAScript `Number::toString`).
  - `canonical-json.json`: canonical JSON of strings and objects (escapes, key order by UTF-16 code units) and strings that must be rejected (lone surrogates).
  - `dataset-hash.json`: a dataset, its canonical JSON and its `sha256:` hash.
- `judge-templates/`: judge prompts as versioned data (design section 8).
  - `README.md`: the contract that every implementation follows: the file format, the placeholders, how to render a prompt, how to read a reply, and what a judge records.
  - `rubric.v1.json`: grades one output against a rubric. The reply is `{ "reason", "pass" }`.
  - `classifier.v1.json`: picks one label from a list. The reply is `{ "reason", "label" }`.
  - The TypeScript package `@trialkit/judge` ships a copy of these files (`src/templates.ts`, made with `pnpm --filter @trialkit/judge generate`), and a test fails when the copy differs. The Python judge package (planned) will read the same files.

Change a contract here first, then update each implementation in the same commit.
