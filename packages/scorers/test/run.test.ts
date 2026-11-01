import { defineEval, runEval } from '@trialkit/core';
import { describe, expect, it } from 'vitest';
import { exact, numeric, setMatch } from '../src/index.js';

interface Answer {
  sum: number;
  primes: number[];
}

const answers: Record<string, Answer> = {
  '2+2': { sum: 4, primes: [2, 3] },
  '10+1': { sum: 10.6, primes: [2, 3, 7] },
  '3+3': { sum: 5, primes: [2, 3] },
};

/** A small arithmetic dataset. The subject answers from a fixed table. */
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
    subject: async ({ question }) => answers[question] ?? { sum: 0, primes: [] },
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
      ['numeric', '1'],
      ['set-match', '1'],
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
    expect(result.cases[0]?.outcome).toBe('error');
    expect(result.cases[0]?.reason).toContain(
      'exact-needs-expected: case bare has no expected value',
    );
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
});
