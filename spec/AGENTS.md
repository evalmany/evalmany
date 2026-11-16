# spec/

Pitfalls of shared fixtures, schemas, templates and behavior. The rules of [AGENTS.md](../AGENTS.md) also apply.

## Known pitfalls

- **Pitfall:** JSON Lines readers split U+2028 or U+2029 inside a string. **Do this:** Split only at `\n`, `\r\n` and `\r`; test both readers with those characters in a value.
- **Pitfall:** Readers disagree on blank lines such as U+FEFF or U+0085. **Do this:** Treat only spaces and tabs as blank; pin the rule in `spec/fixtures/read-runs/`.
- **Pitfall:** Folder readers disagree on symlinks, order or repeated files. **Do this:** Follow [Folders that a reader reads](run-files.md#folders-that-a-reader-reads): UTF-16 path order, one read per real path. Test symlinks in generated folders.
- **Pitfall:** Python integers exceed doubles or serialize to different digits. **Do this:** Use ECMAScript double text; reject values outside its finite range with a `TypeError` naming the place. Pin integer literals in fixtures.
- **Pitfall:** Optional null marks change the case or hash. **Do this:** Treat null optional fields as absent in both languages; test shared null rows.
- **Pitfall:** A value with two problems gives a different first error. **Do this:** Walk in text order with UTF-16 sorted keys, and check a key when its member is reached; pin both problem orders.
- **Pitfall:** A shared scenario pins scheduler-dependent event order or token overshoot. **Do this:** Pin `peak`, dataset-ordered results and each case's events; test scheduler-dependent bounds in each language.
- **Pitfall:** YAML and TOML parsers disagree on scalar types or recurse too deeply. **Do this:** Use YAML 1.2 core schema, reject non-JSON values and enforce the 64-level case-file limit; map Python `RecursionError` to the same refusal. Pin these in `spec/fixtures/read-case-files/`.
- **Pitfall:** Duplicate YAML keys compare by text instead of resolved value. **Do this:** Compare by kind and TypeScript `===` semantics (`1` differs from `true`, `.nan` equals nothing); pin forms in `duplicate-key-*.yaml`.
- **Pitfall:** A reply schema with a free-form value (`{}`, or an object with any keys): OpenAI strict structured output refuses a node that has no type, and an object that does not list all its properties as required with `additionalProperties: false`. **Do this:** Give every node a `type` or `anyOf`, list every property as required, and use no free-form object, `$ref` or `oneOf`; `templates.test.ts` checks the generation schema against these rules, and the parser (not the schema) decides what a case may hold.
- **Pitfall:** A size check on only the selected reply lets an oversized second input through. **Do this:** Check text and structured output separately at the limit and one byte over in `spec/fixtures/generate-cases/replies.json`.
- **Pitfall:** Deep `describeValue` output differs or overflows the stack. **Do this:** Use an iterative lazy encoder clipped to 200 characters; pin 500 and 100,000 levels in `spec/fixtures/describe-value.json`.
- **Pitfall:** Reserializing hand-written JSON fixtures rewrites number literals. **Do this:** Edit fixtures as text and check that only intended rows changed.
- **Pitfall:** A YAML writer tested only with its own reader: the `yaml` library wrote NEL and DEL raw inside double quotes, and the Python reader read NEL as a line break and refused DEL, so a TypeScript draft was lost in Python. **Do this:** Escape what another reader refuses (`escapeUnsafe` in `packages/cases/src/write.ts`); test text with NEL, DEL, the other C1 controls, LS, PS and a byte order mark in both writers, and read a file of each writer with the other reader when you change a writer.
- **Pitfall:** A provider rejects a default request field such as `temperature: 0`. **Do this:** Send provider-specific fields only when the user sets them.
- **Pitfall:** A judge sends structured `expected` data that nobody chose to a paid model. **Do this:** Send only named data; default to nothing for non-text.
- **Pitfall:** A backend rejects user data used as a key. **Do this:** Sanitize keys to its character set and test odd characters.
- **Pitfall:** A fake accepts what the backend refuses. **Do this:** Enforce real limits and key rules; check a real run by hand when possible.
- **Pitfall:** One fallback reason describes several causes. **Do this:** Give each cause its own `<cause> before the verdict` reason and test it with a case that has a passed trial.
- **Pitfall:** A reader that ignored the keys it did not know: a misspelled `lables` in a template file loaded as a template with no fixed labels, and nobody saw it. **Do this:** Refuse a key that is no field and name it with the known keys (`loadTemplate`, `load_template`); take the first one in UTF-16 order, and pin it in `spec/fixtures/judge-options.json` with a name that sorts differently by code point.
- **Pitfall:** A hand-written fixture that pins the text or the hash of a built-in prompt (`metric-evidence.json`, `calibration-report.json`): every edit of a metric text broke 24 rows, and the first fix was a guess. **Do this:** Let the shared prompt rows (`judge-prompts/metric-recipes.json`, made by `pnpm generate:templates`) pin the bytes; where a hand-written row must hold a hash, move it from the old text to the new by exact replacement and read the `git diff`, and derive an expected prompt in the test where you can.
