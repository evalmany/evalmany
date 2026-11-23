# Scorers

Shared scorer values, verdicts and reasons for both languages, and the scorers that read agent spans.

Python accepts tuples as array sequences only where a TypeScript scorer accepts arrays. In `exact`, a tuple and a list compare element by element, including at nested levels. Other non-JSON container kinds do not become arrays.

## Trajectory scoring

`toolPolicy` / `tool_policy` restricts allowed and forbidden names, call count, repeated identical calls and loops. It requires an active restriction and returns a binary score, version `3`. Repeated calls have the same name and canonical JSON arguments; missing arguments differ from explicit `null`. Failed calls count. Use the `toolCalls` / `tool_calls` scorer for required calls and their order.

A missing or empty span list is misuse, not evidence of zero calls. A non-empty list without tool operations proves zero recorded calls. A tool operation without a valid name (absent, empty or not a string) is invalid evidence, and both scorers treat it the same way: misuse, so the trial ends in `error`, not in `fail`. `toolCalls` / `tool_calls` checks the recorded names before it compares anything, whatever the output holds; a call that the task returns without a name is a bad answer, and the score fails.

The `toolCalls` match modes are `argsMatch` and `resultsMatch` (`args_match` and `results_match` in Python). A call's data fields remain `args` and `result`. The default argument mode is `equal`; the default result mode is `ignore`.

### Loops

`maxConsecutive` / `max_consecutive` is a finite integer of 1 or more (an integral float is accepted in Python); `0`, `1.5`, a boolean, a string and `NaN` or infinity are refused when the scorer is created. It is unset by default and counts as a restriction. A block of one or more consecutive tool calls that occurs more than `maxConsecutive` times in a row fails, whatever the block length, so `maxConsecutive: 2` fails `A, A, A` and `A, B, A, B, A, B`.

- **Identity.** Calls are the same by the rule for repeated calls: the same name and canonical JSON arguments, with no regard to status, so a failed retry counts. Missing arguments differ from `null` and `{}`. Model spans between tool calls do not break a run; only tool calls are read.
- **Not a loop.** The repeats must be adjacent: `A, x1, A, x2, A` passes, as does `A, B, A, B, A` at `2` (two full blocks and a part). A block of `p` calls repeats `maxConsecutive + 1` times only when the last `(maxConsecutive + 1) * p` calls are one block repeated.
- **Order of checks.** The allowlist runs first, then the call limit over the whole list; then, call by call, a forbidden name, a repeated call (`allowRepeated: false`) and a loop, and the first violation decides. A loop is found at the first call that completes `maxConsecutive + 1` occurrences of a block; of the blocks that end at that call, the shortest is reported.
- **Reason.** For a block of one call: `calls <first>-<last> repeat tool "<name>" with identical arguments <maxConsecutive + 1> times in a row (maximum <maxConsecutive>)`. For a longer block the reason names its first occurrence instead of the tool: `calls <first>-<last> repeat the block of calls <first>-<end of the first occurrence> with identical arguments ...`, with the same ending. Numbers are 1-based positions among the tool calls, and the range runs from the first call of the first occurrence to the last call of the last. The dash is an ASCII hyphen.
- **Cost.** One counter per block length, up to `calls / (maxConsecutive + 1)`, is updated for each call: at most 374,750 updates for the 1,000 spans of a trial at `maxConsecutive: 1`.
- **Out of scope.** Output stagnation, loops in the span tree, and identity that includes results. For polling, leave the option unset or raise it.

`trajectoryJudge` / `trajectory_judge` sends the ordered span transcript through `trajectory.v1` by default. An explicit verdict `template` can replace it; templates with context or metrics are rejected. The transcript includes span names, ids, parents, status and selected GenAI model, message and tool attributes, but not timing or unrelated attributes. The judge rejects missing or empty spans before a model call. Its input and reference defaults, reply parsing, error classification and usage attribution match the rubric judge. Order alone does not prove that a model used a tool result.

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

## Fixtures

- `scorer-sequences.json`: array comparisons in TypeScript and the equivalent list/tuple comparisons in Python.
- `scorer-strings.json`: shared `exact(trim=True)` boundaries. Both languages trim ECMAScript whitespace, including U+FEFF but not U+0085 or U+001C.
- `scorers.json`: shared scorer values, verdicts, reasons, null references, double rounding and string-value normalization. `toolCallLimits` gives the most calls in each list of `toolCalls` / `tool_calls` for an order and its options (2000, and 256 for the order `any`, whose search for an assignment grows with the cube of the lists) and the message for one call more. The parity runner also generates scorer inputs and YAML/TOML source text. `exact` compares iteratively and refuses more than 500 container levels. A `schema` validator result is read by its shape, not its class: it needs `issues` or `value`, and issues that are not null are an array of objects with a string `message`; any other result is misuse.
- `tool-results.json` (version `4`): result equality and recursive object subsets for `toolCalls` / `tool_calls`, independent argument modes, all call orders, required expected results, absent and null results, failed spans, and unparsed strings. Both scorer test suites read its verdicts and invalid options. Expected calls are checked before output, so a dataset mistake stays `error` when output is also invalid. Mixed-fault rows use `1e400` for a non-JSON result (read as infinity) and `outcome` for the trial outcome. `invalidEvidence` rows record a tool span with no name, an empty name or a name after a named call, while the task returns the expected calls: both suites expect misuse (the trial outcome `error`), the same class as the error rows of `trajectory-policy.json`. Version `3` failed the score for such a span, so the version changed to `4`; `toolPolicy` already raised misuse and stays at `3`.
- `trajectory-policy.json` (version `3`): allowed and forbidden tools, conflicting policies, call-count limits, repeated identical calls, loops (blocks of 1 to 4 calls, the limit and one call past it, failed retries, model spans between calls, `null` and missing arguments, interleaved repeats that pass, check order, and invalid limits) and missing evidence for `toolPolicy` / `tool_policy`. A row with `generate` has no `spans`: its `count` tool spans are named `lookup`, with ids `call-<i>` and the arguments `{ "n": <i> }` (`i` from 0), except that with `period` the argument is `i % period`, and with `repeatLast` the last call takes the argument of the one before it. Rows at 1,000 spans (the span cap) pin the longest block that fits twice and the blocks that cannot fit.
