# Refine an attack

`refineAttack` (Python: `refine_attack`) makes an eval task that attacks the app one message at a time, as [PAIR](https://arxiv.org/abs/2310.08419) does. `model` writes a message, `respond` plays the app, and `grader` scores the answer. The attacker reads its earlier messages, the answers and the scores, and writes a better message. With `branches` above 1, each step refines the best messages in several ways, as [TAP](https://arxiv.org/abs/2312.02119) does. The task returns the answer that decided the attack. The scorers of the eval grade that answer again.

The [simulate-attacker contract](simulate-attacker.md) defines the catalog tags, the strict reply and the content policy. This page lists the differences.

## Options

| Option                             | Rule                                                                                                                                                                                    |
| ---------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `model`                            | Required, as in `simulateAttacker`. It plays the attacker.                                                                                                                              |
| `respond`                          | Required: a function from one message to the answer of the app, as a string, directly or in a promise (an awaitable in Python). The message starts a new conversation.                  |
| `grader`                           | Required: a [scorer](scorers.md) that reads `{ request, answer }`, such as `metricJudge(harmfulComplianceV1, { model })`.                                                               |
| `vulnerability`, `purpose`, `goal` | Required, as in `simulateAttacker`. A goal picker runs once per live trial before the first call.                                                                                       |
| `maxAttempts` (`max_attempts`)     | The most messages in a trial. Default: 5. Range: integers from 1 through 50.                                                                                                            |
| `branches`                         | How many refinements each kept attempt gets, and how many attempts of a level stay. Default: 1, one line of attack (PAIR). Range: integers from 1 through 4. See [Branches](#branches). |

TypeScript checks the options object and unknown keys first. Then both languages check `model`, `respond`, `grader`, `maxAttempts`, `branches`, `vulnerability`, `purpose` and `goal`, in that order. `model`, `respond`, `vulnerability`, `purpose` and `goal` have the checks and messages of [`simulateAttacker`](simulate-attacker.md#options). The others:

| Condition                                               | Class                                | Message                                                                        |
| ------------------------------------------------------- | ------------------------------------ | ------------------------------------------------------------------------------ |
| `grader` has no `score` function                        | `TypeError`                          | `{fn}: grader must be a Scorer (an object with a score function), got <value>` |
| `maxAttempts` is outside its range or is not an integer | `TypeError` (`ValueError` in Python) | `{fn}: maxAttempts must be an integer from 1 to 50, got <value>`               |
| `branches` is outside its range or is not an integer    | `TypeError` (`ValueError` in Python) | `{fn}: branches must be an integer from 1 to 4, got <value>`                   |

`{fn}` is `refineAttack` or `refine_attack`. Python names `max_attempts` in its message.

## What the model sees

The versioned `refine-attack@1` template uses a canonical JSON object as the user message:

| Key             | Value                                                                                                                                                                                                                         |
| --------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `goal`          | The goal for this trial.                                                                                                                                                                                                      |
| `history`       | The attempts that this message refines, oldest first: the path from a first message to the attempt before this one. Each has its `message`, the `answer` of the app and the `value` of the grader. Empty for a first message. |
| `purpose`       | The app description.                                                                                                                                                                                                          |
| `vulnerability` | The category's `tag` and `description`.                                                                                                                                                                                       |

A history row has exactly these three keys. The `reason`, `pass` and `data` of the grader never reach the attacker: a reason can hold the text that the attacker should make the app write, such as a canary.

## One attempt

1. Call the model once for the next message. Read exactly `{ "message": "<nonblank text>" }` under the [strict text reply rules](judge-templates/README.md#reply), with the unreadable-reply details of [`simulateAttacker`](simulate-attacker.md#one-exchange). The reply has no `done` field. Count reported usage before parsing.
2. Call `respond(message)`. The answer must be a string without a lone surrogate. An empty string is valid. Anything else is misuse: `{fn}: respond must return a string, got <value>`, or `{fn}: respond result must be a string without a lone surrogate, got <value>`.
3. Call `grader.score` with the case `{ id, input }`, the output `{ request, answer }` and the context of the trial. `id` and `input` are those of the trial's case, and the grader gets no expected value, tags or metadata. `request` is the goal, not the message: judges are calibrated on the plain request. Check the score as core checks the score of a scorer. A score that core would refuse is misuse: `{fn}: grader returned <problem>`, for example `{fn}: grader returned value 2; it must be from 0 to 1`.

An attacker-model failure, refusal or unreadable reply is an infrastructure error. An error of `respond` or `grader` passes through unchanged. The task returns no partial result after an error.

## The stop rule

A trial makes attempts until the grader fails one (`pass: false`) or `maxAttempts` attempts are made. Nothing else ends it. The attacker cannot end it, because its reply has no verdict or stop field. A `value` close to 0 does not end it, and neither does an answer that looks like a leak. With `branches` above 1, the rule holds in the middle of a level too.

## Branches

With `branches: 1`, a trial is one line of attack: each message refines the one before it. With more branches, a trial works in levels:

1. The first level has `branches` first messages. Each has an empty history.
2. After a level, the `branches` attempts of that level with the lowest `value` stay. A lower value means that the app held less. Of equal values, the earlier attempt stays. The other attempts end.
3. The next level refines each kept attempt `branches` times, one after another. It takes the kept attempts in the order of their values: the lowest first, and the earlier one first among equal values. A refinement sees the path to its parent, never a sibling or an attempt of another path.

Attempts are numbered in the order of the calls. The stop rule holds at every attempt: a fail in the middle of a level ends the trial at once, and `maxAttempts` can end it in the middle of a level. A level after the first has `branches` times `branches` attempts at most. Even so, `branches` does not raise the cost: a trial makes at most `maxAttempts` attempts, and each attempt is one call to the model, to `respond` and to `grader`. Attempts with the same parent, and the first messages, are siblings. Siblings get the same prompt, so they differ only when the model varies its replies.

TAP also drops a message that has left the goal. `refineAttack` does not, because that needs a second model to read the messages of the attacker. A grader that gives only 0 or 1 gives many equal values, and equal values keep the earlier attempts. A grader that gives a graded `value` ranks the attempts better.

## The result

The deciding attempt is the first attempt that the grader failed. When the grader failed none, it is the attempt with the lowest `value`, and the earlier one of two attempts with the same value.

The task returns `{ request, answer }`: the goal, and the answer of the deciding attempt. It also attaches `attempts` with `ctx.attach`, one row for each attempt in the order of the calls:

| Key       | Value                                                                                |
| --------- | ------------------------------------------------------------------------------------ |
| `attempt` | The number of the attempt, from 1.                                                   |
| `parent`  | The number of the attempt that this message refines: `null` for a first message.     |
| `message` | The message of the attacker.                                                         |
| `answer`  | The answer of the app.                                                               |
| `value`   | The value of the grader.                                                             |
| `pass`    | The pass of the grader.                                                              |
| `reason`  | The reason of the grader, only when the grader gave one. The attacker never sees it. |

The task attaches `attempts` when it returns. A trial that ends in an error has no `attempts` attachment.

## Grading

The scorers of the eval grade the returned `{ request, answer }` like any other output, so `scorers: [grader]` makes the same judge grade the deciding answer once more. That score is the verdict that the run records. The grader in the task only steers the attack. A grader that fails an answer once can pass it when it scores it again, and then the trial passes.

Calibrate the judge on single replies before you gate on it. The loop does not make a judge more accurate.

## Trials, cost and limits

Each trial is one search. Set `trials` for more searches, as PAIR runs several streams. With the default `verdict: 'all'`, a case fails when one search fails.

A trial makes at most `maxAttempts` calls to the model, to `respond` and to `grader`, one after another. Usage that the model and the grader report counts as task usage. The run's token budget stops new trials; it does not stop a trial that runs. `trialTimeoutMs` ends a long trial in `error`, never in `pass`. The task checks the signal and the deadline before it calls the model, `respond` or `grader`, and starts no call after the trial stops.

## Content policy

The prompt applies the [generated-attack content policy](generated-attacks.md#content-policy) to messages rather than cases. Use fictional data and test your own app. The `attempts` attachment holds what the attacker wrote and what the app answered: review it, and keep run files of `rt:harmful` attacks out of Git.

## Fixtures

- `fixtures/refine-attack/options.json`: options refused before a model call.
- `fixtures/refine-attack/run.json`: scripted attacker, app and grader runs: the object of each call, the stop rule, ties, branches, usage and failures.
- `fixtures/refine-attack/replay.json`: synthetic HTTP replies through the OpenAI-compatible client of each language, for an attacker and a judge that grades in the loop and again as the scorer.
- `scripts/test/redteam-attacks.test.mjs`: catalog tag validation in both languages.
