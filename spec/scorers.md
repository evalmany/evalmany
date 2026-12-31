# Scorers

Shared scorer values, verdicts and reasons for both languages, and the scorers that read agent spans.

See the [local audio contract](audio.md) for PCM16, clipping and response latency.

## Selection

- Every scorer factory refuses a `name` that is not a string, or is empty or only ECMAScript whitespace, when it creates the scorer: `<factory>: name must be a nonblank string, got <value>`. `<factory>` is the export name of the factory: camelCase in TypeScript (`listMatch`, `audioClipping`, `deadStream`) and snake_case in Python (`list_match`, `audio_clipping`, `dead_stream`). When the eval starts, core also refuses a scorer name that is not a string or is empty; it does not refuse a whitespace-only name.
- Where supported, `output` selects from the task output and defaults to the whole output.
- `expected` defaults to the case reference.
- A fixed value replaces the case reference; fixed JSON null is valid for `exact`.
- An expected picker receives the case reference, not the case.
- A null or absent case reference gives `case <id> has no expected value` without calling the picker.
- A picker returning null or no value gives `expected picker returned no value for case <id>`.
- Reference-based scorers select and check the reference before they select output.
- `exact` checks the root first and checks members only as comparison reaches them.
- Other fixed references are checked at creation; `includes` takes a copy of its fixed needle array and refuses missing slots.

## Comparison

`exact` compares plain JSON values.

- Python accepts tuples where the scorer accepts lists.
- Numeric leaves are finite ECMAScript doubles, and booleans are distinct from numbers.
- An array never equals an object.
- Compare containers iteratively: check array lengths or object key sets without reading values, then visit indices in ascending order or keys in UTF-16 order.
- In TypeScript, a reported array length must be an unsigned 32-bit integer.
- At each reached position, check the reference first.
- A reference container deeper than 500 levels is misuse even if its output member is missing or would throw.
- Stop at the first difference; an unread member is not validated.

Reached reference strings and keys must have valid Unicode, and a reached TypeScript array slot must be present. In Python, reference types must be exact built-ins: `None`, `bool`, `int`, `float`, `str`, `dict`, `list` and `tuple`. Array and object members that comparison does not reach are not validated.

- `exact`'s `trim` and case flags apply to string values, not keys.
- `trim` uses ECMAScript whitespace.
- The case flags of `exact`, `includes` and `editDistance` / `edit_distance`, and `exact`'s `trim`, require booleans (default false).
- Case-insensitive comparison and `loopCheck` / `loop_check` stagnation use Unicode 17.0.0 default lowercase. Final sigma follows a cased character and has no following cased character, skipping case-ignorable characters on both sides. This is not full case folding, Unicode normalization or locale-specific conversion.
- Membership keeps its ASCII rules; ROUGE and regex are unchanged.
- The [Unicode 17.0.0 data](https://www.unicode.org/Public/17.0.0/ucd/) and `scripts/generate-scorer-casing.mjs` define the pinned mapping; both scorer packages ship its notice.

`editDistance` / `edit_distance` limits each string to 10,000 code points after optional lowercasing. It checks the transformed reference before selecting output.

`numeric` compares finite doubles. Let `d = |output - expected|`; pass when `d <= max(tolerance, relativeTolerance * max(|output|, |expected|))`. Both tolerances are finite, non-negative and default to zero (`relative_tolerance` in Python).

- Without `scale`, the value is binary.
- A positive finite `scale` gives `max(0, 1 - d / scale)`; `'relative'` gives `1 - d / (|output| + |expected|)`, with two zeros scoring 1 and opposite signs scoring 0.
- The relative calculations avoid overflow for finite inputs; scale never changes the verdict.
- `0.1 + 0.2` differs from `0.3` in binary floating point; set a tolerance if that noise should pass.

### List matching

`listMatch` / `list_match` sums an optimal one-to-one assignment of similarities, divided by the longer length or, with `allowExtra: true` (`allow_extra=True`), by the expected length. Two empty lists score 1; one empty list scores 0, and duplicates occupy separate positions. Pass at `threshold` or above (default 0.8).

- The optional synchronous `similarity(output, expected)` returns a finite number in [0, 1].
- Calls are sequential in output-major order, one per pair; a stopped trial starts no further calls.
- An invalid result is misuse; an exception from the callback follows the trial error rule.
- Without a callback, compare strings by case-sensitive edit similarity over Unicode code points, with at most 10,000 per string and 2,000,000 total edit cells.
- Use dense arrays (Python built-in list or tuple), at most 200 items on each side.
- Invalid reference lists are misuse; invalid output lists and a combined edit-work limit violation fail the trial.

A returned promise or awaitable is misuse; the scorer never observes it, and any rejection or cleanup belongs to the app.

The bounded TypeScript pair loop does not yield to the event loop, so a queued abort takes effect after the loop returns.

- The Hungarian assignment takes cubic time in the longer length, with zero padding for unequal lengths.
- The optimizer uses exact integer units of binary64 to preserve distinctions even between almost equal totals.
- It visits rows and columns in ascending index order and retains the first choice on ties.
- Only positive pairs count as matched.
- `data.pairs` and the reason show the first five pairs in output order; the reason also lists up to five unmatched indices per side and the omitted counts.
- All indices are zero-based.
- Both languages run the same fixtures.

### JSON similarity

`jsonSimilarity` / `json_similarity` averages over the union of object keys or over positions up to the longer array length. Missing members and different types score 0, matching empty containers score 1, strings use case-sensitive code-point edit similarity, numbers use relative numeric similarity, and booleans and null use exact equality. Pass at `threshold` or above (default 0.8).

Validate both complete inputs, even unmatched branches.

- TypeScript uses the [metric evidence prototype rule](metric-evidence.md#plain-data): containers have their realm's built-in prototype or `null`.
- Objects require own enumerable string-keyed data properties and no `toJSON` key.
- Arrays require a valid length, an own enumerable data slot at each index, and exactly `length + 1` reported own keys; their reported key names are not checked.
- Reflection exceptions propagate unchanged.

Python accepts only exact built-in `dict` (string keys), `list`, `tuple`, `str`, `int`, `float`, `bool` or `None`. Both languages reject non-finite numbers and invalid Unicode. A fixed null `expected` is valid; a null or absent case reference or picker result is missing by the selection rule.

Inputs have at most 64 container levels, 10,000 nodes and 100,000 UTF-16 code units of text and keys each.

- A string has at most 10,000 code points; a key has at most 10,000 UTF-16 code units.
- The score uses at most 2,000,000 edit cells across string pairs; an equal pair costs one cell.
- Non-JSON data and limit violations are misuse, on either side.
- Validation and scoring both use explicit stacks.

The reason names up to five lowest-scoring leaf, missing-member or type-mismatch paths, using `$` followed by JSON Pointer segments, clipped after 80 code points before quoting. Ties use traversal order (keys sorted by UTF-16, indices ascending). Both languages run the same fixtures.

### Schema results

`schema` reads returned fields by shape.

- Explicit nullish `issues`, or `value` with `issues` absent, passes.
- Otherwise `issues` must be an array (Python list or tuple) of objects with string messages and optional paths.
- An `issues` array indicates a validation failure, even when it contains no issues.
  [Standard Schema v1](https://standardschema.dev/schema) defines that array as a failure result.
- Check every issue and path slot, including those omitted from the reason.
- TypeScript requires own slots and rejects invalid reported array lengths before reading any slot of that array.
- In Python, a dict supplies only stored keys, without creating missing fields.
- Other mappings supply fields through key lookup; other objects use normal attribute lookup, including `__getattr__`.
- An `AttributeError` from attribute lookup means absent, just as with `getattr` and a default.
- Other read exceptions remain errors.
- Read each message, path and path key once.
- Python reads each mapping key once.
- A plain, non-infrastructure `KeyError` means absent; any other lookup exception retains its error classification.
- A plain validator and its synchronous result validation share the worker thread.
- A validator that returns an awaitable is awaited on the event loop, but its result fields are still read off-loop.

Python `schema` also takes a Pydantic v2 model class or `TypeAdapter`, found structurally: a class with `model_validate`, or an object that is no class with `validate_python`.

- Any other callable is a function validator.
- It never imports Pydantic and runs the method once.
- A method that returns an awaitable is misuse.
- A valid value passes.
- An exception named `ValidationError` with an `errors()` method gives one issue for each item of `errors()`, with `message` from `msg` and `path` from `loc`, then the rules above apply.
- Any other exception follows [the error contract](errors.md).
- TypeScript reaches Pydantic-like libraries through Standard Schema.

## Interpretation

Pass and value are separate. Threshold checks include equality. Passing reasons for `setMatch` / `set_match`, edit-distance, ROUGE and BLEU show three decimals; failing reasons show the raw compared value so they cannot appear to meet a missed threshold.

- List matching and JSON similarity use compensated sums for their means.
- For a threshold strictly between 0 and 1, a positive value below the threshold by no more than `threshold * 1e-15` also passes.
- This absorbs binary64 rounding near equality without changing the recorded value.
- Thresholds 0 and 1 use exact comparison.

For the aggregate edit budget, a pair of lengths `a` and `b` costs `max(1, a) * max(1, b)` cells, so an empty string does not bypass the limit.

`exact` describes scalar values; matching containers say `expected and output match`.

- A container difference gives a bounded, escaped path of keys and indices and describes the reached values, kinds or counts.
- `schema` shows the first five issues.
- Join path keys with dots; a non-empty path supplies a prefix, so `[""]` gives `: bad`.
- Numeric keys use ECMAScript number text.

Invalid references, ordinary errors while picking or validating a reference, and malformed validator results are misuse (`error`, no score).

- A malformed validator result names the location and required shape without exposing its value.
- Keep the original cause of an ordinary read error.
- Invalid output or an ordinary exception while selecting or validating output fails the trial unless the scorer contract above classifies it as misuse.
- Infrastructure and cancellation retain their classification.
- An exception from the validator itself follows the normal trial error rule, not the returned-result rule.

Apply the [repository version policy](../AGENTS.md#rules) when a scorer's values, verdicts, error classes or recorded reasons change. Execution-only changes keep the version. `fixtures/scorers.json` pins reference scorer versions and the reasons, mixed faults and comparisons above.

## Lexical scorers

`rouge`, `bleu` and `membership` accept string output, `name` (the factory name), an `output` picker (the output itself), and `expected` (the case reference, a constant or a picker).

- When they use the case expectation, a missing or invalid reference is misuse; a fixed `expected` option needs no case reference.
- An invalid output fails the trial.
- Fixed references and BLEU weights are copied at creation.
- Unknown options are rejected.

- `rouge`: F-measure for `variant` `rouge1` (default), `rouge2` or `rougeL`. `stem` defaults to true; `threshold` defaults to 0.5. Lowercase, replace each run outside ASCII `a-z0-9` with a separator, then apply the NLTK 3.9.1 default Porter stemmer to tokens longer than three characters when stemming is on. Count repeated n-grams, clipping overlap to reference counts. ROUGE-L uses the longest common subsequence. Either side without tokens scores zero.
- `bleu`: sentence BLEU with modified n-gram precision and the Papineni brevity penalty. `weights` defaults to `[0.25, 0.25, 0.25, 0.25]`: one to four finite non-negative numbers whose sum is within 1e-9 of one. Python accepts only lists and tuples. It reads their built-in storage, copying at most four entries before validating the actual count and sum; custom sequence protocols do not run. `threshold` defaults to 0.5. Smoothing is Chen and Cherry method 1, epsilon 0.1, as in NLTK 3.9.1: a zero numerator becomes 0.1; each denominator is at least one. No unigram match scores zero before smoothing. No automatic weight re-scaling for short sentences. References may be a string or a non-empty array; clip each n-gram against the largest reference count, and choose the closest reference length, breaking ties toward the shorter length.
  TypeScript reads only the one to four indexed BLEU weights it validates, not entries yielded by a custom iterator.
- `membership`: binary normalized equality against a string or non-empty reference array, not substring search. Fold only ASCII `A`–`Z` to `a`–`z`; preserve every non-ASCII code point. Delete ASCII punctuation, replace the article words `a`, `an` and `the` with a space, then split and join with one space. Word characters for article boundaries are exactly ASCII `a-z`, `0-9` and underscore. These rules do not use a runtime Unicode database. Empty output fails even against an empty reference, as DeepEval does. Non-empty punctuation or article-only output can match an empty normalization. `exact` keeps its JSON equality rule: an array there is one value, not a list of alternatives.

BLEU uses reproducible binary64 arithmetic instead of platform `log` and `exp`. With weights `[1]` and no brevity penalty, return the clipped unigram precision directly. Otherwise compute the weighted logarithms in order, multiply their exponential by the brevity penalty, and use that single value for the verdict, record and reason. For `log(x)`, multiply `x` by two until it is in `[1, 2)`, track the exponent, and sum the atanh series through divisor 49. For `exp(x)`, reduce by `floor(x / ln(2))`, sum the Taylor series through divisor 24, and scale by that power of two (in two steps below exponent -1022); values below -746 return zero. Both use `ln(2) = 0.6931471805599453`, explicit left-to-right double operations and no compensated sum. `fixtures/lexical.json` pins exact threshold scores, outcomes and reasons, including 3/10, 7/20 and default weights.

Both implementations share the same token rules.

- BLEU and membership split only on ECMAScript whitespace: U+0009–000D, U+0020, U+00A0, U+1680, U+2000–200A, U+2028, U+2029, U+202F, U+205F, U+3000 and U+FEFF.
- U+0085 and U+001C–001F are not separators.
- BLEU keeps case and punctuation.
- ROUGE has the ASCII tokenizer above to match `rouge-score`, rather than BLEU's word tokenizer.
- There is no Unicode normalization.

Each string has at most 10,000 code points and 1,000 tokens.

- Reference arrays must declare an integer length from 1 to 100 and yield 1 to 100 entries, all checked even if an earlier entry matches.
- Reject an invalid declared count without reading entries.
- A 101st yielded entry rejects the selection without validating or formatting that entry or reading any more.
- Excess text raises `RangeError` (`ValueError` in Python); invalid reference arrays raise `TypeError`.
- When checking a fixed Python reference at construction, a custom length rejected by `len()` raises its native exception, including `ValueError` for a negative length.
- A bad case or picked reference is misuse.
- ROUGE-L uses two rows of at most 1,001 cells and at most 1,000,000 cell updates.
- Token and reference limits also bound BLEU and membership work.

BLEU tokenizes fixed references once at creation, or case and picked references once per selection before the output picker. The tokens and the texts in the reason come from the same bounded reference snapshot. Membership checks every reference's raw limits before normalizing any reference; it then checks the normalized token limit before selecting output.

`fixtures/lexical.json` pins tokenization, normalization, Porter edge cases and score values.

- Reference values come from [rouge-score 0.1.2](https://pypi.org/project/rouge-score/0.1.2/) (`RougeScorer.score(...).fmeasure`) and [NLTK 3.9.1](https://www.nltk.org/_modules/nltk/translate/bleu_score.html) (`sentence_bleu`, `SmoothingFunction().method1`).
- The quick-brown-fox ROUGE example and NLTK's two guide-to-action hypotheses are included.
- [DeepEval's helpers](https://github.com/confident-ai/deepeval/blob/93b4b3063a0b5ab043b46375e591cfcf9ed0d43f/deepeval/scorer/scorer.py) define the membership comparison.
- BLEU deliberately pins whitespace tokenization and smoothing rather than DeepEval's NLTK `word_tokenize` and unsmoothed default.
- Membership deliberately uses ECMAScript whitespace, ASCII-only case folding and fixed ASCII article-word boundaries instead of Python's runtime Unicode rules.

## Trajectory scoring

`toolPolicy` / `tool_policy` restricts allowed and forbidden names, call count, repeated identical calls and loops.

- It requires an active restriction and returns a binary score, version `1`.
- Repeated calls have the same name and arguments. Object key order does not matter. Lone surrogates in recorded strings compare as their JSON escapes, distinct from literal backslashes. Missing arguments differ from explicit `null`.
- Failed calls count.
- Use the `toolCalls` / `tool_calls` scorer for required calls and their order.
- A missing or empty span list is misuse, not evidence of zero calls. A non-empty list without tool operations proves zero recorded calls.
- A tool operation without a valid name (absent, empty or not a string) is misuse.

`toolCalls` / `tool_calls` uses only recorded `execute_tool` calls when any exist. Otherwise it uses the `output` picker, or the task output if it is a list. If spans were recorded but the selected value is not a list, the scorer compares against an empty call list. Without a tool span the scorer trusts the output, so record `execute_tool` spans or use `toolPolicy` / `tool_policy` when the agent must prove its calls ran.

The scorer refuses a recorded tool operation without a valid name as misuse, even when the output has valid calls. A call that the task returns without a valid name fails the score.

The `toolCalls` match modes are `argsMatch` and `resultsMatch` (`args_match` and `results_match` in Python). A call's data fields remain `args` and `result`. The default argument mode is `equal`; the default result mode is `ignore`.

For `exact`, the lists must match in place; for `inOrder` / `in_order`, the expected calls must be a subsequence.

- Both check success in one scan.
- On mismatch, credit comes from the longest common subsequence, not the matching prefix.
- Divide by the longer list for `exact` (two empty lists pass with value 1) or the expected list length for `inOrder`.
- `any` counts the best assignment of distinct actual calls to the expected calls.
- The reason still names the first mismatch.

Each list slot must hold a call. `toolCalls` / `tool_calls` and `conversationToolCalls` / `conversation_tool_calls` require non-empty string names on both sides and compare them exactly. A whitespace-only name matches only the same string.

- Compared arguments must be an object after JSON conversion, including any nested JSON hooks.
- `inOrder` and `any` require a non-empty reference.
- Each list accepts up to 2,000 calls, or 256 for `any`.

TypeScript rejects an invalid reported length before reading a call slot. In Python the call limit also applies to the entries actually consumed; a shortened reported length cannot bypass it. Infrastructure exceptions while reading nested arguments or results remain infrastructure errors, on either side.

TypeScript accepts a compared `result` on the call or its prototype, including a getter.

- Python reads the call's mapping entry through `call["result"]`.
- A `KeyError` that is not an infrastructure error means the result is absent.
- Both read the result once per call and never read it in `ignore` mode.
- Null is a JSON result and differs from an absent result.
- An infrastructure error from a result read keeps its class.
- During a trial it ends the trial in `error`, whether the call comes from the reference or the output.
- The scorer checks a fixed reference at creation, before any trial.
- `fixtures/tool-results.json` tests the TypeScript getter with `tsClassResult` and pins both languages' read-error outcomes with `resultReadErrors`.

### Loops

`maxConsecutive` / `max_consecutive` requires a finite integer of 1 or more; Python accepts an integral float.

- Unset means unlimited and adds no restriction.
- At `2`, `A, B, A, B` passes; a third adjacent block fails.
- Model spans do not interrupt the block.

- **Identity.** Calls are the same by the rule for repeated calls: the same name and canonical JSON arguments, with no regard to status, so a failed retry counts. Missing arguments differ from `null` and `{}`. Model spans between tool calls do not break a run; only tool calls are read.
- **Not a loop.** The repeats must be adjacent: `A, x1, A, x2, A` passes, as does `A, B, A, B, A` at `2` (two full blocks and a part). A block of `p` calls repeats `maxConsecutive + 1` times only when the last `(maxConsecutive + 1) * p` calls are one block repeated.
- **Order of checks.** The allowlist runs first, then the call limit over the whole list; then, call by call, a forbidden name, a repeated call (`allowRepeated: false`) and a loop, and the first violation decides. A loop is found at the first call that completes `maxConsecutive + 1` occurrences of a block; of the blocks that end at that call, the shortest is reported.
- **Reason.** For a block of one call: `calls <first>-<last> repeat tool "<name>" with identical arguments <maxConsecutive + 1> times in a row (maximum <maxConsecutive>)`. For a longer block the reason names its first occurrence instead of the tool: `calls <first>-<last> repeat the block of calls <first>-<end of the first occurrence> with identical arguments ...`, with the same ending. Numbers are 1-based positions among the tool calls, and the range runs from the first call of the first occurrence to the last call of the last. The dash is an ASCII hyphen.
- **Cost.** One counter per block length, up to `calls / (maxConsecutive + 1)`, is updated for each call: at most 374,750 updates for the 1,000 spans of a trial at `maxConsecutive: 1`.
- **Out of scope for this option.** Identity that includes tool results. Output stagnation and span-name cycles are `loopCheck` / `loop_check`, below. For polling, leave `maxConsecutive` unset or raise it.

## Stagnant outputs and span-name cycles

`loopCheck` / `loop_check` fails a recorded trace for stagnant consecutive model outputs, a span name that repeats along its ancestor chain, or both.

- The score is pass or fail, version `1`.
- There is no weighted score: DeepEval weights repeated tool calls, stagnant outputs and span cycles, and the repeated-call check stays on `toolPolicy`.
- At least one of `maxStagnant` / `max_stagnant` and `maxRecursion` / `max_recursion` is required.
- Each is a finite integer of 1 or more; Python also accepts an integral float.
- `0`, `1.5`, a boolean, a string and `NaN` or infinity are refused when the scorer is created.
- Missing or empty spans are misuse.
- The task output is not evidence.

- **Stagnant outputs.** The check reads `chat` and `generate_content` spans in record order. A tool span between them does not break the run. Text comes from `gen_ai.output.messages`: text parts of one message are concatenated, a message with no text part uses a string `content`, and messages are joined with newlines. A model call with no textual output ends the current text run. That is an absent attribute, or messages with no text part and no string `content`. It is not empty text, so it does not itself repeat. A recorded empty string stays in the run and is not the same as an absent attribute. A malformed message or part is misuse. A run fails when it is longer than `maxStagnant`. Two outputs match when they are identical, or identical after normalization: trim ECMAScript whitespace (U+FEFF included; U+0085 and U+001C–U+001F kept), lowercase, and collapse that same whitespace to one space. The first failing run is reported. The reason names the 1-based model-call positions and their span ids. A call without text ends the run, so it is not inside that range. The pass reason still counts every model call.
- **Ancestor names.** A span fails when its own name occurs more than `maxRecursion` times from itself to the root. Siblings do not count. Missing parents, duplicate IDs and cycles are misuse. Count names in one traversal, then materialize the first violating span's chain in record order or the longest passing chain. The reason names the span, name, count and ancestor IDs.
- **Order and data.** Stagnation is decided first. `data.stagnant` and `data.recursion` are present for each enabled check, including a check that passed. Each finding has `pass`, `limit`, `count` and `spanIds`. `stagnant.identical` is true when the reported run matches before normalization. `recursion` also has `name` and `spanId`.

All message parts, including non-text parts, need a non-empty string `type`. A valid `tool_call` part can mark a call without text. `fixtures/loop-check.json` (version `1`) pins both checks, normalization, malformed evidence and check order.

`trajectoryJudge` / `trajectory_judge` sends the ordered span transcript through `trajectory.v1` by default.

- An explicit verdict `template` can replace it; templates with context or metrics are rejected.
- The transcript includes span names, ids, parents, status and selected GenAI model, message and tool attributes, but not timing or unrelated attributes.
- The judge rejects missing or empty spans before a model call.
- Its input and reference defaults, reply parsing, error classification and usage attribution match the rubric judge.
- Order alone does not prove that a model used a tool result.

The transcript keeps only these span attributes:

- `gen_ai.operation.name`
- `gen_ai.request.model`
- `gen_ai.response.model`
- `gen_ai.system_instructions`
- `gen_ai.input.messages`
- `gen_ai.output.messages`
- `gen_ai.tool.name`
- `gen_ai.tool.call.id`
- `gen_ai.tool.call.arguments`
- `gen_ai.tool.call.result`

## Conversation tool calls

`conversationToolCalls` / `conversation_tool_calls` (name `conversation-tool-calls`, version `1`) checks expected calls against the `toolCalls` of assistant turns in the ordered [conversation](conversation.md). The `output` picker defaults to the task output. The scorer does not read spans, user or assistant text, tool menus or retrieval snapshots.

- Each expected call has `name`, optional `args`, optional `result` and an optional `turn`. `turn` is a non-negative safe integer: a zero-based index in the full `turns` list, including user and tool turns. Python accepts integral floats. Omitting `turn` leaves the call unpinned.
- The scorer makes one check for each pinned turn, in transcript order. It makes one more check if there are unpinned expectations. That check pools the calls of all unpinned assistant turns, in transcript order. A pinned turn does not supply calls to the pool, even ones its check did not match. This follows [DeepEval's documentation](https://deepeval.com/docs/metrics-conversation-tool-correctness), not the [implementation that reuses unmatched calls from pinned turns](https://github.com/confident-ai/deepeval/blob/main/deepeval/metrics/conversation_tool_correctness/conversation_tool_correctness.py).
- Each check uses the `toolCalls` matcher: `order` is `any` (default), `inOrder` / `in_order`, or `exact`. The first two divide the number of matched calls by the expected count and allow extra calls. `exact` divides ordered credit by the longer list. Calls match at most once in a check. The reference and the transcript can each hold up to 256 calls for `any` or 2,000 for the other orders, across all turns.
- `argsMatch` / `args_match` uses `ignore` (default), `equal`, or `subset`. Compare expected `args` with recorded `arguments` as JSON objects. Omitted arguments are equivalent to an empty object. `subset` allows extra object keys at any depth.
- `resultsMatch` / `results_match` defaults to `ignore`. With `equal` or `subset`, each expectation needs a `result`, and the last tool turn with the call's ID supplies its `content` string. Do not parse that string as JSON. A missing result or last status of `error` cannot match. When the reason shows a failed result, it says `tool turn N result is an error`, with the zero-based index of the result. Call IDs and tool result fields are read only when comparing results; in that mode call IDs must be unique and each tool turn must refer to an earlier call.
- Add the check values left to right in check order and divide by the number of checks. Keep the unrounded binary64 mean as the value. Pass when it is at least `threshold - 1e-12`, as for the [mean score check](usage-and-rates.md#mean-score-check). `threshold` is finite, from 0 to 1, and defaults to 0.5. The reason names the first imperfect check and the matcher's first difference.

The scorer checks expectations first. Empty expectations and invalid `turn` values are refused at creation for fixed expectations, or as misuse for case and picked expectations. An out-of-range pin or a pin on a non-assistant turn is misuse.

Select and validate the transcript before matching. A transcript needs a non-empty `turns` list, recognized roles and at least one assistant turn. Each assistant turn needs a preceding user turn. Only assistant turns may supply `toolCalls`. Missing or malformed selected evidence and ordinary errors in the `output` picker are misuse. The error names the case and, for a malformed turn or call, its turn index. An unmatched call on valid evidence gets no credit. A skip from the picker keeps its reason. Infrastructure errors keep their class.

`fixtures/conversation-tool-calls.json` pins both languages' checks, thresholds, selection and refusals.

## Fixtures

- `scorer-sequences.json`: array comparisons in TypeScript and the equivalent list/tuple comparisons in Python.
- `scorer-booleans.json`: case and trim option type checks and opposite true/false controls.
- `scorer-strings.json`: shared `exact(trim=True)` boundaries. Both languages trim ECMAScript whitespace, including U+FEFF but not U+0085 or U+001C.
- `scorers.json`: reference selection, exact atoms and read order, schema issue paths, doubles, lowercase, threshold reasons and tool-call limits.
- `numeric-relative.json`: relative tolerance, scale-free values and finite-double overflow in both languages.
- `list-match.json`: optimal assignment, deterministic ties, duplicates, empty lists and default edit similarity.
- `json-similarity.json`: nested averages, atomic similarities and mismatch paths.
- `loop-check.json` (version `1`): stagnant model outputs and span-name cycles for `loopCheck` / `loop_check`. See [Stagnant outputs and span-name cycles](#stagnant-outputs-and-span-name-cycles).
- `tool-results.json` (version `1`): argument and result comparison, invalid evidence, read errors, dense lists and materialized object arguments.
- `trajectory-policy.json` (version `1`): allowed and forbidden tools, conflicting policies, call-count limits, repeated identical calls, loops (blocks of 1 to 4 calls, the limit and one call past it, failed retries, model spans between calls, `null` and missing arguments, interleaved repeats that pass, check order, and invalid limits) and missing evidence for `toolPolicy` / `tool_policy`. A row with `generate` has no `spans`: its `count` tool spans are named `lookup`, with ids `call-<i>` and the arguments `{ "n": <i> }` (`i` from 0), except that with `period` the argument is `i % period`, and with `repeatLast` the last call takes the argument of the one before it. Rows at 1,000 spans (the span cap) pin the longest block that fits twice and the blocks that cannot fit.
