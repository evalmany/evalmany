# Validation groups

`fixtures/validation.json` pins what `startRun`, `createSuite` and `runEval` refuse and accept. It has `base`, `vocabulary` and `groups`: one group for each place and the values that it refuses, with the kind of the error and its message.

- `base`: a valid definition: `name`, `task`, `scorers` (one scorer with `name`, `version` and `score`) and `dataset` (`id` and `cases`). A test builds the arguments of each call from it. A dataset with no `id`, or with `"id": null`, has the name of the eval as its id, so the messages of such a group name the dataset `valid`.
- `groups`: each group has a `title` and these fields:
  - `calls`: the calls that must give the result: `startRun`, `createSuite` and `runEval`. Default: `startRun` and `createSuite`.
  - `definition`: an object whose keys replace the keys of `base`.
  - `options`: the options of the call.
  - `put` and `values`: a path (`options.labels.a`, `definition.scorers.0.name`; a number is an index) and the values that the test sets there, one call for each value. A group without `put` is one call. The path `definition` replaces the whole definition.
  - `error`: `kind` and `message`. `range` is a `RangeError` in TypeScript and a `ValueError` in Python. `type` is a `TypeError`. In `message`, `{value}` is the text of the value that the test set, as `describe-value.json` gives it.
  - `accepted`: `true` when the call must not throw. A group has `error` or `accepted`, not both.
- `vocabulary`: the messages are in the words of TypeScript. A Python test replaces each `typescript` text with its `python` text, in the order of the list, before it compares.

In a validation group's `checks`, `{"$rateCheck": {"name": "...", "over": "trials", "threshold": 0.5}}` constructs a real rate check. Replace `threshold` with `baseline: {"passes": 1, "n": 1}` to construct its baseline-comparison form. These rows validate the policy guard in both languages.

`createSuite` throws when called; `startRun` and `runEval` reject.

- `createSuite` makes the run checks and also checks the suite name and reserved set-check test id.
- It checks a supplied suite name before the definition, not after it.
- The first encountered error wins.
- Optional run and policy fields treat `null`, `undefined` and Python `None` as not given, except that TypeScript's [sample](sampling.md) option treats `null` as invalid.
- Required fields and members such as `labels.a` remain required.

Policy counts (`trials`, error retries and the required pass count) must fit a finite double so `RunStarted.policy` is writable. Python refuses an oversized integer before any reporter or task starts; the largest finite double remains accepted.

A reporter's optional close callback must be callable when present and not null. Invalid close values fail at declaration, before reporter events or task work. Omitting close, null and asynchronous close callbacks remain valid.

`rate` checks its non-empty name before `where` and `over`. A bad name raises `TypeError` at construction; `core-messages.json` pins the first error in both languages.

`filter` and check `where` must be synchronous functions.

- Refuse a known async function when options are created.
- Refuse any returned promise, thenable or Python awaitable before converting it to truthiness; observe rejected promises and close coroutines.
- An invalid run filter starts no task.
- An invalid check selector ends the check in `error` with `errorClass: "misuse"`.
- Ordinary synchronous truthiness is unchanged.
- `fixtures/sync-predicates.json` pins these boundaries.

[`redact`](redaction.md) must be a synchronous function. A known async function fails at creation.

An `AbortController` supplied as `signal` is refused with `got an AbortController; pass controller.signal`. A non-array `reporters` value includes `pass an array, such as [reporter]` (Python: `pass a list or tuple`). These messages explain the replacement even when the value's JSON text is `{}`.

Python `EvalDefinition` and `run_eval` refuse unknown keywords. CamelCase spellings and nearby typos name the snake_case replacement, without accepting an alias. Invalid score dictionaries name `ScoreValue(value, passed)` and explain that `pass` is the event field, not the constructor argument.

Case marks are validated before the dataset is hashed. If both a metadata mark and an input contain invalid JSON, the invalid mark is reported first; direct dataset hashing still reports fields in hash order.
After a case's id and marks, validation rejects unknown case fields before hashing its input or expected value.

`validation.json` pins non-empty reason strings for `skip` and `xfail`.

- The [case rules](cases.md) distinguish an absent optional field from a null or missing `input`.
- See [Hashes](hashes.md) for the resulting identity.
- The config and number groups pin the first problem in each language; see the [value rules](values.md#values-that-are-not-json).
