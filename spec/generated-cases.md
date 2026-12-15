# Generated cases

`generateCases` in `@trialkit/judge/generate` and `generate_cases` in `trialkit.judge.generate` ask a model once for new cases.

- `writeCases` in `@trialkit/cases/write` and `write_cases` in `trialkit.cases` write them to a new file.
- A person reviews the draft before the cases join a dataset.
- [The template contract](generation-templates/README.md) has the prompt, the reply and the provenance.
- The rules below hold in both languages, and `fixtures/generate-cases/` and `fixtures/write-cases/` pin them.

- **Options.** `model`, `source` and `count` are required. `source` has exactly one of `cases` (seed cases), `documents` (`{ id, text }` with unique ids) and `description`, and it is not empty. `count` is an integer from 1 to 100. `existing` (default none), `seed` (an integer from 0 to 4294967295, default 0), `maxOutputTokens` (an integer from 1 to 32768, default 4096), `temperature` (a number from 0 to 2, default none) and `requestTimeoutMs` (a number above 0 and at most 2147483647, default 120000) are optional. Only `undefined` means "not given" in TypeScript. The checks run in this order, and the first problem wins: model, source, `count`, `existing`, `seed`, `maxOutputTokens`, `temperature`, `requestTimeoutMs`, and then the size of the prompt. Seed cases and existing cases go through `casesFromRows` / `cases_from_rows`, with the sources `source.cases` and `existing`.
- **Errors before the call.** Invalid model, source, existing cases or source text raises `TypeError`. Invalid numeric options, including values of the wrong type, and a prompt of more than 65536 bytes raise `RangeError` (`ValueError` in Python). The model is not called.
- **One call.** `model.generate` is called once, with a deadline of `requestTimeoutMs`. At the deadline the call is aborted (TypeScript: the signal; Python: the task is cancelled) and a late reply is ignored. A reply that returns after the deadline is discarded, also from a client that blocked the event loop. An error that the client already raised keeps its cause. There is no retry, no cache and no refill.
- **TypeScript cancellation.** An optional `signal` stops case generation. An already-aborted signal prevents the model call; an abort during the call aborts its signal, stops waiting even if the client ignores it, and rejects with the caller's abort reason. A reply that returns after the caller aborted is discarded. Python cancellation uses the asyncio task instead. A client that ignores the cancellation is closed in its task's context, and an error of its cleanup does not replace the deadline error.
- **Infrastructure errors.** Model-call failures retain their cause. Before reading the payload or usage, check the [text reply envelope](judge-templates/README.md#reply). Unreadable replies, invalid candidates and replies with no new case are infrastructure errors. Check reply text and structured output separately against 65,536 UTF-8 bytes. Structured output must be JSON. Python cancellation, `KeyboardInterrupt` and `SystemExit` propagate.

  | Condition                                | Error message                                     |
  | ---------------------------------------- | ------------------------------------------------- |
  | Model call fails                         | `case generation model call failed: <message>`    |
  | Reply cannot be read                     | `case generation reply unreadable: <detail>`      |
  | Reply text exceeds the byte limit        | `the reply text has more than 65536 bytes`        |
  | Structured output exceeds the byte limit | `the structured output has more than 65536 bytes` |
  | Structured output is not JSON            | `the structured output is not JSON: <reason>`     |
  | No candidate survives deduplication      | `case generation produced no new case: ...`       |

- **Rows.** The reply must be exactly `{ "cases": [{ "input": ..., "expected": ... }] }` with `count` candidates. Every candidate is checked with `casesFromRows` before deduplication, so one invalid candidate rejects the reply even if it repeats an earlier one. A candidate is dropped when its generated id or canonical input is taken by an existing case, a seed case or an earlier candidate. There is no trimming, case folding or similarity. `discarded` counts dropped candidates.
  Measure the whole structured reply as canonical JSON before checking its fields and case count. Use the measured JSON object, or fall back to reply text when it is not an object. Validate and use only the parsed values for the draft. Measuring or validating `json` bounds only the outer error message. The original cause is unchanged and can show the full provider message when logged. If reading `json` itself throws, the [reply rules](judge-templates/README.md#reply) preserve the provider exception's message and cause.
  An `input` or `expected` value can contain at most 61 levels of arrays and objects. The case-file mapping, cases array and row take the first three of the 64 levels.
- **Usage.** `usage` is a [checked port snapshot](model-clients.md#replies), not raw wire data or a rounded trial total. It is omitted in TypeScript or `None` in Python when unreported. Invalid usage rejects the whole draft.
- **Files.** The extension is `.yaml`, `.yml` or `.jsonl`, and the directory must exist. The writer validates the rows and checks the values that it will emit before creating the draft. A row problem names `writeCases rows: row <n>` or `write_cases rows: row <n>`. A YAML draft must fit in 64 levels. A row keeps `input: null` and omits null optional fields, empty `tags` and empty `metadata` before materialization. TypeScript does not omit `expected` a second time if its JSON hook returns null. JSON Lines is canonical JSON per row, ended by `\n`. YAML has one `cases` array, no aliases and no folded lines. Ambiguous scalars, text with unsafe characters, and multiline text starting with a space or line break are double-quoted; other multiline text uses a literal block. The file is created exclusively and removed if the write fails; no other file is touched. If it is already gone (`ENOENT`, `FileNotFoundError`), the original write error is raised. If deletion fails for another reason, the error names the partial draft and keeps the write error as its cause: `<fn>: the write failed (<write error message>), and the partial draft <path> could not be deleted (<delete error message>); delete it by hand`. Python passes an interrupt or exit through with that text as a note.
  Python draft data must use exact built-in JSON value types; `list` and `tuple` both represent arrays. A mapping can supply the row or its metadata, but subclasses and custom mappings are not accepted as nested case values. Both formats validate the values to be written with the same case-row validator as the readers.

`fixtures/generate-cases/` and `fixtures/write-cases/` use the tags `$number`, `$repeatString` (`{ "text", "count" }`) and `$nested` (`{ "levels", "of": "arrays" }`) of [Values in fixtures](values.md#values-in-fixtures).

- `{fn}` in a message stands for the name of the function, and `{maxOutputTokens}` and `{requestTimeoutMs}` for the option as the language names it.
- The class of an error is `TypeError`, `RangeError` or `infrastructure`.
- `write-cases/expected.json` also has `yamlStyles`: texts, each with the style (`block` or `double-quoted`) in which a YAML draft writes it as the `input` of a row.
- A block has a chomping sign at most, never an indentation indicator.

YAML drafts must read back to the values in the fixture's JSON Lines bytes, unless that row sets `yamlError`. It gives the exact refusal, with no draft left behind.

## Fixtures

- `generate-cases/`: requests, reply handling and pre-call option errors, including exact messages and error classes.
- `text-reply-envelopes.json`: shared case and step draft tests on envelope fields, with valid structured output in every row.
- `write-cases/`: JSON Lines bytes, YAML styles and refused writes. Each implementation also tests cleanup failures.
