# Simulate a user

`simulateUser` (TypeScript) and `simulate_user` (Python) make an eval task. The task takes the case input and trial context and returns a [Conversation](conversation.md) directly. `model` plays the user; the caller's `respond` plays the assistant.

- `persona` and `goal` each take a nonblank string or a synchronous function from the case input to a nonblank string.
- A fixed string is checked when the task is made.
- A function runs once per live trial before any model call.
- Blank strings use ECMAScript whitespace.
- All strings must be well-formed Unicode.
- A function that throws keeps its error.
- A return value that is not text is misuse.
- TypeScript observes a returned native promise without starting a thenable.
- Python disposes of a returned awaitable.
- `maxTurns` (`max_turns`) defaults to 5 and must be an integer from 1 to 20.
- Check the limit, model and callbacks when the task is made.
- A `model` that is not a `ModelClient` is refused with the message `{fn}: model must be a ModelClient (an id and a generate function), got <value>`, where `{fn}` is `simulateUser` or `simulate_user` and `<value>` is the `describeValue` text.

## One exchange

1. Call the user model with `simulate-user@1`. Send the persona, goal and prior dialogue as one JSON object. Each prior message contains only `role` and `content`; assistant metadata stays in the returned conversation.
2. Read exactly `{ "done": false, "message": "<nonblank text>" }` or `{ "done": true, "message": "" }`. Use the [strict text reply rules](judge-templates/README.md#reply), including text and structured output agreement. Malformed replies, invalid Unicode, model call failures and `done` before the first exchange are infrastructure errors. Count reported model usage as task usage before parsing, including usage for `done` and malformed replies.
3. On `done`, return the conversation without adding a turn or calling `respond`. Otherwise, append the user message and call `respond(conversation)` with a snapshot of the conversation through that message. The callback may return a string or a complete assistant `ConversationTurn`, synchronously or asynchronously. A string becomes an assistant turn. A full turn keeps its ID and fields and must meet the conversation rules. Any invalid callback result is misuse. An error the callback throws or rejects with passes through unchanged.
4. After the last permitted assistant response, return the conversation without an extra model call. The limit counts user/assistant exchanges, not individual messages. Each run starts with an empty conversation. Generated IDs are `user-N` and `assistant-N`, with `N` the exchange number starting at 1. If an earlier turn already uses that ID, append hyphens until it is unique.

Neither language starts a new picker, model or app call after the trial stops. TypeScript forwards the trial abort signal to the model. Python checks the trial context and runs a synchronous `respond` in a worker thread.

Both languages test the interaction with `fixtures/simulate-user.json`. The prompt source is `judge-templates/generation/simulate-user.v1.yaml`.

`fixtures/simulate-user-replay.json` contains synthetic HTTP replies for an offline replay test.

[`simulateAttacker`](simulate-attacker.md) has the same task and the same exchange, with an attacker in place of the user.
