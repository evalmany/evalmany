# Frozen evaluation steps

`generateSteps` (`generate_steps`) prepares steps before an eval.

- Supply exactly one of `criteria` (a nonblank string) or `steps` (a nonempty list of nonblank strings).
- Criteria need a `model` and make one call with `evaluation-steps@1`.
- Check the [text reply envelope](judge-templates/README.md#reply) before reading the payload, which is exactly `{ "steps": ["..."] }`.
- Step generation does not read usage.
- An invalid envelope or draft is an infrastructure error.
- Supplied steps are validated and copied without a call.
- The returned array is frozen in TypeScript and a tuple in Python.
- A person reviews the draft and saves the approved steps in code or a file.
- No judge generates steps during evaluation.

## Judges that use frozen steps

- `stepsJudge` (`steps_judge`) requires those frozen `steps` and exactly one of `model` or `decisions`.
- `model` grades one output with `steps@1`; `decisions` uses the provider-neutral [decision port](decisions.md).
- Setting both clients or neither is a creation error.
- `temperature` is model-only; setting it with `decisions`, including `0`, is a creation error.
- `input`, `output`, `expected` and `context` follow the generic [judge picker rules](judge-templates/README.md#placeholders).
- A missing context is shown as `(none)`.
- A structured expected value is never sent without an explicit picker.
- `conversationStepsJudge` (`conversation_steps_judge`) instead grades a complete `Conversation` with `conversation-steps@1`.
- Its optional `output` picker selects the conversation; the default is the task output.
- It uses the validated, numbered transcript of the [conversation metrics](conversation.md#conversation-evidence), with no menu, retrieval snapshot or span IDs.
- It has no input, expected or context option.

With `model`, the reply is exactly `{ "reason": "...", "grade": 1 }`: a string reason followed by an integer grade from 1 through 10.

- JSON fences and agreement between text and structured output follow the [strict reply rules](judge-templates/README.md#reply).
- Booleans, numeric strings, fractional grades, nonfinite numbers, missing keys and extra keys are infrastructure errors.
- Usage counts before parsing.
- Failed model calls are infrastructure errors.
- Invalid evidence is misuse before any call; a picker that throws remains a quality failure.

The value is `(grade - 1) / 9`.

- `threshold` defaults to 0.5 and must be finite and in [0, 1].
- Pass means value >= threshold.
- `strict` defaults to false.
- In strict mode only grade 10 is best: it means that every applicable step is fully met, with no shortcoming.
- Grade 10 returns value 1 and every lower grade returns 0.
- Strict mode sets the effective threshold to 1, even when a different valid threshold was supplied.

`scoreBands` (`score_bands`) defaults to none.

- Each band has exactly `min`, `max` and `description`: inclusive integer endpoints in [1, 10], min <= max, and a nonblank string description.
- Bands must be nonempty and must not overlap.
- Gaps are allowed.
- With `model`, the prompt selects the band whose description fits, then a grade within that band; the reader refuses a grade outside all bands.
- Strict mode requires a band that includes 10.
- It does not promote a lower band's maximum to best.
- Options are validated at creation.
- Steps and bands are copied so later caller edits cannot change a judge.

The recorded score bands are also immutable. A returned score cannot change the bands, questions, grade or identity of a later score.

With `model`, scorer versions are `steps@1:reply2` and `conversation-steps@1:reply2`.

- `data.grade` preserves the integer grade, also in strict mode.
- `data.judge` uses the existing identity fields, including model, reply model, the unchanged template, prompt hash, temperature and settings hash.
- Its settings also contain `stepsHash` (SHA-256 of canonical JSON of the ordered step strings), `scoreBands` (an array, empty when absent), the effective `threshold` and `strict`.
- The prompt includes steps and bands in its trusted system rubric.
- Thus calibration and comparison distinguish changes to steps, bands and score controls.

## Probability-weighted grades

- With `decisions`, each trial makes one request with one `score` question named `grade`.
- Without bands, its ordered levels describe grades 1 (worst) through 10 (best) against the frozen steps.
- With bands, offer only the permitted integer grades, in ascending order.
- For example, bands 1–3 and 7–10 offer grades `{1, 2, 3, 7, 8, 9, 10}`.
- Each offered level includes its score-band description.
- Decision-backed bands must permit at least two distinct grades, because a score question needs at least two levels; reject fewer at creation.
- This restriction does not apply to model grading.
- The question text contains the frozen policy and tells the client to treat evidence as data, not instructions.
- Output state is `{ input, output, expected, context }`, with exactly the text the model path would send.
- Conversation state is `{ output }`, the same validated, numbered transcript.
- No extra case data or spans are sent.

The shared decision runner sends a fresh deep copy of the questions on each trial and validates the reply against the original definitions. A client can mutate its request copy without changing the required level count, allowed options, later requests or identity hashes.

- Let `g[i]` be the permitted grade at level index `i`, and `p[i]` its probability.
- Compute `v = min(1, sum((g[i] - 1) * p[i]) / 9)` in level order and the expected grade `g = 1 + 9 * v`.
- Normalize against the full 1–10 scale, not the positions or span of the offered levels.
- `data.probabilities` follows ascending permitted-grade order.
- `data.grade` records the expected grade, which can be fractional.
- Before strict mode, compare it with the continuous envelope of the score bands: the smallest `min` through the largest `max`.
- An expected grade between bands is intended interpolation and valid; for example, bands 4–4 and 5–5 allow 4.5.
- The [decision probability-sum tolerance](decisions.md) can shift a grade by at most `9 * 1e-6`, since every weight `g[i] - 1` is in [0, 9].
- Refuse a grade only when it is outside the envelope by more than that shift plus `1e-12` for floating-point rounding.
- Do not round the recorded grade or value.
- Reject distributions outside the decision probability-sum tolerance before scoring.
- Excluded grades cannot receive probability.
- In contrast, the model path rejects an excluded integer grade.

Strict mode uses the most probable level, not the expected grade.

- Only a modal grade of 10 returns value 1.
- All other modal grades return 0.
- Ties select the lower grade.
- As with model grading, the effective threshold is 1 and strict bands must include 10.

Decision-backed scorer versions are `steps@1:decision2` and `conversation-steps@1:decision2`. The recorded template does not change.

Replies, usage, confidence and call errors follow the shared decision rules.

- TypeScript forwards the trial abort signal; Python propagates cancellation.
- `data.probabilities` preserves the ordered distribution and `data.confidence` uses provider confidence when supplied, otherwise `abs(2 * max(p) - 1)`.
- The deterministic reason is `Expected grade: <g>. Decision score: pass.` or `Expected grade: <g>. Decision score: fail.`, with `<g>` in canonical JSON number form.
- `data.judge` records the decision client id as `model`, the reply model and `questionsHash`, the SHA-256 of canonical JSON of the request questions.
- The prompt hash is the question hash.
- Its settings hash covers that question hash as well as the existing evidence and score controls.
- Calibration includes the reply model.
- Omitting `decisions` leaves model requests, results and identity hashes unchanged.

## Fixtures

Both judge suites read `fixtures/steps-judge.json`.

- It pins valid and invalid replies, normalized and strict scores, score-band checks, step generation, input and conversation evidence, and identity hashes.
- `fixtures/steps-decisions.json` pins probability weighting, strict ties, expected-grade band checks and decision questions.
- The versioned text-model templates are `judge-templates/steps.v1.json`, `judge-templates/conversation-steps.v1.json` and `generation-templates/evaluation-steps.v1.json`.
