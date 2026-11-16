# Scorers

Shared scorer values, verdicts and reasons for both languages, and the scorers that read agent spans.

## Trajectory scoring

`toolPolicy` / `tool_policy` restricts allowed and forbidden names, call count and repeated identical calls. It requires an active restriction and returns a binary score, version `2`. Repeated calls have the same name and canonical JSON arguments; missing arguments differ from explicit `null`. Failed calls count. Use the `toolCalls` / `tool_calls` scorer for required calls and their order.

A missing or empty span list is misuse, not evidence of zero calls. A non-empty list without tool operations proves zero recorded calls. A tool operation without a valid name is invalid evidence.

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

- `scorer-strings.json`: shared `exact(trim=True)` boundaries. Both languages trim ECMAScript whitespace, including U+FEFF but not U+0085 or U+001C.
- `scorers.json`: shared scorer values, verdicts, reasons, null references, double rounding and string-value normalization. `toolCallLimits` gives the most calls in each list of `toolCalls` / `tool_calls` for an order and its options (2000, and 256 for the order `any`, whose search for an assignment grows with the cube of the lists) and the message for one call more. The parity runner also generates scorer inputs and YAML/TOML source text. `exact` compares iteratively and refuses more than 500 container levels. A `schema` validator result is read by its shape, not its class: it needs `issues` or `value`, and issues that are not null are an array of objects with a string `message`; any other result is misuse.
- `tool-results.json`: result equality and recursive object subsets for `toolCalls` / `tool_calls`, independent argument modes, all call orders, required expected results, absent and null results, failed spans, and unparsed strings. Both scorer test suites read its verdicts and invalid options. Expected calls are checked before output, so a dataset mistake stays `error` when output is also invalid. Mixed-fault rows use `1e400` for a non-JSON result (read as infinity) and `outcome` for the trial outcome.
- `trajectory-policy.json`: allowed and forbidden tools, conflicting policies, call-count limits, repeated identical calls, and missing evidence for `toolPolicy` / `tool_policy`.
