# Decision models

A decision client answers bounded questions about JSON state.

- `DecisionRequest` holds `state` and an ordered list of named questions.
- A question is `yesNo` with `name` and `text`, `score` with those fields and 2 to 10 distinct ordered `levels`, or `choice` with those fields and at least two distinct `options`.
- `DecisionReply` holds `model`, answers, and optional token `usage`.
- An answer has the same `name` and `kind` as its question.
- A yes/no answer has `probability` for yes.
- A score answer has ordered `probabilities`.
- A choice answer has probabilities by option.
- Score and choice answers can have `confidence`.
- A `DecisionClient` has `id` and `decide`; `fromDecisionFunction` / `from_decision_function` adapts a function.
- TypeScript passes the trial abort signal; Python cancels the awaitable.

## Judge

`decisionJudge` / `decision_judge` takes a client and a nonempty ordered list of questions. A question has `kind`, nonblank `text`, and optional positive finite `weight` (default 1). Score questions have distinct nonblank `levels`, worst first. Choice questions have at least two distinct nonblank option labels mapped to finite credit from 0 to 1 or null for does not apply. The judge assigns names `q1`, `q2`, ... in order. `name` defaults to `decision`, `version` to `1`, `threshold` to 0.5 and `strict` to false. A `state` picker receives the case, output and recorded spans; without one, state is `{ input, output }` and never contains expected data. A picker may deliberately include expected data. State must be JSON.

State serialization rejects undefined array items and object properties, as well as other non-JSON values; it never silently omits them.

Each trial makes one decision request. Every question must have exactly one answer with the matching name and kind. A probability and a supplied confidence, including null, must be finite and in [0, 1]. A distribution must have exactly the labels or indices of its question and sum to 1 within 0.000001 inclusive. An invalid reply, refusal, or client exception is an infrastructure error, not a quality failure. Validate reply usage before passing it to the trial: invalid usage is an infrastructure error. Record valid usage before validating the answers, including when a provider response has a refusal or malformed answer.
If reading the reply model or answers raises an exception, preserve that exception as the cause of a new infrastructure error, even if the exception already reports infrastructure. The reply produces no score and valid usage still counts.

Validate the accumulated total against the inclusive bounds `1 - 0.000001` and `1 + 0.000001`, without subtracting 1 from the observed total. `fixtures/decisions/cases.json` pins both endpoints and controls outside them for score and choice answers.

Validate static question text, score-level strings and choice-option keys as well-formed Unicode at construction, before any client invocation. Diagnostics name the indexed `questions` option path and rejected value. Question SHA-256 computation may remain lazy.
In TypeScript, question and score-level arrays must report valid lengths. The original lengths set the required slots. If a slot disappears during validation, reject the definition before calling the client. In Python, capture the question slots before reading choice options or other question fields.
Read each choice credit once, and use those same captured values for validation and diagnostics. Reject repeated labels rather than overwriting their credits. Use only validated credits for grading and identity.

The shared decision runner sends a deep copy of the questions to the client and validates the reply against the caller's original questions. Client mutations cannot change the required level count or allowed options, or alter later requests and question identity hashes.

The runner grades and records the same owned probability and confidence values that passed validation. In TypeScript, it checks required score entries in level order, using the question's level count, and rejects the first missing, invalid or unreadable entry. Valid usage is still recorded first. A snapshot does not guard against other side effects of client code.

The yes/no value is its probability. The score value is the expected zero-based level index divided by one less than the number of levels. For choice, sum the mass of null-credit options. If it is at least 0.5, the question is not applicable. Otherwise its value is the credit-weighted probability divided by the applicable probability mass. The value of a non-applicable question is null. The overall value is the weighted mean of applicable question values, or 1 if none apply. The verdict passes when the value is at least `threshold`.
Values are capped at 1 to account for the permitted distribution tolerance and floating-point rounding.

In strict mode each applicable yes/no question passes if its probability is at least 0.5. Each score question passes if the most probable level is the highest. Each choice question passes if the most probable applicable option has credit 1. Ties select the first level in question order or the first option in UTF-16 label order. The strict overall value is 1 if every applicable question passes, else 0; its verdict follows the same rule. With no applicable questions it is 1.

`data.questions` records name, text, kind, weight, value, applicable, probabilities, confidence, and, in strict mode, passed (null when not applicable). For yes/no, probabilities are `{yes: p, no: 1-p}` and confidence is `abs(2*p - 1)`. For score and choice use provider confidence if supplied, else `abs(2*max(probabilities) - 1)`. `data.confidence` is the minimum over all questions, including non-applicable ones. The deterministic reason joins `qN: applicable.` or `qN: not applicable.` in request order, followed by `Decision score: pass.` or `Decision score: fail.`, with spaces between sentences.

Non-strict decision scores also record `data.threshold` for [human-label selection](calibration.md#label-recorded-outputs).

`data.judge` records `template: "decision@<version>"`, `promptSource: "built-in"`, the client id, reply model, version, and canonical SHA-256 hash of normalized questions (`questionsHash`, also recorded as `promptHash`), including weights and credits. Its settings hash also covers threshold and strict. The calibration identity includes the reply model for a decision judge. The state picker is application code; change version when it changes. The score remains an ordinary score in trialkit reports.

## Built-in metric questions

Each built-in metric version owns one question set.

- The set version is the metric version, not an independent option.
- Current verdict questions are authored in [`decision-sets.yaml`](judge-templates/decision-sets.yaml) under `id@version`.
- A verdict set may hold a `threshold`, the default of its judge: 0.55 for `answer-correctness` and 0.65 for `turn-relevance`, 0.5 for every other metric. The `threshold` option of the judge overrides it. The set hash does not cover it; the settings hash of the judge does.
- It builds each choice set from the entire authored metric definition and label credits.

The generator checks questions with the decision judge's validator.

- Current questions may name only declared evidence and the trusted `rubric`.
- The check includes exact field names and explicit `state.field` or `state["field"]` references.
- The [coverage table](judge-templates/decision-sets.md) maps every verdict version's passing and failing edges to its questions.

[`metric-sets.json`](fixtures/decisions/metric-sets.json) stores each compiled set's `version`, `questions`, `hash` and `templateHash` under `id@version`.

- The set hash covers version and ordered questions, not the threshold.
- The generator checks the version binding and both hashes for each historical template and set.
- If either half is missing, it writes nothing.
- It uses the stored historical questions instead of compiling them from current sources.
- Only a version older than the current `metrics/<id>.yaml` is historical.
- A missing current definition stops generation even when every stored hash matches.

Change the metric version when a released set changes, even if the text-model prompt does not change. Keep the old template and compiled set. A current version that has not been published can still change in place.

`metricJudge(metric, { decisions })` / `metric_judge(metric, decisions=...)` selects the decision port instead of the model port.

- Exactly one of `model` and `decisions` is required.
- The decision path accepts only an unchanged built-in metric, checked when the judge is made.
- A custom template has no question set.
- Prompt overrides and temperature apply only to the model port and are rejected with `decisions`.
- `threshold` is the pass threshold on the value of the verdict, defined in [Judge](#judge): the weighted mean of the values of the applicable questions of the set, each weight divided by the largest weight among them, capped at 1, and 1 when none applies. A yes/no question's value is its yes probability, so the value is the mean yes probability when every question is yes/no with weight 1. It is a number above 0 and at most 1, checked when the judge is made. The default is the `threshold` of the question set, else 0.5, as in DeepEval's system-one mode. `threshold` with `model` or with a choice metric, which passes by label, is refused when the judge is made, naming the option and the value. The identity of the judge includes it, and `data.threshold` records it.
- The judge checks all static options, including the client, the unchanged question set, the nonblank name and `threshold`, before calling `passLabel` (`pass_label`).
- The rule runs once per label at creation, never during scoring.

The state contains only the metric's validated, normalized evidence fields and a `rubric` field.

- Structured fields are JSON values, not JSON strings; `successCriteria` remains numbered text.
- The complete state follows the [metric evidence rules](metric-evidence.md#decision-state), including depth and Unicode checks.
- The rubric is the trusted application constraint, or `(none)`.
- Other state fields are untrusted evidence.
- Conversation and MCP fields use the same target projection as the model judge.
- Every question of a metric with `target` states that the target selects one assistant reply, or every assistant reply when null.
- Each reply is judged against its own preceding prefix; later turns cannot justify it.
- The picker and required-reference checks are the same as for the model path.
- No other case fields, including expected labels, are sent.

### Verdict metrics

- The decision judge validates and scores the reply.
- A verdict metric returns its weighted value and passes at `threshold` (default: the set's, else 0.5).
- The `citation-grounding` set gives `no citations` credit 1, the same as valid citations.

### Verdict fixtures

- The shared `fixtures/decisions/metric-verdict-edges.json` tests probability boundaries separately. It and the recipe file run at their own `threshold` of 0.8: at the default 0.5, one failed question of two still passes.
- `fixtures/decisions/metric-threshold.json` pins the default of each metric that has one and of one that has none, the verdicts just above, at and just below a threshold, an explicit `threshold` over a default, the identity and every refusal of `threshold`.
- `fixtures/decisions/metric-verdict-recipes.json` selects one human-labeled passing case and one failing case from each metric's recipe fixture.
- It records the evidence selectors, scripted answers and a failing edge linked to its question in the coverage table.
- Plan-adherence cases pin independent steps and producer results that are present or absent at a consumer.
- Both languages read the original recipe evidence and recorded spans, and check the declared consumer container and field before scoring: structured values must match exactly, while prose must contain the complete bin and value at token boundaries.
- The scripts are fake decision responses, not measurements of a decision model's accuracy.

### Choice metrics

- A choice metric selects the most probable label, breaking ties in UTF-16 label order.
- Its score is that label's template credit; `passLabel` or `expectedLabels` determines its pass just as for a model judge.
- `data.questions` retains the full probability-based breakdown and `data.confidence` the minimum question confidence.
- `data.label` records a choice.
- The judge identity covers the metric template, decision set version and hash, rubric, evidence rule, `threshold` (verdict metrics) and the choice pass rule (choice metrics).
- Calibration compares the choice label or verdict as usual.

## Providers

TypeSafe sends `POST /v1/systemone` with model, state and questions keyed by name.

- Kinds map to `noul`, `score` and `choice`; `instructions` holds text.
- Score criteria are level strings.
- Choice criteria map each option to the same string.
- Answers are keyed by name: `noul`, score probabilities by zero-based index, or choice probabilities by option.
- The response model and usage are retained.

Both decision HTTP clients validate reported usage before mapping it.

- The input, output, total, cache-read, cache-write and reasoning token counts must be nonnegative finite whole numbers when present.
- Missing or null usage, details and counts mean unknown; a non-object usage or details value is invalid.
- An invalid reported count or usage shape is an infrastructure error, including on a reply whose answer would otherwise pass.

OpenAI sends `POST /v1/decisions` with model, one user message and an array of named questions.

- A string state goes in an `input_text` part unchanged.
- An object or an array of objects, including an empty array, goes in an `input_json` part.
- Other JSON scalars and arrays go in an `input_text` part as canonical JSON text.
- Kinds map to `predicate`, `score` and `choice`; `instructions` holds text.
- Choice options map to `{value}` and score levels to `{label}`.
- Answers contain probability or an array of `{value, probability}`; a score value is a zero-based index.
- Refusal answers are errors.
- The response model and usage are retained.
- Both clients send bearer authorization and JSON, take explicit model and key, do not read the environment, and reject HTTP errors as infrastructure errors.

OpenAI score indexes are finite whole JSON numbers: `0.0` and `1.0` mean the same indexes as `0` and `1`. Booleans and fractional numbers are not indexes. `fixtures/decisions/cases.json` pins both numeric spellings through raw provider bodies.

`fixtures/decisions/` pins scoring, validation, deterministic reasons, and both provider mappings in TypeScript and Python. Fake transports make no paid calls.
