import { expect, it } from 'vitest';
import type { EvalCase } from '../src/index.js';
import { startRun } from '../src/run.js';
import { readSpec } from './helpers.js';

const identity = readSpec<{
  original: EvalCase<string, string>;
  replacements: EvalCase<string, string>[];
}>('fixtures/registered-case.json');

it.each(identity.replacements)(
  'uses the registered case for replacement %j',
  async (replacement) => {
    const inputs: string[] = [];
    const run = await startRun({
      name: 'registered case',
      dataset: { cases: [identity.original] },
      task: (input) => {
        inputs.push(input);
        return 'right';
      },
      scorers: [
        {
          name: 'equals',
          version: '1',
          score: ({ output, evalCase }) => ({
            value: Number(output === evalCase.expected),
            pass: output === evalCase.expected,
          }),
        },
      ],
    });
    const result = await run.runCase(replacement);
    const finished = await run.finish();
    expect(result.outcome).toBe('fail');
    expect(inputs).toEqual(['input']);
    expect(finished.summary.ok).toBe(false);
  },
);
