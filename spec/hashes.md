# Hashes

Each hash is `sha256:` followed by the lowercase SHA-256 of the UTF-8 bytes of canonical JSON ([Values](values.md#values-that-are-not-json)).

- **Dataset:** hash the ordered array of cases, including `id`, `input`, `expected`, `tags`, `metadata`, `skip` and `xfail`; the dataset id is excluded. Omit null optional fields and empty `tags` or `metadata`. Keep null `input` and other empty or false values. A test-form case hashes its id and marks without input or expected. Direct hashing retains invalid non-empty marks even though case validation refuses them.
- **Case input:** hash the entire input, including null and empty values. The definition form uses the case input; the test form uses the first `run` call's input. The result is `CaseCompleted.inputHash`; `trialkit compare` excludes a case with a different input hash.
- **Run config:** hash the validated JSON snapshot before [redaction](redaction.md). `RunStarted.config` holds the reported copy in JSON key order: integer-index keys first, then the other keys in caller order.

`fixtures/dataset-hash.json`, `input-hash.json` and `config-hash.json` pin the canonical text and hashes in both implementations. `case-marks.json` also pins the direct-hash behavior for invalid metadata.

The `pythonMappings` rows materialize each `value` as `MappingProxyType` in the named field of case `a` (default input `"x"`). Inputs and expected values refuse non-`dict` mappings, including nested ones, before a trial starts. Metadata accepts mappings; an empty mapping is omitted like an empty dict.
