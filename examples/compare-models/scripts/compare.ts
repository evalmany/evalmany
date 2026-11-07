// A case that one model fails is a result. Exit code 1 only when a run did not finish.
import { parseArgs } from 'node:util';
import { consoleReporter } from '@trialkit/core';
import { jsonlFile } from '@trialkit/core/node';
import {
  compareModels,
  DEFAULT_SET,
  historyDir,
  isSetName,
  SETS,
  withoutStacks,
  withoutVerdict,
} from '../compare-models.ts';
import type { Mode } from '../openrouter.ts';

const USAGE = `usage: node scripts/compare.ts [--live | --record] [--set ${Object.keys(SETS).join(' | ')}]`;

function fail(problem: string): never {
  console.error(`${problem}\n${USAGE}`);
  process.exit(2);
}

function readOptions() {
  try {
    return parseArgs({
      options: {
        live: { type: 'boolean' },
        record: { type: 'boolean' },
        set: { type: 'string', default: DEFAULT_SET },
      },
    }).values;
  } catch (error) {
    return fail(error instanceof Error ? error.message : String(error));
  }
}

const { live, record, set } = readOptions();
if (live && record) fail('--live and --record exclude each other.');
if (!isSetName(set)) fail(`There is no set "${set}".`);
let mode: Mode = 'replay';
if (live) mode = 'live';
if (record) mode = 'record';

const results = await compareModels(set, mode, (model) =>
  mode === 'record'
    ? [consoleReporter(), withoutStacks(jsonlFile({ dir: historyDir(set, model) }))]
    : [consoleReporter()],
);

const problems = Object.entries(results).flatMap(([model, result]) =>
  [...withoutVerdict(result), ...result.reporterErrors.map((error) => error.message)].map(
    (problem) => `${model}: ${problem}`,
  ),
);
for (const problem of problems) console.error(problem);
process.exitCode = problems.length > 0 ? 1 : 0;
