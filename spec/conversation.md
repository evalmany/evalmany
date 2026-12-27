# Conversations

`Conversation` is the evidence of a conversation metric.

## Conversation evidence

`Conversation` is `{ turns: ConversationTurn[] }`. Each turn has a nonblank unique `id`, a `role` of `user`, `assistant` or `tool`, and string `content`. Array order is authoritative.

- An assistant turn is one decision, with optional `retrievedContexts` (ordered strings), `toolCalls` (`{ id, name, arguments }`, where `arguments` is JSON), `availableTools` (`{ name, description, inputSchema }`, where `inputSchema` is a JSON object) and `spanIds` (nonblank strings). The menu and retrieval arrays are snapshots, including empty arrays and duplicates.
- A tool turn has `callId` referring to an earlier assistant call and `status` of `ok` or `error`; its `content` is the result.
- Any turn may link spans with `spanIds`.
- Tool-call IDs are nonblank and unique among calls, separately from turn IDs. Names are nonblank strings, and descriptions are strings.

A conversation is valid when its wire shape holds and canonical JSON can write it.

- Unknown fields and invalid JSON are refused.
- An empty transcript, a transcript with no assistant decision, or an assistant decision before any user turn is caller misuse.
- An empty assistant content is valid evidence for a tool-call decision; an answer-level metric decides whether other empty answers fail.

The reader checks and copies [plain evidence data](metric-evidence.md#plain-data). Target selection, transcript rendering and MCP placement use the same checked turns. A refusal can show the snapshot or a scalar supplied in its place, but not an unreadable input.

`fixtures/conversations.json` pins each accepted conversation with the text that a judge shows for it (the selected turn fields, numbered), and each refusal as a `reason` that the reader gives.

- A metric judge and the projection helpers wrap that reason in their own message.
- Both judge packages read these rows through an internal reader; neither package exports the reader or the renderer.

The checks run in this order, and the first problem is the reason:

1. A value that is not an object: `conversation must be an object`.
2. The snapshot walk refuses non-JSON data and cycles. It stops at a path `nested deeper than 500 levels`, including paths through shared data. The conversation object is level 1. A scalar inside the last container is valid.
3. The conversation object and its turns, in order.
4. Canonical JSON checks the owned data. When it refuses, the reason is its own, without the name of the function: for example `NaN is not valid JSON` or `a string has a lone surrogate`.

A metric judge shows the `conversation` field as canonical JSON of `{ "turns": [...] }`.

- Each turn has `id`, `role`, `content`, the `toolCalls`, `callId` and `status` that it has, and a 1-based `number`: its position in the whole conversation.
- The text has no `retrievedContexts`, `availableTools` or `spanIds`: they are snapshots and span links for the [projection helpers](#conversation-projection), not dialogue.
- An optional `target` ends the text with the target turn; the numbers stay the same.
- The whole conversation is checked and written first, so a bad turn after the target is still misuse.

Use `input.conversation` for the seed prefix and `output.conversation` for the completed transcript.

- Preserve every seed turn exactly, including optional fields.
- References, when another application needs them, belong in `expected.turns[turnId].referenceAnswer`, not in labels.
- A test-form body passes the seed to `run` and passes its completed result to `score`.

## Conversation projection

`retrievalTurns(conversation, references?)` and `toolDecisions(conversation, spans)` in `@evalmany/judge`, and `retrieval_turns(conversation, references=None)` and `tool_decisions(conversation, spans)` in `evalmany.judge`, make the evidence of each assistant decision, to give to a metric as it is.

- A trial, or a calibration item, grades one decision and has its own verdict.
- `fixtures/conversation-projection.json` pins them.
- `{fn}` in a message stands for the name of the function in the language.

- `retrievalTurns` selects assistant turns with a `retrievedContexts` snapshot, including empty snapshots. It preserves conversation order. Each result has `turnId`, `request`, `answer` and `sources`. `request` contains the preceding dialogue with the original turn numbers, starting at 1. `answer` is the selected turn's content. `sources` is that turn's snapshot only.

  Optional `references` maps turn IDs to reference answers; absent, `null` and `None` mean none. With it, each result also has `reference`. A turn without a snapshot is not a retrieval turn. Unused references are not read.

- `toolDecisions` returns one object for each assistant turn, also one that calls no tool, in order: `turnId`, `request` (as above), `tools` (the `availableTools` of the turn) and `spans`, the spans that the turn and the results of its calls map through `spanIds`, in the order of the given spans. A span keeps its `parentSpanId` only when the parent is one of these spans. The metric reads `request` and `tools`; the trial that grades the decision records `spans`, and a calibration item has them as `spans`.
- A result has no other key, and no metric reads `turnId`. The evidence of a decision has the same text for any other decision that has the same prefix: no snapshot of an earlier turn is pooled, and no later turn is shown.

Each result owns its source list or tool menu, including nested tool schemas. Editing one result does not change the input or another result, even when turns share the same source list or tool menu.

Both refuse with misuse, with the message `{fn}: <rule>, got <value>`, where `<value>` is the `describeValue` text. When no safe conversation value is available, the message ends after the rule. They check in this order, and the first problem is the message.

- `retrievalTurns`:
  1. The conversation: `conversation must be a valid conversation: <reason>`, with the snapshot as the value when it is available.
  2. `references` that is not an object: `references must be an object of reference texts by turn ID`.
  3. No assistant turn with a snapshot: `conversation must have an assistant turn with retrievedContexts`, with the checked conversation as the value.
  4. For each retrieval turn, a reference that the object does not have as its own key, or that is not a nonblank string: `references["a2"] must be a nonblank string`. An inherited key such as `constructor` is no reference.
- `toolDecisions`:
  1. The conversation.
  2. `spans` that is not a list (Python also takes a tuple), or is empty: `spans must be a nonempty array`.
  3. The span validator of core, with the name of the function as its label, for the whole list.
  4. Then each assistant turn in order:
     - a missing menu: `availableTools of assistant turn "a1" must be an array of tools`;
     - missing or empty `spanIds` of the turn or of the result of one of its calls: `spanIds of assistant turn "a1" must be a nonempty array`, and `spanIds of tool turn "t1" must be a nonempty array`;
     - a span that another assistant turn maps: `spanIds of assistant turn "a3" must not include a span that assistant turn "a1" maps`;
     - a mapped ID that no span has: `spans must have the span "dec1" that assistant turn "a1" maps`, with the IDs of all spans as the value;
     - a call without a span, or with a span that is no `execute_tool` span of the same tool with the same arguments (compared as canonical JSON, so `1` is not `true` and `1.0` is `1`; arguments that canonical JSON cannot write, such as a string with a lone surrogate, are no match);
     - a mapped span that is a tool span, or names a call, but is no span of a call of its decision;
     - a result whose `spanIds` name no span of its call.

For ownership, combine the assistant turn's `spanIds` and those of every tool result of its calls. One ID can belong to only one assistant decision. Repeated references within that decision are allowed and select the span once.

The ownership check grows linearly with the number of turns, calls and mapped IDs. Materializing the dialogue prefixes can still require quadratic output.

`fixtures/conversation-projection.json` has the whole message of each refusal.

- It has `conversation`, `spans` and `references` as the base input, and what the functions return for it: `retrievalTurns`, `referencedRetrievalTurns` (with `references`) and `toolDecisions`.
- `variants` are further valid inputs: each row has `fn`, the inputs that differ from the base (a `references` key, also `null`, passes `references`) and the `expected` result.
- `invalid` rows have `fn`, `edits` of the base input, `references: true` when `retrievalTurns` gets the references, and the whole `error`.
- An edit has a `path` (object keys and array indexes) and `set` with a value, or `delete`, which removes a key or an array element.
- `sharedSnapshots` gives the base turn indexes and nested schema for the case that shares evidence across input turns and then edits one projected row.
