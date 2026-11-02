// Runs the eval on each model and prints what each model did. A comparison is a measurement, not a
// gate: a case that one model fails is a result. The exit code is 1 only when a run did not finish.
//
//   node scripts/compare.ts            replay: the cassettes answer. No network, no key, no fee.
//   node scripts/compare.ts --live     live: real calls. Needs OPENROUTER_API_KEY. Costs money.
//   node scripts/compare.ts --record   live, and each reply goes into `cassettes/`. The record of each
//                                      run goes into `history/<model>/`. Costs money.
//
// Needs Node.js 22.18 or later: it runs TypeScript directly.
import { consoleReporter } from '@trialkit/core';
import { jsonlFile } from '@trialkit/core/node';
import { compareModels, historyDir, withoutVerdict } from '../compare-models.ts';
import type { Mode } from '../openrouter.ts';

const MODES = new Map<string | undefined, Mode>([
  [undefined, 'replay'],
  ['--live', 'live'],
  ['--record', 'record'],
]);
const [flag, ...extra] = process.argv.slice(2);
const mode = MODES.get(flag);
if (mode === undefined || extra.length > 0) {
  console.error('usage: node scripts/compare.ts [--live | --record]');
  process.exit(2);
}

const results = await compareModels(mode, (model) =>
  mode === 'record'
    ? [consoleReporter(), jsonlFile({ dir: historyDir(model) })]
    : [consoleReporter()],
);

const problems = Object.entries(results).flatMap(([model, result]) =>
  [...withoutVerdict(result), ...result.reporterErrors.map((error) => error.message)].map(
    (problem) => `${model}: ${problem}`,
  ),
);
for (const problem of problems) console.error(problem);
process.exitCode = problems.length > 0 ? 1 : 0;
