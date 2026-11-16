import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { type CaseMarks, createTestSuite } from '../src/adapter.js';
import { canonicalCases, datasetHash } from '../src/hash.js';
import { casesFromRows, type Dataset, type EvalCase, runEval } from '../src/index.js';
import { readSpec, revive } from './helpers.js';

const fixture = readSpec<{
  cases: { why: string; marks: Record<string, unknown>; valid: boolean }[];
  invalidMetadataHash: { dataset: Dataset<unknown>; canonical: string };
}>('fixtures/case-marks.json');

async function accepted(action: () => unknown): Promise<boolean> {
  try {
    await action();
    return true;
  } catch (error) {
    expect(error).toBeInstanceOf(TypeError);
    return false;
  }
}

describe('shared case marks', () => {
  it.each(fixture.cases)('$why has one verdict for every entry point', async (row) => {
    const marks = revive(row.marks) as Record<string, unknown>;
    const evalCase = { id: 'case', input: 1, ...marks } as EvalCase<number>;
    const definition = {
      name: `marks-${row.why}`,
      dataset: { cases: [evalCase] },
      task: (input: number) => input,
      scorers: [{ name: 'ok', version: '1', score: () => ({ value: 1, pass: true }) }],
    };
    const verdicts = await Promise.all([
      accepted(() => runEval(definition)),
      accepted(() =>
        createTestSuite(definition.name, { task: definition.task }, (declare) => {
          declare('case', marks as CaseMarks, () => {});
        }),
      ),
      accepted(() => casesFromRows([evalCase], { source: 'fixture' })),
    ]);
    expect(verdicts).toEqual([row.valid, row.valid, row.valid]);
  });

  it('hashes even invalid empty-string metadata as the shared canonical text', async () => {
    const { dataset, canonical } = fixture.invalidMetadataHash;
    expect(canonicalCases(dataset)).toBe(canonical);
    const hash = `sha256:${createHash('sha256').update(canonical).digest('hex')}`;
    expect(await datasetHash(dataset)).toBe(hash);
  });
});
