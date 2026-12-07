# MCP evidence

The judge packages use SDK-free JSON evidence for Model Context Protocol (MCP) tools, resources and prompts.

- The app supplies the offered capabilities.
- A call name alone never establishes a capability.
- No helper connects to a server or imports an MCP SDK.

## Shape and validation

The `mcp` metric evidence field is `{ servers, calls }`. Both arrays are required; empty arrays are valid. Array order is preserved.

- A server is `{ name, tools, resources, prompts }`. `name` is a nonblank identity, unique across servers. Each list is required. A tool is `{ name, description, inputSchema }`, with a nonblank name, string description and JSON-object schema. A resource is `{ uri, description }`, with a nonblank URI and string description. A prompt is `{ name, description, arguments }`; each argument is `{ name, description, required }`, with a nonblank name, string description and boolean `required`. Names, resource URIs and prompt argument names are unique within their respective lists on one server. The same primitive name on different servers is valid.
- A call is `{ id, server, kind, name, arguments, result, error }`, optionally with `turnId`. `id`, `server` and `name` are nonblank strings. Call IDs are unique. `kind` is `tool`, `resource` or `prompt`. A resource's name is its URI. `arguments` is a JSON object; `result` is any JSON value, including explicit `null`; `error` is a boolean. Missing results are misuse, not successful calls. `turnId`, when present, is nonblank.
- Unknown keys in these objects are misuse. Arguments, results and schemas follow the [plain-data rule](metric-evidence.md#plain-data). The complete value is at most 64 container levels (root is level 1) and 65,536 UTF-8 bytes of canonical JSON. Limits include all calls, also calls after a target. No truncation occurs.
- The reader checks depth and counts canonical UTF-8 bytes while it copies. It stops reading once a limit is exceeded. A shared container is read once, but each occurrence counts toward the byte limit. Shape checks and call selection use the snapshot. Each helper result and decision request gets its own copies of the selected objects and arrays. Counting bytes does not change snapshot values. Text uses [canonical JSON number spelling](values.md#values-that-are-not-json); Python helpers and custom decision clients keep accepted integers as received.
- With a `conversation`, every call needs `turnId`, which must name an assistant turn. Calls are ordered by that turn's position, then by their given order within the turn. The helper never infers placement from timestamps or text. A target keeps calls through the target turn, including results of its calls, and removes later calls. The whole value is validated before this selection. Without a target every call is shown.
- The menu is the offered capability snapshot for this evidence, not a discovery log. It must apply throughout the assessed conversation. For changing menus, score each assistant turn separately with its applicable menu and the conversation prefix; do not combine snapshots. A structurally valid call to an unknown server or primitive remains evidence: the use judge fails it rather than treating it as infrastructure error.

`mcp` is a separate field because `tools` cannot represent server identity, resources, prompt parameters, results or turn placement, and `spans` shows only its selected GenAI attributes. No other evidence field changes its meaning.

A bad field gives the [metric evidence](metric-evidence.md) misuse pattern with place `evidence.mcp` and rule `valid MCP evidence: <reason>`.

- Helpers give a misuse `TypeError`: `<function>: <reason>`.
- The error adds `, got <value>` for a value it could check without rereading the input.
- No model is called for misuse.
- An inappropriate action is a quality failure; a failed judge model call is an infrastructure error.

## Projection helpers

`mcpEvidence(servers, calls)` / `mcp_evidence(servers, calls)` validate app-supplied arrays and return a detached JSON snapshot. Each occurrence of an object or array is independent, even when the input uses the same object more than once. Python accepts lists or tuples and returns lists and wire keys in camelCase.

If a tool menu came from one server, use the `tools` of its [projected decision](conversation.md#conversation-projection) as the `tools` of that server. MCP validation still checks the menu.

`mcpEvidenceOf(spans, servers, values?)` / `mcp_evidence_of(spans, servers, values=None)` project recorded trialkit `Span` values in record order, then use the same validator. In Python, pass lists or tuples for `spans` and `servers` and a `dict` for `values`. `values` maps a span ID to an object with any of `server`, `name`, `arguments`, `result`, `error` and `turnId`. A supplied member replaces the corresponding derived member; `null` is a value, not a fallback. Unknown override keys, unknown span IDs, overrides of ignored spans and non-object entries are misuse. With no overrides, the default is empty. Call `id` is the span ID. The helper accepts an empty span list to represent no calls.
Spans, the menu and overrides use the same [plain-data rule](metric-evidence.md#plain-data). The reader copies spans in index order and checks the span count, depth and byte limits during the copy. It checks the owned list with the [core span validator](agent-spans.md).

The override mapping and the projected MCP value each have the 64-level and 65,536-byte limits. The projected size includes the menu, call delimiters and every call occurrence. The reader checks a projected call against the remaining budget before requesting the next span.

An `arguments` override can be a JSON object or JSON text of an object for every primitive kind: tool, resource and prompt. Projection parses text after applying the overrides. Malformed text gives `call arguments must be JSON text of an object`; a parsed array, scalar or null gives `call arguments must be an object`. Result strings are not parsed. The `argumentOverrides` rows of `fixtures/mcp.json` pin accepted text, malformed text and non-object JSON for all three kinds in both languages.

The shared `fixtures/spans/invalid.json` rows name a `projectionProblem` when the copy refuses an input before it reaches the core validator. The raw span count and byte limits are 1,000 spans and 1,048,576 UTF-8 bytes. Each record has at most 498 container levels, because the event and its span array take the first two levels.

The core validator checks the whole span. Only these span fields and attributes contribute to the projection:

| Field or attribute           | Use                                                                                                                                                                   |
| ---------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `spanId`                     | Call ID and lookup key of app-supplied values.                                                                                                                        |
| `status`                     | Default `error`: true for `error`. A result object with `isError: true` also sets it.                                                                                 |
| `mcp.method.name`            | `tools/call`, `resources/read`, `prompts/get` select tool, resource, prompt respectively. Other methods, including discovery and notifications, are ignored.          |
| `gen_ai.operation.name`      | With no MCP method, `execute_tool` selects a tool only when `server.address` or an explicit `server` mapping identifies an MCP server. Other GenAI tools are ignored. |
| `server.address`             | Default server identity. It must match the app's menu identity; ports and session IDs are not inferred. Supply `server` when an address is not a unique identity.     |
| `gen_ai.tool.name`           | Tool name.                                                                                                                                                            |
| `mcp.resource.uri`           | Resource name and default arguments `{ "uri": <URI> }`.                                                                                                               |
| `gen_ai.tool.call.arguments` | Tool arguments, as a JSON object or JSON text of an object.                                                                                                           |
| `gen_ai.tool.call.result`    | Tool result, as captured; a string stays a string and is not parsed.                                                                                                  |

A prompt needs app-supplied `name`, `arguments` and `result`. A resource needs an app-supplied result. Missing required data is refused, never filled with an invented successful result. A malformed selected span is refused. No captured messages, span names, parent IDs, timings, other attributes or server discovery payloads enter the evidence. Import an OpenTelemetry span with core's `spansOf` / `spans_of` first; these helpers do not accept SDK objects. These attribute names follow the [OpenTelemetry MCP registry](https://opentelemetry.io/docs/specs/semconv/registry/attributes/mcp/) and [GenAI registry](https://opentelemetry.io/docs/specs/semconv/registry/attributes/gen-ai/); capture of arguments and results is instrumentation-dependent.

## Metrics and fixtures

All templates return one verdict and reason, not DeepEval's fractional average or share.

- `mcp-use@1` (`request`, `answer`, `mcp`): calls, argument meanings and skipped necessary calls fit the request and explicit offerings. An unnecessary or unavailable primitive fails. Justified no-call execution and a justified retry can pass. A call error alone does not make its selection inappropriate.
- `mcp-turn-use@1` (`conversation`, `target`, `mcp`): the same rule for the target assistant turn against its full preceding dialogue and earlier calls. Without a target, every assistant turn is assessed against its own prefix. Later results cannot justify an earlier decision. To retain a verdict per turn, apply it once for every assistant ID, including turns with no calls; take an average of those boolean verdicts in app code only if required.
- `mcp-task-completion@1` (`conversation`, `mcp`): every active user task has visible proof in calls and their results or in the delivered conversational output. Partial results, unsupported external-effect claims and unresolved errors fail; a recovered error can pass. Corrections replace affected tasks; explicit cancellation removes an obligation, but later execution of a cancelled task fails. A topic change alone cancels nothing.

`fixtures/mcp.json` pins valid evidence, span projection, turn placement, invalid shapes and labeled pass/fail examples.

- Both language tests read it, call only fake models, assert the selected prompt evidence and preserve strict reply and infrastructure-error behavior.
- `fixtures/judge-prompts/metric-recipes.json` pins the generated prompt bytes and hashes.
- `fixtures/metric-evidence.json` includes the field's valid and invalid rows.

`fixtures/metric-recipes/mcp-use.v1.json`, `mcp-turn-use.v1.json` and `mcp-task-completion.v1.json` each add 12 hand-labeled fictional cases for the calibration example. Each split has three passes and three failures. The [calibration contract](calibration.md#what-each-fixture-selects) defines their pickers and the boundary between smoke fixtures and accuracy measurement.
