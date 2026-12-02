import { defineEval, runEval } from '@trialkit/core';
import { describe, expect, it } from 'vitest';
import { exact, numeric, schema, setMatch } from '../src/index.js';

interface Answer {
  sum: number;
  primes: number[];
}

const answers: Record<string, Answer> = {
  '2+2': { sum: 4, primes: [2, 3] },
  '10+1': { sum: 10.6, primes: [2, 3, 7] },
  '3+3': { sum: 5, primes: [2, 3] },
};

/** A small arithmetic dataset. The task answers from a fixed table. */
const definition = () =>
  defineEval({
    name: 'scorers-smoke',
    dataset: {
      id: 'arith',
      cases: [
        { id: 'right', input: { question: '2+2' }, expected: { sum: 4, primes: [2, 3] } },
        { id: 'close', input: { question: '10+1' }, expected: { sum: 11, primes: [2, 3, 5] } },
        { id: 'wrong', input: { question: '3+3' }, expected: { sum: 6, primes: [2, 3, 5] } },
      ],
    },
    task: async ({ question }) => answers[question] ?? { sum: 0, primes: [] },
    scorers: [
      numeric({
        tolerance: 0.5,
        output: (output: Answer) => output.sum,
        expected: (expected: Answer) => expected.sum,
      }),
      setMatch({
        metric: 'jaccard',
        threshold: 0.6,
        output: (output: Answer) => output.primes,
        expected: (expected: Answer) => expected.primes,
      }),
    ],
  });

describe('scorers under runEval', () => {
  it('records each scorer name, version and result on every trial', async () => {
    const result = await runEval(definition());
    const close = result.cases.find((c) => c.caseId === 'close');
    const trial = close?.trials[0];
    expect(trial?.scores.map((s) => [s.name, s.version])).toEqual([
      ['numeric', '4'],
      ['set-match', '4'],
    ]);
    expect(trial?.scores[0]).toMatchObject({ value: 1, pass: true });
    // jaccard of [2,3,7] and [2,3,5]: intersection 2, union 4.
    expect(trial?.scores[1]?.value).toBeCloseTo(0.5, 10);
    expect(trial?.scores[1]?.pass).toBe(false);
  });

  it('passes the case only when every scorer passes', async () => {
    const result = await runEval(definition());
    expect(result.cases.map((c) => [c.caseId, c.outcome])).toEqual([
      ['right', 'pass'],
      ['close', 'fail'],
      ['wrong', 'fail'],
    ]);
  });

  it('ends a case in error when a scorer throws on a missing expected value', async () => {
    const base = definition();
    const result = await runEval({
      ...base,
      dataset: { id: 'no-expected', cases: [{ id: 'bare', input: { question: '2+2' } }] },
      scorers: [exact({ name: 'exact-needs-expected' })],
    });
    expect(result.cases[0]).toMatchObject({ outcome: 'error', failures: 0, errors: 1 });
    expect(result.cases[0]?.reason).toContain(
      'exact-needs-expected: case bare has no expected value',
    );
    // The mistake is in the dataset, and the error keeps its class.
    expect(result.cases[0]?.trials[0]?.error?.name).toBe('TypeError');
  });

  it('does not call an expected function for a case without expected, and ends it in error', async () => {
    const base = definition();
    const result = await runEval({
      ...base,
      dataset: { id: 'no-expected', cases: [{ id: 'bare', input: { question: '2+2' } }] },
      scorers: [
        numeric({
          output: (output: Answer) => output.sum,
          expected: (expected: Answer) => expected.sum,
        }),
      ],
    });
    expect(result.cases[0]?.outcome).toBe('error');
    expect(result.cases[0]?.reason).toContain('numeric: case bare has no expected value');
  });

  it('ends a case in error when the expected function returns undefined', async () => {
    const base = definition();
    const result = await runEval({
      ...base,
      dataset: {
        id: 'no-sum',
        cases: [
          {
            id: 'partial',
            input: { question: '2+2' },
            expected: { primes: [2, 3] } as unknown as Answer,
          },
        ],
      },
      scorers: [
        numeric({
          output: (output: Answer) => output.sum,
          expected: (expected: { sum?: number }) => expected.sum,
        }),
      ],
    });
    expect(result.cases[0]).toMatchObject({ outcome: 'error', failures: 0, errors: 1 });
    expect(result.cases[0]?.reason).toContain(
      'numeric: expected picker returned no value for case partial',
    );
  });

  it('ends a case in error when the expected value is of the wrong kind, as a mistake of the dataset', async () => {
    const base = definition();
    const result = await runEval({
      ...base,
      dataset: {
        id: 'bad-expected',
        cases: [
          {
            id: 'text',
            input: { question: '2+2' },
            expected: { sum: 'four' as unknown as number, primes: [] },
          },
        ],
      },
    });
    expect(result.cases[0]).toMatchObject({ outcome: 'error', failures: 0, errors: 1 });
    expect(result.cases[0]?.reason).toContain('numeric: expected must be a finite number');
    expect(result.cases[0]?.trials[0]?.error?.name).toBe('TypeError');
  });

  it('fails a case when the output is of the wrong kind: that is a wrong answer', async () => {
    const base = definition();
    const result = await runEval({
      ...base,
      task: async () => ({ sum: 'four' as unknown as number, primes: [2, 3] }),
    });
    const bad = result.cases.find((c) => c.caseId === 'right');
    expect(bad).toMatchObject({ outcome: 'fail', failures: 1, errors: 0 });
    // The other scorer ran, and the failing score of `numeric` has the message as its reason.
    expect(bad?.trials[0]?.scores.map((s) => [s.name, s.pass])).toEqual([
      ['numeric', false],
      ['set-match', true],
    ]);
    expect(bad?.trials[0]?.scores[0]?.reason).toBe(
      'numeric: output must be a finite number, got "four"',
    );
  });

  // The README promises this for `schema`: a plain error from the validator does not pass the score,
  // and an error about infrastructure ends the trial in `error`.
  it('fails a case whose schema validator throws, and errors one whose error is about infrastructure', async () => {
    const throwing = (error: Error) =>
      schema({
        schema: {
          '~standard': {
            validate() {
              throw error;
            },
          },
        },
      });
    const base = definition();

    const crashed = await runEval({ ...base, scorers: [throwing(new Error('validator crashed'))] });
    expect(crashed.cases[0]).toMatchObject({ outcome: 'fail', failures: 1, errors: 0 });
    expect(crashed.cases[0]?.trials[0]?.scores).toEqual([
      { name: 'schema', version: '5', value: 0, pass: false, reason: 'validator crashed' },
    ]);

    const outage = await runEval({
      ...base,
      scorers: [throwing(Object.assign(new Error('HTTP 503'), { status: 503 }))],
    });
    expect(outage.cases[0]).toMatchObject({ outcome: 'error', failures: 0, errors: 1 });
    expect(outage.cases[0]?.reason).toContain('HTTP 503');
  });
});
