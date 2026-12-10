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
- A set holds no threshold: a verdict passes at the `threshold` option of the judge.
- It builds each choice set from the entire authored metric definition and label credits.

The generator checks questions with the decision judge's validator.

- Current questions may name only declared evidence and the trusted `rubric`.
- The check includes exact field names and explicit `state.field` or `state["field"]` references.
- The [coverage table](judge-templates/decision-sets.md) maps every verdict version's passing and failing edges to its questions.

[`metric-sets.json`](fixtures/decisions/metric-sets.json) stores each compiled set's `version`, `questions`, `hash` and `templateHash` under `id@version`.

- The set hash covers version and ordered questions.
- The generator checks the version binding and both hashes for each historical template and set.
- If either half is missing, it writes nothing.
- It uses the stored historical questions instead of compiling them from current sources.
- Only a version older than the current `metrics/<id>.yaml` is historical.
- A missing current definition stops generation even when every stored hash matches.

Change the metric version when a released set changes, even if the text-model prompt does not change. Keep the old template and compiled set. A current version that has not been published can still change in place.

`metricJudge(metric, { decisions })` / `metric_judge(metric, decisions=...)` selects the decision port instead of the model port.

- Exactly one of `model`, `decisions` and `hybrid` is required.
- The decision path accepts only an unchanged built-in metric, checked when the judge is made.
- A custom template has no question set.
- Prompt overrides and temperature apply only to the model port and are rejected with `decisions`.
- `threshold` is the pass threshold on the value of the verdict, defined in [Judge](#judge): the weighted mean of the values of the applicable questions of the set, each weight divided by the largest weight among them, capped at 1, and 1 when none applies. A yes/no question's value is its yes probability, so the value is the mean yes probability when every question is yes/no with weight 1. It is a number above 0 and at most 1, checked when the judge is made. The default is 0.5, as in DeepEval's system-one mode. `threshold` with `model`, with `hybrid` (which has its own `hybrid.threshold`) or with a choice metric, which passes by label, is refused when the judge is made, naming the option and the value. The identity of the judge includes it, and `data.threshold` records it.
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
- A verdict metric returns its weighted value and passes at `threshold` (default 0.5).
- The `citation-grounding` set gives `no citations` credit 1, the same as valid citations.

### Verdict fixtures

- The shared `fixtures/decisions/metric-verdict-edges.json` tests probability boundaries separately. It and the recipe file run at their own `threshold` of 0.8: at the default 0.5, one failed question of two still passes.
- `fixtures/decisions/metric-threshold.json` pins the default, the verdicts at and just below a threshold, the identity and every refusal of `threshold`.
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

## Hybrid metric recipes

`metricJudge(metric, { hybrid: { decisions, extractor, fallback, items, threshold, scoreThreshold, penalizeAmbiguousClaims }, evidence })` and `metric_judge(metric, hybrid=HybridOptions(decisions=..., extractor=..., fallback=..., items=..., threshold=..., score_threshold=..., penalize_ambiguous_claims=...), evidence=...)` grade an answer by items, with a decision client.

The design follows DeepEval's [`hybrid` eval mode](https://deepeval.com/docs/evaluation-eval-modes#hybrid): a text model extracts the items, a decision client answers one yes/no question per item in one request, and a formula turns the answers into the score.

- Only the unchanged built-in faithfulness and answer-relevance version 1 metrics have a recipe.
- `decisions` is required; no provider is selected for you.
- `extractor` is a text `ModelClient` that extracts the items. Answer relevance always needs it. Faithfulness needs it for `items: 'claims'` and refuses it for `items: 'sentences'`, which is the default: `hybrid.extractor is not available: items 'sentences' splits the answer into sentences, so pass items: 'claims' to extract claims`.
- `items` is for faithfulness only: `'sentences'` (the default) judges the [sentences](#sentences) that code splits and takes no extractor; `'claims'` is the DeepEval-compatible mode, judges the claims that the extractor returns, and must be asked for. Any other value, or `items` for answer relevance, is refused when the judge is made. **Sentences are the default because claims at DeepEval's defaults were lenient on our data.** A claim fails only on `no`, an `idk` claim passes, and the verdict passes when half of the claims pass, so an answer with several unsupported claims among many can still pass. On the FRANK holdout (100 cases) claims agreed with the labels on 67%, 61% and 64% of the cases (DeepSeek text decisions, Haiku text decisions, TypeSafe with the extractor as fallback), against 70%, 87% and 85% for sentences (those runs used a yes/no text step and, for TypeSafe, the threshold 0.35 picked on development, not the default 0.5). On RAGTruth the development runs agreed on 48%, 48% and 50% of 60 cases, and the holdouts are incomplete. See [Wave 3](../examples/metric-recipes/results/README.md#hybrid-faithfulness-with-claims).
- `fallback` is an optional text `ModelClient`. See [Fallback](#fallback). There is no default.
- `threshold` is the yes probability at which a check passes. It is a number above 0 and at most 1, checked when the judge is made; the default is 0.5, as in DeepEval's `P(yes) >= 0.5` for yes/no verdicts. It covers the `sentences` checks and the answer-relevance checks. Claims do not use it: they use the fixed [claim band](#claims), and `threshold` with `items: 'claims'` is refused: `hybrid.threshold is not available: items 'claims' decides by a fixed band`. [Calibration](calibration.md#choosing-the-threshold) picks it on development data for `sentences` and pins it in the freeze.
- `scoreThreshold` (`score_threshold`) is for `items: 'claims'` only: the share of passing claims at which the verdict passes. It is a number above 0 and at most 1; the default is 0.5, DeepEval's default metric `threshold`.
- `penalizeAmbiguousClaims` (`penalize_ambiguous_claims`) is for `items: 'claims'` only, a boolean, default `false`: a claim with the verdict `idk` fails too. It is DeepEval's `penalize_ambiguous_claims`.
- Another option for another recipe is refused when the judge is made, naming the option and its value.
- `name` defaults to the metric ID.
- Hybrid does not accept `rubric`, `prompt`, `temperature`, or label options.
- Existing single-port judges keep their settings and identities.

The [metric evidence rules](judge-templates/README.md#evidence) apply before any call.

- A missing or blank answer is misuse in hybrid mode.
- The trial records an evidence error, not a verdict or judge identity, and makes no provider calls.
- Hybrid requires well-formed Unicode in the request and answer because the decision state is JSON.

### What matches DeepEval

Sources: [eval modes](https://deepeval.com/docs/evaluation-eval-modes), [faithfulness](https://deepeval.com/docs/metrics-faithfulness#hybrid), [answer relevancy](https://deepeval.com/docs/metrics-answer-relevancy#hybrid).

Faithfulness with `items: 'claims'` matches DeepEval in these rules:

1. **A three-way verdict per claim.** The decision client answers one yes/no question per claim, and the yes probability `p` gives the verdict: `p > 0.65` is `yes`, `p < 0.35` is `no`, and anything between is `idk` (DeepEval's `borderline`). The bands are constants of the recipe.
2. **A claim fails only on `no`.** `idk` passes, as DeepEval counts an ambiguous claim as faithful, unless `penalizeAmbiguousClaims` makes it fail (DeepEval's `penalize_ambiguous_claims`). A claim that the sources do not address gets `idk` from a model that is unsure, and passes.
3. **The score is the share of passing claims, and the verdict passes at `scoreThreshold`** (default 0.5, DeepEval's default `threshold`).
4. **An answer with no claim scores 1 and makes no decision call.** The extractor returns `{"items": []}`.
5. **A model decides when the decision client fails.** The faithfulness page says: "If a Jev call fails, the LLM makes that decision instead." Here the [fallback](#fallback) model decides.

Both recipes also match these:

- One yes/no question per item, sent in one request.
- Claims and statements are extracted by a model, may be paraphrased, and have no verbatim rule and no completeness check.
- The confidence of an answer is `abs(2p - 1)`, and the judge reports the least decisive one.

Not matched, with the reason:

- **No `truths_extraction_limit`.** DeepEval extracts truths from the retrieval context first. This judge decides each claim against the numbered sources directly, so there is no truths step to limit.
- **The band is for claims only.** `items: 'sentences'` and answer relevance decide each check at the single yes line `threshold` (0.5), as the eval-modes page does for yes/no verdicts, and every item must pass; answer relevance also needs its coverage question to pass. DeepEval's metric pages give the 0.35 and 0.65 band for statements too, but this judge has no third state for them.
- **The fallback runs per request.** A failed decision request goes to the fallback model as one request. The pages say "per Jev call" and no more, so this is our reading of a call.
- **The fallback answers `yes`, `no` or `idk`.** The pages do not say how the LLM answers in a fallback. We use the three verdicts of the claim band, so a fallback claim keeps the same rules as a decided one. The answers carry probability 1, 0 and 0.5.
- **No `strict_mode`, `include_reason`, `verbose_mode`, `async_mode`, `flaky` or `evaluation_template`.** The reason is built from counts, not written by a model, and the prompts are versioned files; a changed prompt is a new version.

### Sentences

With `items: 'sentences'`, faithfulness items are the sentences of the answer. One rule defines them, and [`fixtures/decisions/sentences.json`](fixtures/decisions/sentences.json) pins it for both languages.

1. Split the answer at `\r\n`, `\r` and `\n`. Each line is split on its own, so a list item or a heading is never joined to the next line.
2. In a line, a sentence ends after a **terminator**: a run of `.`, `!` or `?`, then any `"`, `'`, `’`, `”`, `)` or `]`. It ends there only when spaces or tabs and a character other than `a` to `z` or a digit follow, or when the line ends.
3. A terminator does not end a sentence when the text since the start of the sentence, trimmed, is only ASCII digits or one ASCII letter: a list marker (`1.`, `a.`) or an initial (`J.`).
4. Trim each sentence with the ECMAScript whitespace set of `trimText` and drop empty ones.

Only these ASCII characters count, so decimals (`3.14`), abbreviations before a lowercase word or a digit (`e.g. a hammer`, `No. 5`) and text without a terminator never split, and a sentence in a script with other terminators stays one item. A title before a capital letter (`Dr. Smith`) does split: the extra item has no factual claim and passes, so it costs one weight-1 item and nothing else. A nonblank answer has at least one sentence.

An answer with more than 40 sentences is misuse before any call: `<prefix>: evidence.answer must have at most 40 sentences for case <id>, got <n>`. The cap comes from the longest answers of the calibration sets: the longest answer of the RAGTruth faithfulness fixture (60 development and 300 holdout cases) has 28 sentences (mean 6.4, 95th percentile 13), and the longest FRANK summary (20 and 100 cases) has 3. 40 leaves room above the longest answer and keeps the 40 item questions, about 21 KB, with the 32,000-byte evidence inside the 65,536-byte request limit of calibration.

### Extraction

The extractor sees only `{"answer": ...}` as a JSON user message. It uses a [versioned extraction template](generation-templates/README.md#files): `faithfulness-hybrid-claims` for claims, `answer-relevance-hybrid-extract` for statements.

- Text must be an unfenced JSON object with one `items` member (no duplicate keys); a structured object can be used with empty reply text.
- If both forms are provided, each must be valid and their item lists must match.
- Raw text and canonical structured JSON are limited to 65,536 UTF-8 bytes each.
- `items` has at most 40 claims or 16 statements, each a nonblank, well-formed Unicode string of at most 2,048 UTF-8 bytes.
- Faithfulness claims may be empty. A nonblank answer-relevance answer requires at least one statement, even if it is a refusal or a clarification.
- Items are the extractor's own words: there is no verbatim rule and no check that the items cover the answer.
- The judge never trims, truncates or rewrites extracted items.

### Recipe request

The [recipes](judge-templates/hybrid/recipes.v1.json) send one decision request, except for a claim list that is empty, which sends none.

- State holds only the full `request`, `answer`, ordered `items` with 1-based numeric `id` and `text`, and the original numbered `sources` for faithfulness.
- All are untrusted JSON data.
- The questions use only the fixed recipe text and item numbers.
- `q1`, `q2`, ... ask about each item in order. For claims, the question is whether the numbered sources support the claim. For sentences, it is whether every factual claim of the sentence is supported, and a sentence with no factual claim passes. Answer relevance adds `coverage`: whether the full answer addresses the request and all material subquestions.
- Answer order on the reply is immaterial; names and kinds must match the request exactly.

### Claims

With `items: 'claims'`, the yes probability `p` of a claim question gives its **verdict**:

| Yes probability     | Verdict | Fails the claim                     |
| ------------------- | ------- | ----------------------------------- |
| `p > 0.65`          | `yes`   | no                                  |
| `0.35 <= p <= 0.65` | `idk`   | only with `penalizeAmbiguousClaims` |
| `p < 0.35`          | `no`    | yes                                 |

The edges belong to `idk`: 0.35 and 0.65 are `idk`, and a value just below 0.35 is `no`. [`fixtures/decisions/hybrid.json`](fixtures/decisions/hybrid.json) pins the edges and the option for both languages. The bands `yesAbove` and `noBelow` are fields of the recipe; they are not options.

### Value and verdict

The value is the share of items that pass.

- Every item has weight 1; an empty claim list has value 1.
- With `items: 'claims'`, an item passes unless its verdict fails it (see the table), and the verdict passes when the value is at least `scoreThreshold`.
- With `items: 'sentences'`, a check passes at a yes probability of at least `threshold`, a sentence that makes several claims passes only if every claim in it is supported, and the verdict passes only if every item passes.
- For answer relevance, every item and the coverage question must pass at `threshold` for the verdict to pass; a negative judgment is a quality failure even at value 1.
- The reason gives counts and failed question names, not excerpts.
- `data.questions` keeps each name, yes/no probabilities, confidence `abs(2*p - 1)` and `passed`. With claims each row also has its `verdict` (`yes`, `no` or `idk`).
- `data.confidence` is the minimum across all the questions, or 1 when there are none.

### Fallback

When `fallback` is set and the decision request fails, the fallback model decides every question in one request. Without `fallback`, a failed decision request is an infrastructure error as before.

- A failed request is a model error, an unreadable decision reply, or a reply that does not answer every question once. Misuse, evidence errors, extraction errors and an aborted trial never use the fallback.
- The fallback gets one call with the [`hybrid-fallback-decision`](generation-templates/README.md#files) template. The user message is `{"questions": [{"name": ..., "text": ...}, ...], "state": ...}` with the questions of the decision request, and the reply is `{"answers": [{"name": ..., "answer": "yes" | "no" | "idk"}, ...]}` with one answer for each question name, once.
- `yes` is probability 1, `no` is 0 and `idk` is 0.5, so each such item has confidence `abs(2p - 1)` of 1 or 0. The recipe's own rules then apply: claims use the band, so `idk` is `idk`; the other checks use `threshold`.
- A case that the fallback decided has `data.fallback`: `{ model, error: { name, message } }`. `model` is the model that answered the fallback call. `error` is the name and message of the decision error, as the diagnostics of the judge show it: `InfrastructureError` and `hybrid decisions: judge model call failed: ...`. The text is as redacted as any decision diagnostic. A case that no fallback decided has no `data.fallback`.
- `data.judge.decisionReplyModel` is the fallback's model for a case that the fallback decided.
- An unreadable fallback reply, or a failed fallback call, is an infrastructure error of the stage `hybrid fallback`.
- Usage from the extractor, the decision client and the fallback counts toward the budget, including usage that a failed decision call reports.

### Identity

The scorer version and `data.judge.template` are `faithfulness-hybrid@1` or `answer-relevance-hybrid@1`.

- The record has `promptSource: "built-in"` and uses `sha256:`-prefixed canonical JSON hashes.
- Its template hash binds the original metric and the extractor template when the judge extracts.
- The prompt hash binds the decision patterns, the static extractor messages when the judge extracts and, when `fallback` is set, the static fallback messages.
- The settings hash binds the mode, the recipe (with its bands) and the settings that the judge uses (`threshold`, or `scoreThreshold` and `penalizeAmbiguousClaims` for claims), `items` for faithfulness (`'claims'` or `'sentences'`), the template and prompt hashes, the evidence rule, the decision client ID and, when set, the extractor ID and the fallback ID. The settings hash describes the configuration only: no reply model is in it.
- `fallback` in the record is the fallback ID. It is absent when the judge has no fallback, so the identity tells whether fallback is allowed.
- `model` is the extractor ID when the judge extracts and the decision client ID otherwise.
- The models that answered a case are separate fields: `replyModel` (the extractor's, absent when the judge does not extract) and `decisionReplyModel` (the decision client's, or the fallback's when the fallback decided the case; absent when no decision was needed). A case with no claim or a fallback case has the same `settingsHash` as a decided case, so `calibrate` takes them together. A real change of reply model shows in `compare`, which reports the set of `replyModel` values and the set of `decisionReplyModel` values of a series ([CLI](cli.md)), and in the calibration freeze, which pins the observed reply models.
- Item counts, expanded questions and evidence are not in these hashes or any other join field.
- A missing or blank answer makes no contribution to judge identity, including in a mixed calibration report.
- Nothing is published yet, so the extractor templates and recipes change in place; after the first publish a change needs a new version.

### Errors

Malformed, oversized or incomplete extraction, invalid decisions and provider errors produce an infrastructure error that names the stage (`hybrid extraction`, `hybrid decisions` or `hybrid fallback`).

- Report valid known usage from every stage, including valid usage from a recognizable extractor reply before rejecting its text, model, or payload.
- A malformed JSON diagnostic does not echo the reply text or retain a raw parse cause.
- There is no partial score. A fallback replaces a failed decision stage; it never completes a half-finished one.
- Both calls share one trial deadline and use their client's existing retry policy.
- An abort or cancellation prevents a subsequent stage.
- [Shared fixtures](fixtures/decisions/hybrid.json) exercise both APIs with fake clients; they do not measure model accuracy.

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
