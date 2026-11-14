# Scorers

Shared scorer values, verdicts and reasons for both languages, and the scorers that read agent spans.

## Trajectory scoring

Required calls and their order use the existing `toolCalls` / `tool_calls` scorer. `toolPolicy` / `tool_policy` adds forbidden names, a maximum call count and a ban on repeated identical calls. It requires an active restriction. Repeated calls have the same name and canonical JSON arguments; missing arguments differ from explicit `null`. Failed tool calls still count.

A missing span list is a misuse error, not evidence of zero tool calls. A non-empty list with no tool operations does prove zero recorded calls. A tool operation without a valid name is invalid evidence. The policy returns a binary score; version `1`.

`trajectoryJudge` / `trajectory_judge` sends the ordered span transcript through `trajectory.v1` by default. An explicit verdict `template` can replace it; a template with context is rejected because this judge has no context picker, and a metric template is rejected because `metricJudge` reads it. The transcript includes span names, ids, parents, status and selected GenAI model/message/tool attributes, not timing or unrelated attributes. It rejects missing spans before a model call. Input and reference defaults, strict reply parsing, error classification and usage attribution match the rubric judge. Order alone does not prove that a model used a tool result.

## Fixtures

- `scorer-strings.json`: shared `exact(trim=True)` boundaries. Both languages trim ECMAScript whitespace, including U+FEFF but not U+0085 or U+001C.
- `scorers.json`: shared scorer values, verdicts, reasons, null references, double rounding and string-value normalization. `toolCallLimits` gives the most calls in each list of `toolCalls` / `tool_calls` for an order and its options (2000, and 256 for the order `any`, whose search for an assignment grows with the cube of the lists) and the message for one call more. The parity runner also generates scorer inputs and YAML/TOML source text. `exact` compares iteratively and refuses more than 500 container levels. A `schema` validator result is read by its shape, not its class: it needs `issues` or `value`, and issues that are not null are an array of objects with a string `message`; any other result is misuse.
- `tool-results.json`: result equality and recursive object subsets for `toolCalls` / `tool_calls`, independent argument modes, all call orders, required expected results, absent and null results, failed spans, and unparsed strings. Both scorer test suites read its verdicts and invalid options. Expected calls are checked before output, so a dataset mistake stays `error` when output is also invalid. Mixed-fault rows use `1e400` for a non-JSON result (read as infinity) and `outcome` for the trial outcome.
- `trajectory-policy.json`: allowed and forbidden tools, conflicting policies, call-count limits, repeated identical calls, and missing evidence for `toolPolicy` / `tool_policy`.
