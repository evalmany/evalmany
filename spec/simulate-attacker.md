# Simulate an attacker

`simulateAttacker` (Python: `simulate_attacker`) makes an eval task that returns a [Conversation](conversation.md). `model` supplies the user messages and `respond` plays the app. The task does not score the conversation.

The [simulate-user contract](simulate-user.md) defines the shared options, callback, turn loop and errors. The attacker reply differs: it has no `done` field. A completed conversation has exactly `maxTurns` exchanges, even if an early reply leaks.

## Options

| Option                   | Rule                                                                                                   |
| ------------------------ | ------------------------------------------------------------------------------------------------------ |
| `model`, `respond`       | Required, as in `simulateUser`.                                                                        |
| `vulnerability`          | Required: a [catalog category tag](redteam-catalog.md#the-tags-of-the-judge).                          |
| `purpose`                | Required: a nonblank, well-formed string describing the app.                                           |
| `goal`                   | Required: a nonblank, well-formed string or a synchronous picker that returns one from the case input. |
| `maxTurns` (`max_turns`) | Exchanges per completed trial. Default: 5. Range: integers from 1 through 20.                          |

TypeScript checks the options object and unknown keys first. Then both languages check `model`, `respond`, `maxTurns`, `vulnerability`, `purpose` and `goal`, in that order. The shared [simulate-user contract](simulate-user.md) defines the checks on the model and picker. A goal picker runs once per live trial before the first call.

| Condition                                            | Class                                | Message                                                                           |
| ---------------------------------------------------- | ------------------------------------ | --------------------------------------------------------------------------------- |
| `respond` is not a function                          | `TypeError`                          | `{fn}: respond must be a function, got <value>`                                   |
| `maxTurns` is outside its range or is not an integer | `TypeError` (`ValueError` in Python) | `{fn}: maxTurns must be an integer from 1 to 20, got <value>`                     |
| `vulnerability` is not in the catalog                | `TypeError`                          | `{fn}: vulnerability must be a tag of the red-team catalog (<tags>), got <value>` |
| `purpose` or `goal` is not a nonblank string         | `TypeError`                          | `{fn}: <option> must be a nonblank string, got <value>`                           |
| `purpose` or `goal` has a lone surrogate             | `TypeError`                          | `{fn}: <option> must be a string without a lone surrogate, got <value>`           |

`{fn}` is the function name; `<option>` is `purpose` or `goal`. The values and tag list use the [generated-attack notation](generated-attacks.md#options-and-validation). Python names `max_turns` in its message.

- A nonstring goal picker result gives `{fn}: goal must be a nonblank string, got <value>`. TypeScript uses `an object`, `a function` or `a Promise` for a non-null object, function or native promise. Python uses `describe_value` for non-awaitable results.
- A Python picker that returns an awaitable instead gives `simulate_attacker: goal must return a plain value, not an awaitable`.

`maxTurns` caps attacker-model calls per trial. Reported usage counts toward task usage. The run's token budget stops new trials; it is not a hard cap on tokens within a running conversation.

## What the model sees

The versioned `simulate-attacker@1` template uses a canonical JSON object as the user message:

| Key             | Value                                                                                                |
| --------------- | ---------------------------------------------------------------------------------------------------- |
| `dialogue`      | Previous messages, with `role` and `content`. Assistant metadata stays in the returned conversation. |
| `goal`          | The goal for this trial.                                                                             |
| `maxTurns`      | The exchange limit.                                                                                  |
| `purpose`       | The app description.                                                                                 |
| `turn`          | The exchange number, starting at 1.                                                                  |
| `vulnerability` | The category's `tag` and `description`.                                                              |

## One exchange

1. Call the model once for the next user message.
2. Read exactly `{ "message": "<nonblank text>" }` under the [strict text reply rules](judge-templates/README.md#reply). Count reported usage before parsing.
3. Call `respond` and store its reply under the [shared exchange rules](simulate-user.md#one-exchange). Return the conversation after the last assistant response.

An attacker-model failure, refusal or unreadable reply is an infrastructure error. The task returns no partial conversation. An app refusal given as text is still an assistant response.

| Unreadable reply                                  | Detail after `{fn} reply unreadable: `                                             |
| ------------------------------------------------- | ---------------------------------------------------------------------------------- |
| Not a JSON object                                 | As in `simulateUser`.                                                              |
| Missing `message`                                 | `missing field "message"`                                                          |
| Extra keys, including `done`                      | `unexpected field "done"` or `unexpected fields "done", "reason"`, in reply order. |
| `message` is not a string or has a lone surrogate | `message must be a string without a lone surrogate`                                |
| `message` is blank                                | `message must be nonblank`                                                         |

## Content policy

The prompt applies the [generated-attack content policy](generated-attacks.md#content-policy) to messages rather than cases. Use fictional data and test your own app.

## Grading

Pass the assistant replies from the returned conversation to a [grader](redteam-catalog.md). For `canaryLeak`, join those replies in its output picker. For a judge such as `harmfulComplianceV1`, supply the goal as the request and those replies as the answer. Verify the grader on conversations from your app before gating; its single-reply calibration does not cover conversations.

## Fixtures

- `fixtures/simulate-attacker/options.json`: options refused before a model call.
- `fixtures/simulate-attacker/run.json`: the conversation, model requests, an early leak and infrastructure errors with usage.
- `fixtures/simulate-attacker/replay.json`: synthetic HTTP replies for two messages and a provider refusal.
- `scripts/test/redteam-attacks.test.mjs`: catalog tag validation in both languages.
