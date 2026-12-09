import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { runEval } from '@trialkit/core';
import { jsonlFile } from '@trialkit/core/node';
import { expect, it } from 'vitest';
import { compareRuns, readHistory } from '../src/index.js';
import { withTempDir } from './helpers.js';

interface Fixture {
  judge: Record<string, string>;
  runs: Record<string, Record<string, string>[]>;
  comparisons: {
    base: string;
    head: string;
    differences: { name: string; base: string; head: string }[];
  }[];
}

const fixture = JSON.parse(
  readFileSync(
    new URL('../../../spec/fixtures/cli/judge-reply-models.json', import.meta.url),
    'utf8',
  ),
) as Fixture;

/** A run with one score for each case; the score carries the judge fields of its case. */
async function historyOf(dir: string, name: string) {
  const cases = fixture.runs[name] ?? [];
  const runDir = join(dir, name.replaceAll(' ', '-'));
  await runEval(
    {
      name: 'judged',
      dataset: { cases: cases.map((_, index) => ({ id: `c${index}`, input: String(index) })) },
      task: (input: string) => input,
      scorers: [
        {
          name: 'faithfulness',
          version: 'faithfulness-hybrid@1',
          score: ({ evalCase }) => ({
            value: 1,
            pass: true,
            data: { judge: { ...fixture.judge, ...cases[Number(evalCase.id.slice(1))] } },
          }),
        },
      ],
    },
    { reporters: [jsonlFile({ dir: runDir })] },
  );
  return (await readHistory([runDir])).runs;
}

it.each(fixture.comparisons.map((row) => [`${row.base} → ${row.head}`, row] as const))(
  'compares the reply models as a set per series: %s',
  (_name, row) =>
    withTempDir('trialkit-reply-models-', async (dir) => {
      const base = await historyOf(dir, row.base);
      const head = await historyOf(dir, row.head);
      const differences = compareRuns(base, head).evals[0]?.differences ?? [];
      expect(differences).toEqual(
        row.differences.map((difference) => ({ kind: 'judge', ...difference })),
      );
    }),
);
