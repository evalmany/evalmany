# Decision-graph judges

`dagJudge` (`dag_judge`) executes one selected path through a graph. `conversationDagJudge` (`conversation_dag_judge`) uses the same graph on a selected conversation window. These are scorers, so `calibrate` accepts them.

## Graph

`graph` is a nonempty ordered array of nodes in TypeScript, or a non-text `collections.abc.Sequence` in Python. Every node has a unique nonblank `id` and a `kind`:

- `task`: `question` is a nonblank instruction and `next` is a node ID. One model call returns exactly `{ "reason": string, "text": string }`. The text is available to each later node on the selected path.
- `judgment`: `question` is nonblank and `edges` maps each possible answer to a node ID. Without `labels`, the reply is exactly `{ "reason": string, "pass": boolean }`; edges are `"true"` and `"false"`. With `labels`, the reply is exactly `{ "reason": string, "label": string }`; labels are at least two distinct nonblank text labels, in order. An explicit null label list is invalid. Every label has exactly one edge, with no other edges.
- `verdict`: exactly one of `score` (a finite number from 0 to 1) or `scorer` (another trialkit scorer). Both keys are invalid even when one value is null. A delegated scorer gets the original case, task output, trial context and recorded spans. Its value and pass rule are preserved, including a class result with prototype getters. Read each score field once. Its data is recorded under `data.delegated`; it cannot replace the graph's identity. Change its version when its behavior changes.

Creation rejects unknown options and node keys, dangling edges, multiple or absent roots, cycles, unreachable nodes, more than 128 nodes, or a path longer than 32 nodes (including the root and verdict).

- Validation is iterative.
- A shared child is valid.
- Node order does not change the graph hash.
- The judge snapshots the graph, labels, edges and delegated scorer identity when it is made.

## Calls and evidence

A task uses `generation-templates/dag-task.v1.json`.

- Without `decisions`, judgments use `judge-templates/dag-verdict.v1.json` or `dag-choice.v1.json`.
- They keep the question separate from untrusted evidence.
- Every call sees the selected input, output and reference, and the preceding path entries with their answers and concise evidence summaries.
- No unselected node is called.
- The model schemas are strict structured-output schemas.
- The reply reader also rejects missing, extra and mistyped fields and labels outside the closed set.
- It uses the shared JSON and whitespace rules, including one surrounding `json` fence.

`input` and `output` pickers default to the case input and task output.

- Strings stay text; other non-null values become canonical JSON.
- A missing or unrenderable value is misuse.
- `expected` is an optional fixed string or reference picker; by default only a string case reference is sent.
- Other expected values are not sent.
- A picker that returns a non-string or no value is misuse; a picker that throws remains a quality failure.

Free-text leaves, including lone surrogates, are escaped as JSON strings when forming DAG context. Structured defaults still pass canonical validation before becoming text; serialization misuse cannot count as a quality failure. `fixtures/dag-free-text.json` pins each free-text slot in both languages.

The options are `graph` (required), injected `model` and `decisions` clients, `name` (default `dag`), `input`, `output`, `expected`, `temperature` (unset), and `threshold` (default 0.5, finite from 0 to 1).

- A fixed verdict passes at `score >= threshold`.
- A delegate keeps its own pass rule.
- Without `decisions`, `model` is required and behavior is unchanged.
- With `decisions`, creation requires `model` if any graph node is a task, even on an unselected branch.
- A graph with only judgment and verdict nodes can use `decisions` alone.
- No provider is selected by the package.

`temperature` is model-only. A specified value, including `0`, requires a `model` client at creation. Only model calls receive it; decision requests never use it.

`decisions` answers judgment nodes through the [decision port](decisions.md), one request per visited judgment.

- Each question has the node ID as its `name` and the node question as its `text`.
- A binary node asks `yesNo` and follows `"true"` when P(yes) is at least 0.5, including the tie.
- A label node asks `choice` with `options` in the node's declared label order.
- It follows the label with the greatest probability; a tie selects the first label in that order, not reply-key or lexical order.
- State is the JSON object of the same evidence that a model judgment sees: `{ input, output, expected, path }`.
- Path includes preceding task outputs and judgment probabilities.
- Each request receives its own JSON snapshot.

An already-aborted node makes no provider call.

- TypeScript propagates the signal's abort reason; Python propagates task cancellation.
- This is cancellation, not a model-call failure.
- When a TypeScript model replies after abort, the graph first checks the envelope and usage.
- A malformed envelope or invalid usage is an infrastructure error.
- Otherwise, the graph records any reported usage and propagates the signal's reason without reading `json`.

A model or decision call failure or an unreadable reply is an infrastructure error, never a quality verdict.

- Decisions use the same reply and usage validator as `decisionJudge`: every question must be answered exactly once, probabilities must be finite and in [0, 1], label distributions must match the closed set and sum to 1 within 0.000001, and supplied confidence must be valid.
- Model-provided task text, labels and reasons must not contain a lone surrogate.
- An unusable string is rejected before the next node and ends the trial in `error`.
- Valid usage counts before checking the answer payload and on a metered refusal.
- Invalid usage is an infrastructure error.
- Aborting prevents the next node or delegate from starting.
- TypeScript forwards the trial signal to each call; Python propagates cancellation.

## Conversation form

- `conversationDagJudge` has the same options except `output`.
- Its `conversation` picker defaults to the task output.
- It validates the whole conversation before selection.
- `window` has optional 1-based inclusive `start` and `end` positions; defaults are 1 and the conversation length.
- Both positions must exist.
- A bad window or conversation is misuse before a call.
- Original turn numbers and IDs stay intact.
- By default both `input` and `output` contain only the selected window; the raw case input is not sent, even when it contains the full conversation.
- An explicit `input` picker receives the original case input and can select additional task context.
- That picker and the optional expected reference are extra evidence: callers must exclude outside-turn text from them when they need window isolation.
- The evidence rule is `conversation-window@2`.
- A delegated scorer still receives the original output, not a conversation projection.

Complete-conversation validation includes hidden menus, retrieval snapshots and span IDs.

- After wire-format checks, apply canonical JSON constraints to the whole value: finite numbers, valid strings, no cycles and the shared depth limit.
- Hidden fields remain excluded from prompts.
- `fixtures/conversation-json.json` supplies identical invalid displayed/hidden cases in both languages.

## Result and identity

- The scorer version is `dag@2:reply2` when the graph can call a text model, or `dag@2` otherwise.
- `data.path` lists only visited nodes, in execution order, with `id`, `kind`, `question`, `answer` and `reason`.
- A decision judgment adds `probabilities` and `confidence`; its reason is `"Decision answer."`, not generated reasoning.
- Binary probabilities are `{ yes: p, no: 1-p }` and confidence is `abs(2*p - 1)`.
- Label probabilities keep every label; confidence is the provider confidence if supplied, else `abs(2*max(probabilities) - 1)`.
- Task and verdict entries do not acquire those fields.
- A verdict's question is its node ID, its answer is its numeric value and its reason is the fixed-score summary or the delegate's reason.
- The last judgment label is also `data.label` when one exists.
- `data.window` records the selected start, end and turn IDs for the conversation form.
- The reason of a fixed verdict lists the visited questions, answers and reasons.
- A delegate's reason stays unchanged.

`data.judge` uses the existing calibration identity fields: `template: "dag@2"`, client `model`, `promptSource: "built-in"`, `promptHash` and `settingsHash`.

- It also records `graphHash`, all three template IDs and hashes, temperature, threshold, evidence rule and the fixed window.
- With `decisions`, its client ID is also recorded as `decisions` and included in the settings; `model` uses the model client ID when supplied, otherwise the decision client ID.
- The record also has `decisionReplyModels`: one `{ node, model }` per visited decision judgment, sorted by node ID in UTF-16 order, or an empty array when none was visited.
- Its `settingsHash` hashes the base settings hash and this array, so calibration detects a changed reply model at any node, including models swapped between nodes on the same path.
- Different paths calibrate together only when their visited decision-node and reply-model pairs match.
- Without `decisions`, identity fields and hashes are unchanged.
- `graphHash` hashes canonical JSON of nodes sorted by ID, replacing a scorer with its name and version.
- `promptHash` covers the graph hash and the full templates (both messages and schemas), independent of the selected path.
- The base settings hash covers the graph hash, template hashes, temperature, threshold, evidence rule and fixed window.

The execution window is private. Returned identities cannot change it or cached template descriptors; each nested descriptor is immutable or detached from future calls.

Tool-decision evidence assigns a span to one assistant decision using the complete span-ID set of that decision and all of its tool results. Two results of different decisions cannot share an ID; repeated references within one decision remain valid. `fixtures/conversation-projection.json` includes a result/result collision.

Ownership validation grows linearly with conversation turns, calls and mapped span IDs. Decisions retain their existing validation order and diagnostics; materialized dialogue prefixes can still require quadratic output.

`fixtures/dag.json` pins graph branches, task context, strict replies, invalid graphs and decision paths in both languages.

- Decision rows pin binary and label choices, ties, probabilities, confidence and unchanged text-model identity hashes.
- Each text-model branch has its own output.
- The fake clients select their replies from the evidence the request actually shows, and both suites assert that evidence.
- The suites also test delegation, abort, usage, calibration, graph snapshots and conversation windows with fake clients.
- No test makes a paid call.
