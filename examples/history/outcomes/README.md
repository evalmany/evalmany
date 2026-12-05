# Offline pull-request outcomes

These histories produce the comments in [What a reviewer sees on a pull request](../../../docs/guide.md#what-a-reviewer-sees-on-a-pull-request). A fake HTTP provider supplies the baseline replies, the quality regression and HTTP 503. The prompt-edit run changes the app's login prompt, not the case input, then uses `replayFetch` against the baseline cassette. Its changed request has no recording. No command calls a provider or needs a key.

Run from the repository root, after `pnpm build`:

```sh
node examples/history/outcomes/generate.mjs
pnpm docs:reports
pnpm exec vitest run scripts/test/pr-outcomes.test.mjs --maxWorkers=1
```

- `inputs.json` defines three fixed case inputs, one tagged `regression`, and the app's original and edited prompts. The policy requests three trials per case; an infrastructure error stops that case.
- `generate.mjs` runs the public core and replay APIs. It writes `cassette.json` and `base/`, `regression/`, `provider-outage/` and `replay-miss/`. It fixes only run ids, timestamps and durations so the files are reproducible. `withoutStacks` removes error stacks, including causes.
- The test rebuilds the committed files, checks each gate reason and confirms that HTTP 503 and replay 404 are infrastructure `error`, not `fail`. It checks that every case input hash stays the same. This cassette records fake replies; a person must run the app's documented recording command for a real provider.

### Regression

<!-- report:start pr-regression -->

<!-- Written by pnpm docs:reports from examples/history/outcomes/base and examples/history/outcomes/regression. Do not edit it: change the history. -->

The output of `trialkit compare examples/history/outcomes/base examples/history/outcomes/regression --by model --format markdown --fail-on-regression`:

#### trialkit compare

Total coverage: 3 of 3 baseline cases compared (0 input changed, 0 removed, 0 added, 0 uncounted).

- pr-outcomes · local:fake-model: 3 of 3 baseline cases compared (0 input changed, 0 removed, 0 added, 0 uncounted).

1 eval compared; 1 series failed the gate: quality regression. Runs are paired by eval name and by the label model. A change is head minus base, in percentage points (pp), with its 95% interval.

##### pr-outcomes · local:fake-model

Coverage: 3 of 3 baseline cases compared (0 input changed, 0 removed, 0 added, 0 uncounted).

Gate failed: quality regression. 1 case tagged regression changed from pass to fail (refund).

- Base: run pr-outcomes-base, started 2026-11-27 00:00 UTC
- Head: run pr-outcomes-regression, started 2026-11-27 00:01 UTC

1 case changed outcome (outcome, passed / counted trials), gate failures first:

| Case   | Base       | Head       | Kind                   |
| :----- | :--------- | :--------- | :--------------------- |
| refund | pass (3/3) | fail (0/3) | regression (p = 0.050) |

p: one-sided Fisher exact p-value, conditional on fixed counts and exchangeable trials under the null. Replayed or dependent trials need not satisfy this assumption. Descriptive only, not a gate; a large p-value does not establish noise.

Paired mean case trial pass rate (equal case weights; 95% interval for new cases, not trial noise):

| Scope          |                       Base |                      Head |              Change (95% CI) |
| :------------- | -------------------------: | ------------------------: | ---------------------------: |
| All cases      | 100.0% (3 cases, 9 trials) | 66.7% (3 cases, 9 trials) |    -33.3 pp (-72.6 to +32.6) |
| Tag regression |  100.0% (1 case, 3 trials) |   0.0% (1 case, 3 trials) | -100.0 pp (-100.0 to +100.0) |

<!-- report:end -->

`quality regression` means the tagged `refund` case now fails, even though the paired interval alone does not fail the gate. Fix the change or justify the regression in review; do not re-run hoping for green.

### Provider outage

<!-- report:start pr-provider-outage -->

<!-- Written by pnpm docs:reports from examples/history/outcomes/base and examples/history/outcomes/provider-outage. Do not edit it: change the history. -->

The output of `trialkit compare examples/history/outcomes/base examples/history/outcomes/provider-outage --by model --format markdown --fail-on-regression`:

#### trialkit compare

Total coverage: 2 of 3 baseline cases compared (0 input changed, 0 removed, 0 added, 1 uncounted).

- pr-outcomes · local:fake-model: 2 of 3 baseline cases compared (0 input changed, 0 removed, 0 added, 1 uncounted).

1 eval compared; 1 series failed the gate: errors (infrastructure), coverage. Runs are paired by eval name and by the label model. A change is head minus base, in percentage points (pp), with its 95% interval.

##### pr-outcomes · local:fake-model

Coverage: 2 of 3 baseline cases compared (0 input changed, 0 removed, 0 added, 1 uncounted).

Gate failed: errors (infrastructure), coverage. 1 case ended in error in head (login); baseline coverage 66.7% is below 80.0%.

The paired rate gate cannot fail with at most two paired cases, even on a drop from 100% to 0%. Tag must-pass cases regression or use --gate-flips all.

- Base: run pr-outcomes-base, started 2026-11-27 00:00 UTC
- Head: run pr-outcomes-provider-outage, started 2026-11-27 00:01 UTC

Cases that did not pass or fail in both runs, so the rates leave them out: login.

1 case changed outcome (outcome, passed / counted trials), gate failures first:

| Case  | Base       | Head                 | Kind    |
| :---- | :--------- | :------------------- | :------ |
| login | pass (3/3) | error (0/0, 1 error) | errored |

Errors recorded in head:

| Case or check | Error                                                 |
| :------------ | :---------------------------------------------------- |
| case login    | infrastructure: Error: HTTP 503: Provider unavailable |

Paired mean case trial pass rate (equal case weights; 95% interval for new cases, not trial noise):

| Scope          |                       Base |                       Head |           Change (95% CI) |
| :------------- | -------------------------: | -------------------------: | ------------------------: |
| All cases      | 100.0% (2 cases, 6 trials) | 100.0% (2 cases, 6 trials) |   0.0 pp (-49.0 to +49.0) |
| Tag regression |  100.0% (1 case, 3 trials) |  100.0% (1 case, 3 trials) | 0.0 pp (-100.0 to +100.0) |

<!-- report:end -->

`errors (infrastructure)` names the HTTP 503 recorded for `login`: the former verdict became `error`, not `fail`, and the lost verdict also lowers coverage. Re-run when the provider is back; this is not a quality regression.

### Replay miss after a prompt edit

<!-- report:start pr-replay-miss -->

<!-- Written by pnpm docs:reports from examples/history/outcomes/base and examples/history/outcomes/replay-miss. Do not edit it: change the history. -->

The output of `trialkit compare examples/history/outcomes/base examples/history/outcomes/replay-miss --by model --format markdown --fail-on-regression`:

#### trialkit compare

Total coverage: 2 of 3 baseline cases compared (0 input changed, 0 removed, 0 added, 1 uncounted).

- pr-outcomes · local:fake-model: 2 of 3 baseline cases compared (0 input changed, 0 removed, 0 added, 1 uncounted).

1 eval compared; 1 series failed the gate: errors (infrastructure), coverage. Runs are paired by eval name and by the label model. A change is head minus base, in percentage points (pp), with its 95% interval.

##### pr-outcomes · local:fake-model

Coverage: 2 of 3 baseline cases compared (0 input changed, 0 removed, 0 added, 1 uncounted).

Gate failed: errors (infrastructure), coverage. 1 case ended in error in head (login); baseline coverage 66.7% is below 80.0%.

The paired rate gate cannot fail with at most two paired cases, even on a drop from 100% to 0%. Tag must-pass cases regression or use --gate-flips all.

- Base: run pr-outcomes-base, started 2026-11-27 00:00 UTC
- Head: run pr-outcomes-replay-miss, started 2026-11-27 00:01 UTC
- Config that differs: loginPrompt: Return the support category. → sha256:90af85a144c0…

Cases that did not pass or fail in both runs, so the rates leave them out: login.

1 case changed outcome (outcome, passed / counted trials), gate failures first:

| Case  | Base       | Head                 | Kind    |
| :---- | :--------- | :------------------- | :------ |
| login | pass (3/3) | error (0/0, 1 error) | errored |

Errors recorded in head:

| Case or check | Error                                                                                                            |
| :------------ | :--------------------------------------------------------------------------------------------------------------- |
| case login    | infrastructure: Error: HTTP 404: {"error":{"message":"No recording matches POST https://outcomes.invalid\[path\] |

Paired mean case trial pass rate (equal case weights; 95% interval for new cases, not trial noise):

| Scope          |                       Base |                       Head |           Change (95% CI) |
| :------------- | -------------------------: | -------------------------: | ------------------------: |
| All cases      | 100.0% (2 cases, 6 trials) | 100.0% (2 cases, 6 trials) |   0.0 pp (-49.0 to +49.0) |
| Tag regression |  100.0% (1 case, 3 trials) |  100.0% (1 case, 3 trials) | 0.0 pp (-100.0 to +100.0) |

<!-- report:end -->

`errors (infrastructure)` names the replay 404: the app's login prompt changed, but the case input and its hash did not, so the new model request has no recorded reply. Have a person run the app's documented `pnpm record` command with its provider key ([the paid command in `examples/minimal`](../../minimal/README.md)), commit the cassette and let the comparison run again.
