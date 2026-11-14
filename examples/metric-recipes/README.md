# Metric recipe calibration

Run the optional metric templates against original fictional MIT labels, with a model that you supply. The commands can make paid model calls and never run in CI. The result is a smoke calibration, not a measure of accuracy.

From the repository root, after `pnpm install`, `uv sync` and `pnpm build`, write a module that exports `model` and `settings`. `settings` is a flat JSON object of the non-secret provider settings; its optional `temperature` (`null` means none) also goes to each judge.

```js
// my-judge.mjs: a core ModelClient (TypeScript). Python: trialkit.judge.from_function.
import { fromFunction } from '@trialkit/core';

export const settings = { temperature: 0.2 };
export const model = fromFunction('my-provider:my-model', async (request, signal) => {
  // Send request.messages and request.jsonSchema to your provider; return { text, model, json?, usage? }.
});
```

```sh
# Paid, explicit opt-in. The supplied modules are yours, not repository fixtures.
node examples/metric-recipes/calibrate.ts ./my-judge.mjs development ./metrics-freeze.json ./metrics-development.json
uv run --no-sync python examples/metric-recipes/calibrate.py ./my_judge.py development ./metrics-freeze-py.json ./metrics-development-py.json

# Freeze the recipes and settings before you inspect holdout results.
node examples/metric-recipes/calibrate.ts ./my-judge.mjs holdout ./metrics-freeze.json ./metrics-holdout.json
uv run --no-sync python examples/metric-recipes/calibrate.py ./my_judge.py holdout ./metrics-freeze-py.json ./metrics-holdout-py.json
```

- **Freeze.** Development writes the freeze file before the first model call. Holdout refuses a changed model, settings, template, fixture bytes, or hash of the requests that the judges send (rubric, labels, selected evidence and temperature). Do not tune on holdout: revise a recipe with a new development freeze and report path.
- **Report.** The command reserves a new report file after it loads the module and checks the settings, and before the first call. It refuses an existing entry, also a dangling symlink, and never unlinks it. A report holds, for each recipe, agreement, kappa (`null` when undefined), confusion, one result for each case, disagreements, errors and usage, with the models, settings and hashes of the freeze. A failed run writes `error` and `completed` through the reserved handle and exits non-zero. [The fixture contract](../../spec/README.md#metric-recipe-calibration) defines the report.
- **Limits.** Each of the 28 recipes has six cases in a split, so a run makes 168 calls, and it needs full `n` and zero errors. Before any call, a local fake model sends every case of both splits through the real judge. No request may have more than 65,536 UTF-8 bytes, and nothing is trimmed.

`recipes.ts` and `recipes.py` hold the table of recipes: the template, the evidence that its judge selects, the projection of a turn recipe and the checks of a fixture. Every recipe grades with `metricJudge` and a version 2 metric, whose `evidence` function selects the fields: the ten grounding and output-quality recipes, the five agent-process recipes, the six conversation recipes, the two targeted conversation recipes, the four turn applications of four of the metrics and the tool-use application. Task completion, tool appropriateness, step efficiency and plan adherence also grade the `spans` of their case, which `calibrate` replays, so no evidence field names them; plan quality grades the plan text. A conversation recipe reads `output.conversation`. A targeted recipe (`conversation-turn-knowledge-retention` and `conversation-turn-role-adherence`) also gives `input.targetTurnId` as the `target` of its metric, so that only that reply is graded. A turn recipe calls `retrievalTurns` or `toolDecisions` of the judge package and keeps the decision that `input.targetTurnId` names, as a child case. `calibrate.ts` and `calibrate.py` are the command. The tests are in `test/`: `pnpm --filter example-metric-recipes test`.

Definitions and data contracts: [judge templates](../../spec/judge-templates/README.md#metric-templates), [fixture contract](../../spec/README.md#metric-recipe-calibration), [TypeScript API](../../packages/judge/README.md#metric-judges), [Python API](../../python/judge/README.md#metric-judges).
