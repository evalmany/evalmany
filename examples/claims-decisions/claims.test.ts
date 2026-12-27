import { readFileSync } from 'node:fs';
import {
  type DecisionClient,
  fromDecisionFunction,
  fromFunction,
  isInfrastructureError,
  type ModelClient,
} from '@evalmany/core';
import { describe, expect, it } from 'vitest';
import { supportedFraction } from './claims.ts';

interface Stat {
  estimate: number;
}
interface LongformRun {
  name: string;
  spearman?: Stat;
  balancedAccuracy?: Stat;
  meanAbsoluteError?: Stat;
}
const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');
const longform = JSON.parse(read('../metric-recipes/results/longform.json')) as {
  cases: number;
  runs: LongformRun[];
  hybridStays: boolean;
  hybridScore: string;
  secondary: {
    developmentCases: number;
    threshold: number;
    holdoutBalancedAccuracy: number;
    overClaimsTypesafe: { estimate: number; low: number; high: number };
  };
};

const extractor = (claims: string[]) =>
  fromFunction('fake:extractor', () => ({ text: JSON.stringify({ claims }), model: 'fake' }));

/** A decision client that answers each claim by its text: yes only for the claims in `supported`. */
const decider = (supported: string[]) =>
  fromDecisionFunction('fake:decisions', ({ questions }) => ({
    model: 'fake',
    answers: questions.map((question) => ({
      kind: 'yesNo' as const,
      name: question.name,
      probability: supported.some((claim) => question.text.endsWith(claim)) ? 0.9 : 0.1,
    })),
  }));

describe('supportedFraction', () => {
  it('scores the share of claims that the sources support', async () => {
    const result = await supportedFraction({
      model: extractor(['A', 'B', 'C', 'D']),
      decisions: decider(['A', 'B', 'D']),
      answer: 'long answer',
      sources: ['source'],
    });
    expect(result.score).toBe(0.75);
    expect(result.claims.map(({ claim, supported }) => [claim, supported])).toEqual([
      ['A', true],
      ['B', true],
      ['C', false],
      ['D', true],
    ]);
  });

  it('counts a claim at the threshold as supported', async () => {
    const decisions = fromDecisionFunction('fake:decisions', ({ questions }) => ({
      model: 'fake',
      answers: questions.map(({ name }) => ({ kind: 'yesNo' as const, name, probability: 0.7 })),
    }));
    const options = { model: extractor(['A']), decisions, answer: 'x', sources: [] };
    expect((await supportedFraction({ ...options, threshold: 0.7 })).score).toBe(1);
    expect((await supportedFraction({ ...options, threshold: 0.71 })).score).toBe(0);
  });

  it('scores 1 for an answer with no claim, and asks the decision client nothing', async () => {
    let asked = 0;
    const decisions = fromDecisionFunction('fake:decisions', () => {
      asked += 1;
      return { model: 'fake', answers: [] };
    });
    const result = await supportedFraction({
      model: extractor([]),
      decisions,
      answer: 'I do not know.',
      sources: [],
    });
    expect(result).toEqual({ score: 1, claims: [] });
    expect(asked).toBe(0);
  });

  it('reads the claims of a structured reply', async () => {
    const structured = fromFunction('fake:extractor', () => ({
      text: '',
      json: { claims: ['A'] },
      model: 'fake',
    }));
    const result = await supportedFraction({
      model: structured,
      decisions: decider(['A']),
      answer: 'x',
      sources: [],
    });
    expect(result.score).toBe(1);
  });

  /** The error that a call to `supportedFraction` throws. */
  async function thrown(model: ModelClient, decisions: DecisionClient) {
    try {
      await supportedFraction({ model, decisions, answer: 'x', sources: [] });
    } catch (error) {
      return error as Error;
    }
    throw new Error('supportedFraction did not throw');
  }

  it.each([
    ['text that is no JSON', 'Sure! {"claims": ["A"]} Secret reply text'],
    ['claims that are not strings', '{"claims": [1]}'],
    ['no claims member', '{"items": []}'],
  ])(
    'ends the trial in error for an extractor reply with %s, without echoing it',
    async (_name, text) => {
      const bad = fromFunction('fake:extractor', () => ({ text, model: 'fake' }));
      const error = await thrown(bad, decider([]));
      expect(isInfrastructureError(error)).toBe(true);
      expect(error.message).not.toContain('Secret reply text');
    },
  );

  it.each([
    ['no answer for a claim', []],
    ['an answer of another kind', [{ kind: 'score', name: 'claim1', probabilities: [1] }]],
  ])('ends the trial in error for a decision reply with %s', async (_name, answers) => {
    const decisions = {
      id: 'fake:decisions',
      decide: async () => ({ model: 'fake', answers }),
    } as unknown as DecisionClient;
    const error = await thrown(extractor(['A']), decisions);
    expect(isInfrastructureError(error)).toBe(true);
    expect(error.message).toContain('claim 1');
  });
});

describe('the numbers of the README', () => {
  const readme = read('./README.md');
  const run = (name: string) => longform.runs.find((item) => item.name === name) as LongformRun;
  const two = (stat: Stat | undefined) => (stat?.estimate ?? Number.NaN).toFixed(2);

  it('quotes the FActScore holdout of longform.json', () => {
    const claims = run('claims-typesafe');
    const jev = run('jev');
    expect(readme).toContain(`mean absolute error of ${two(claims.meanAbsoluteError)}`);
    expect(readme).toContain(`against ${two(jev.meanAbsoluteError)} for whole-answer Jev`);
    expect(readme).toContain(`Spearman ${two(jev.spearman)} against ${two(claims.spearman)}`);
    expect(readme).toContain(`(${longform.cases} biographies)`);
    // The claims of the README only hold while the data says that Jev ranks as well or better.
    expect(Number(two(jev.spearman))).toBeGreaterThanOrEqual(Number(two(claims.spearman)));
    expect(longform.hybridStays).toBe(false);
    // The measured run counted a claim as supported at 0.35, not at the 0.5 default of this file.
    expect(longform.hybridScore).toContain('at least 0.35');
    expect(readme).toContain('at least 0.35');
  });

  it('quotes the secondary sweep of longform.json, whose interval includes 0', () => {
    const { secondary } = longform;
    const over = secondary.overClaimsTypesafe;
    const bound = (value: number) => `${value < 0 ? '−' : ''}${Math.abs(value).toFixed(2)}`;
    expect(over.low).toBeLessThan(0);
    expect(over.high).toBeGreaterThan(0);
    expect(readme).toContain(
      `In a secondary sweep on ${secondary.developmentCases} development cases, Jev at a threshold of ${secondary.threshold.toFixed(2)} reached a balanced accuracy of ${secondary.holdoutBalancedAccuracy.toFixed(2)} on the holdout against ${two(run('claims-typesafe').balancedAccuracy)} for the claims run at 0.8; the paired difference (+${over.estimate.toFixed(2)}, with an interval from ${bound(over.low)} to ${bound(over.high)}) includes 0`,
    );
  });
});
