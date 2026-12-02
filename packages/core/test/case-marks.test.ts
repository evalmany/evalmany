import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { type CaseMarks, createTestSuite } from '../src/adapter.js';
import { canonicalCases, datasetHash } from '../src/hash.js';
import { casesFromRows, type Dataset, type EvalCase, runEval } from '../src/index.js';
import { isolatedTests } from './adapter-support.js';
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

it.each(['runEval', 'describeEval', 'it.for', 'casesFromRows'] as const)(
  '%s keeps the one snapshot that it validates',
  async (entry) => {
    let tagReads = 0;
    let metadataReads = 0;
    let skipReads = 0;
    const tags = ['first'];
    Object.defineProperty(tags, '0', { get: () => (++tagReads === 1 ? 'first' : 0) });
    const marks = {
      tags,
      metadata: {
        get n() {
          return ++metadataReads;
        },
      },
      get skip() {
        return ++skipReads === 1 ? undefined : 'read again';
      },
    };
    const row = Object.defineProperties(
      { id: 'one', input: 1 },
      Object.getOwnPropertyDescriptors(marks),
    );
    let seen: unknown;
    const filter = (registered: EvalCase<unknown>) => {
      seen = registered;
      return true;
    };
    if (entry === 'casesFromRows') {
      [seen] = casesFromRows([row], { source: 'changing marks' });
    } else if (entry === 'runEval') {
      await runEval(
        {
          name: 'changing marks',
          dataset: { cases: [row] },
          task: (input) => input,
          scorers: [{ name: 'ok', version: '1', score: () => ({ value: 1, pass: true }) }],
        },
        { filter },
      );
    } else {
      const suite = createTestSuite(
        `changing marks ${entry}`,
        { task: (value) => value, filter },
        (declare) => {
          if (entry === 'it.for') declare.for([row])('$id', () => {});
          else declare('one', marks as CaseMarks, () => {});
        },
      );
      try {
        expect((await isolatedTests(suite)[0]?.run())?.status).toBe('pass');
      } finally {
        await suite.close();
      }
    }
    expect(seen).toMatchObject({ id: 'one', tags: ['first'], metadata: { n: 1 } });
    expect([tagReads, metadataReads, skipReads]).toEqual([1, 1, 1]);
  },
);
