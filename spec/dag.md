# Decision-graph judges

`dagJudge` (`dag_judge`) executes one selected path through a graph. `conversationDagJudge` (`conversation_dag_judge`) uses the same graph on a selected conversation window. These are scorers, so `calibrate` accepts them.

## Graph

`graph` is a nonempty ordered array of nodes in TypeScript, or a non-text `collections.abc.Sequence` in Python. Every node has a unique nonblank `id` and a `kind`:

- `task`: `question` is a nonblank instruction and `next` is a node ID. One model call returns exactly `{ "reason": string, "text": string }`. The text is available to each later node on the selected path.
- `judgment`: `question` is nonblank and `edges` maps each possible answer to a node ID. Without `labels`, the reply is exactly `{ "reason": string, "pass": boolean }`; edges are `"true"` and `"false"`. With `labels`, the reply is exactly `{ "reason": string, "label": string }`; labels are at least two distinct nonblank text labels, in order. An explicit null label list is invalid. Every label has exactly one edge, with no other edges.
- `verdict`: exactly one of `score` (a finite number from 0 to 1) or `scorer` (another trialkit scorer). Both keys are invalid even when one value is null. A delegated scorer gets the original case, task output, trial context and recorded spans. Its value and pass rule are preserved. Its data is recorded under `data.delegated`; it cannot replace the graph's identity. Change its version when its behavior changes.

Creation rejects unknown options and node keys, dangling edges, multiple or absent roots, cycles, unreachable nodes, more than 128 nodes, or a path longer than 32 nodes (including the root and verdict). Validation is iterative. A shared child is valid. Node order does not change the graph hash. The judge snapshots the graph, labels, edges and delegated scorer identity when it is made.

## Calls and evidence

A task uses `generation-templates/dag-task.v1.json`. Judgments use `judge-templates/dag-verdict.v1.json` or `dag-choice.v1.json`. They keep the question separate from untrusted evidence. Every call sees the selected input, output and reference, and the preceding path entries with their answers and concise evidence summaries. No unselected node is called. The schemas are strict structured-output schemas. The reply reader also rejects missing, extra and mistyped fields and labels outside the closed set. It uses the shared JSON and whitespace rules, including one surrounding `json` fence.

`input` and `output` pickers default to the case input and task output. Strings stay text; other non-null values become canonical JSON. A missing or unrenderable value is misuse. `expected` is an optional fixed string or reference picker; by default only a string case reference is sent. Other expected values are not sent. A picker that returns a non-string or no value is misuse; a picker that throws remains a quality failure.

The options are `model` and `graph` (required), `name` (default `dag`), `input`, `output`, `expected`, `temperature` (unset), and `threshold` (default 0.5, finite from 0 to 1). A fixed verdict passes at `score >= threshold`. A delegate keeps its own pass rule. `model` is always an injected `ModelClient`; no provider is selected by the package. A future optional `decisions?: DecisionClient` can answer judgment nodes with `yesNo` or `choice` questions. The explicit `question`, ordered `labels` and answer-keyed `edges` remain unchanged. This release does not accept a `decisions` option or invent probabilities from text replies.

A model call failure or an unreadable reply is an infrastructure error, never a quality verdict. Model-provided task text, labels and reasons must not contain a lone surrogate: an unusable string is rejected before the next node and ends the trial in `error`. Usage counts before reply parsing. Aborting prevents the next node or delegate from starting. TypeScript forwards the trial signal to each call; Python propagates cancellation.

## Conversation form

`conversationDagJudge` has the same options except `output`. Its `conversation` picker defaults to the task output. It validates the whole conversation before selection. `window` has optional 1-based inclusive `start` and `end` positions; defaults are 1 and the conversation length. Both positions must exist. A bad window or conversation is misuse before a call. Original turn numbers and IDs stay intact. By default both `input` and `output` contain only the selected window; the raw case input is not sent, even when it contains the full conversation. An explicit `input` picker receives the original case input and can select additional task context. That picker and the optional expected reference are extra evidence: callers must exclude outside-turn text from them when they need window isolation. The evidence rule is `conversation-window@2`. A delegated scorer still receives the original output, not a conversation projection.

## Result and identity

The scorer version is `dag@1`. `data.path` lists only visited nodes, in execution order, with `id`, `kind`, `question`, `answer` and `reason`. A verdict's question is its node ID, its answer is its numeric value and its reason is the fixed-score summary or the delegate's reason. The last judgment label is also `data.label` when one exists. `data.window` records the selected start, end and turn IDs for the conversation form. The reason of a fixed verdict lists the visited questions, answers and reasons. A delegate's reason stays unchanged.

`data.judge` uses the existing calibration identity fields: `template: "dag@1"`, client `model`, `promptSource: "built-in"`, `promptHash` and `settingsHash`. It also records `graphHash`, all three template IDs and hashes, temperature, threshold, evidence rule and the fixed window. `graphHash` hashes canonical JSON of nodes sorted by ID, replacing a scorer with its name and version. `promptHash` covers the graph hash and the full templates (both messages and schemas), independent of the selected path. `settingsHash` covers the graph hash, template hashes, temperature, threshold, evidence rule and fixed window. Different paths through the same judge calibrate together; a changed graph, template, delegate version or setting does not.

`fixtures/dag.json` pins graph branches, task context, strict replies and invalid graphs in both languages. Each branch has its own output. The fake models select their replies from the output that the prompt actually shows, and both suites assert that text. The suites also test delegation, abort, usage, calibration, graph snapshots and conversation windows with fake clients. No test makes a paid call.
