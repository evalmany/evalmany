# Values

What a value may be in an event, a hash or a message, and how a fixture writes a value that JSON cannot.

## Values that are not JSON

The reasons are the same in both languages, and `canonical-json.json` pins them: `NaN is not valid JSON` (also `Infinity is not valid JSON` and `-Infinity is not valid JSON`), `a string has a lone surrogate` and `nested deeper than 500 levels`.

- `canonicalJson` and `canonical_json` throw a `TypeError` whose message is the name of the function, a colon, a space and the reason.
- The dataset hash gives the reason after the place of the value: `dataset.cases[2].input must be a JSON value: <reason>`.
- Any other value has the reason `a <kind> is not a JSON value`, or `an <kind>` for a vowel sound.
- The kind is the class of the value, so it is not always the same in both languages (`a Map` and `a set`); the fixture pins `an object` in both.
- TypeScript takes an object with `toJSON`, such as a `Date`.
- Python has no such hook, so a `datetime` is not JSON.

**The first problem.**

- A value with more than one problem gives the first one in the order of its text, in both languages.
- The items of an array come in order.
- The members of an object come in the order of the sorted keys (UTF-16 code units), also for the value of an event: the order of the keys of a `dict` or of a JavaScript object does not count.
- A key comes before its value, so a lone surrogate in a key is the problem of its member, found when the walk reaches the member, not before.
- Core reads a member's value only when the walk reaches it, after it checked the key, and reads a `toJSON` property once. A getter later in the text, or under a refused key, never runs before the first problem.
- A level that is too deep is a problem as soon as the walk enters it, before the items inside it.
- `canonical-json.json` and `event-values.json` pin this order.
- The dataset hash adds the order of the fields of a case: `id`, `input`, `expected`, `tags`, `metadata`, `skip`, `xfail` (`dataset-hash.json`, block `invalid`).

**Numbers.**

- A number is a double.
- A Python `int` has the text of the double it becomes in canonical JSON, hashes and event lines (`numbers.json`).
- At those write sites, an integer outside the finite double range is rejected with `Infinity is not valid JSON`, or `-Infinity is not valid JSON` for a negative value.

The `config` of a run is checked the same way, where the user gives it: `config must be a JSON object, got <value>` for a value that is not a plain object (a list, a string, a `Date`), and `config must be JSON: <reason>` for a value inside it that is not JSON.

- A null config is not given.
- A config is canonical JSON, because its hash needs that text, so a lone surrogate is refused there, unlike in `ctx.attach`.
- `validation.json` pins the messages.

JSON text has at most 500 levels of arrays and objects. A scalar has no level, `[]` has one, and `[[]]` has two.

- A reader counts the levels of a line before it parses the line. It counts the brackets and the braces that are outside of strings, so the answer does not depend on the parser, and a line that is not valid JSON gets the same answer. See [The corpus of odd files](run-files.md#the-corpus-of-odd-files).
- A writer refuses a value with more levels, using `nested deeper than 500 levels`. A cycle has the distinct reason `a value contains a cycle`; a repeated reference without a cycle is valid.
- A value that a user gives sits in a line that a reporter writes, and a reader counts the whole line. So a writer counts the levels of the text around the value, and each line that a reporter writes is a line that the readers read. The `AttachmentAdded` event holds the value of `ctx.attach`: it takes one level, so the value has at most 499 levels. The `TrialCompleted` event holds the `data` of a scorer in its `scores` array: the event, the array and the score take three levels, so `data` has at most 497. The `CheckCompleted` event holds the `data` of a set check: at most 499. The `RunStarted` event holds the `config` of the run: at most 499 levels, and the config object is the first of them. The text of the dataset hash is a list of cases: the list and the case take two levels around each field, so a field has at most 498. `validation.json`, `event-values.json` and the tests of each implementation pin each of these limits.

## Values in events

Core validates event values at the call site. They follow canonical JSON rules except that lone surrogates are allowed and escaped by the event writer. `fixtures/event-values.json` pins the results:

- `metric` and `skip`: a non-string name or reason is misuse, not a coerced value or quality failure.
- `attach`: the name must be a string, checked first. An invalid value throws `TypeError`; if uncaught, it ends the trial in `error` and gives the case reason `TypeError: <message>`. The default fixture name is `reply`.
- `data`: invalid scorer data ends the trial in `error` with `TypeError: scorer "rich" returned <problem>`; invalid set-check data ends the check in `error` with `check "rich" returned <problem>`. The problem includes the described value and the JSON reason.

Optional score `reason` and `data` treat `null`, `undefined` and Python `None` as not given and are omitted from events. Python `ScoreValue` has no separate spelling for a recorded null `data` field.

- Core snapshots accepted scorer and set-check `data` while validating it.
- Reusing or mutating the source value later cannot change an earlier score or reporter event.
- `fixtures/score-snapshot.json` pins reused trial data and check data with a delayed JSON Lines reporter and later cyclic mutations.
- Snapshots preserve the source object's property order recursively; they do not canonicalize diagnostic data.
- Validation still uses canonical member order to choose its first problem.
- `fixtures/score-key-order.json` pins the order seen by reporters and ordinary JSONL output in both languages.
- Python reads score fields and each JSON member once into a bounded, cycle-aware snapshot.
- It validates and records those same values.
- Changing dictionary access cannot introduce an unchecked second value; attachments, including the input and output of `run`, use the same rule.
- Distinct containers returned by successive member reads keep their own values.
- Repeated references to the same container are valid.
- `fixtures/immutable-evidence.json` pins both cases for score data and the automatic `run` attachment.

In Python, each reporter, custom check and result caller gets its own copy of the recorded evidence. Editing a copy cannot change another consumer's evidence or a later call to finish the run. When an adapter retains the trial exception for its runner, checks see only its type and message, not the exception object or its traceback.

TypeScript materializes run config hooks once for validation, recording and hashing. The materialized root must be an object; nested hooks such as `Date.toJSON` remain supported.

Python deep-snapshots config containers during option validation, before dataset hashing can call user code. The snapshot is bounded and cycle-aware; later source mutations cannot change the recorded config or hash. `fixtures/config-validation-snapshot.json` pins nested replacement, non-finite mutation and a new cycle in both languages.

## Values in fixtures

A value in a fixture is JSON, except for these tags.

- An object with the single key `$number` stands for a number that JSON cannot write: `{ "$number": "NaN" }`, `"Infinity"` or `"-Infinity"`.
- One with `$function` stands for a function that does nothing, and `$invalidObject` stands for an object that is not JSON.
- One with `$nested` stands for a value with many levels: `{ "$nested": { "levels": 501, "of": "arrays" } }` is an array in an array, 501 levels deep, and the innermost array is empty.
- `"of": "objects"` gives an object in an object instead, each under the key `k`, and the innermost object is empty.
- The tests turn the tags into values before they use them.
- A lone surrogate is a JSON escape: `"\ud83d"`.

The span fixtures use three more tags, `$spanList`, `$repeatString` and `$instance` ([Agent spans](agent-spans.md#agent-spans)). `generate-cases/` and `write-cases/` use `$repeatString` too ([Generated cases](generated-cases.md#generated-cases)).

- A number is a double in every implementation.
- An integer literal that no double holds, for example one with 400 digits, has no tag: TypeScript reads it as `Infinity` (or `-Infinity`), Python reads an `int`, and both treat it as the double that it becomes, which is not a finite number.
- A Python `json.loads` refuses an integer of more than 4300 digits, so only a file that a reader reads (`read-runs/`) holds one.
- The keys of an object are in the order of the file.
- JavaScript lists the keys that are array indices (`"2"`, `"10"`) first, in numeric order, when it builds the object, and `describe-value.json` expects that order in both languages.

## Fixtures

- `canonical-json.json`: canonical text, invalid values, first-problem order and depth limits.
- `numbers.json`: ECMAScript number formatting, including rounded integers.
- `describe-value.json`: `describeValue` / `describe_value` text, clipped to 200 characters, with array-index keys first. Deep values do not overflow the stack.
- `core-messages.json`: metric, rate and Wilson errors that include described values.
