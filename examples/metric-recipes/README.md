# Metric recipe calibration

Run a smoke calibration of the optional metric templates against original fictional MIT labels. A person supplies the model; these commands can incur paid model calls and never run in CI.

From the repository root, after `pnpm install`, `uv sync` and `pnpm build`, supply a local module that exports `model` and `settings`. TypeScript uses a core `ModelClient`; Python uses `trialkit.judge.ModelClient`. `settings` is a plain, flat JSON object that records the supplied model's non-secret provider settings. Its keys and string values must be well-formed Unicode strings, with no lone surrogates. Values can also be finite numbers, booleans or null. Nested objects, arrays, functions, `toJSON` hooks and `undefined` are refused. TypeScript also refuses symbol keys and non-enumerable own properties. Optional `temperature` is also passed to each judge. The command validates and copies settings immediately after module load, before report reservation or model calls. Invalid settings name the key and value in the error. Use `{}` when no setting is supplied. Never include API keys in settings.

```sh
# Paid, explicit opt-in. The supplied modules are yours, not repository fixtures.
node examples/metric-recipes/calibrate.ts ./my-judge.mjs development ./metrics-freeze.json ./metrics-development.json
uv run --no-sync python examples/metric-recipes/calibrate.py ./my_judge.py development ./metrics-freeze-py.json ./metrics-development-py.json

# Freeze the recipe and settings before you inspect holdout results.
node examples/metric-recipes/calibrate.ts ./my-judge.mjs holdout ./metrics-freeze.json ./metrics-holdout.json
uv run --no-sync python examples/metric-recipes/calibrate.py ./my_judge.py holdout ./metrics-freeze-py.json ./metrics-holdout-py.json
```

- Development creates the freeze file before model calls. Holdout requires it and refuses changes to model/settings, complete template text, system-prompt hash or fixture revision/bytes. To revise a recipe during development, use a new development freeze and report path. Do not tune on holdout. After module loading and settings validation, the command reserves a new report file before model calls and writes through that handle. Existing entries, including dangling symlinks, are refused. It never unlinks the report path, so a replacement is left unchanged.
- Each split has six cases per recipe. Successful reports retain agreement, kappa, confusion, disagreements, errors, usage, client/reply models, settings, template/prompt hashes and fixture revisions. Undefined agreement or kappa is JSON `null`. Full `n` and zero errors are required. Module loading and settings errors create no report. After reservation, a failed command writes `error` and `completed` through the reserved handle and exits non-zero. It keeps `split` and the prepared snapshot: model, settings, template/prompt hashes and fixture revisions. Failures before snapshot preparation have no snapshot fields. Error text uses a fixed `Error` name and core's total value formatter; it does not read a thrown value's `name`. `completed` retains finished recipe reports, including incomplete results. Inspect every disagreement. Fake-model tests prove wiring, not accuracy. This tiny corpus is not population-level validation; use application-held-out data before gating.
- Select only the required question, answer, source and history fields. The recipes send no `expected`. Saved agent spans are replayed through `ctx.span` before scoring. Redact sources, turns, messages, arguments and tool results before sending them to a model. Reports can contain sensitive judge reasons; review them before sharing.

Definitions and data contracts: [judge templates](../../spec/judge-templates/README.md#optional-metric-recipes), [fixture contract](../../spec/README.md#metric-recipe-calibration), [TypeScript API](../../packages/judge/README.md#optional-metric-recipes), [Python API](../../python/judge/README.md#optional-metric-recipes).
