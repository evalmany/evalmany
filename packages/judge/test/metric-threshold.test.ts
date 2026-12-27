import { readFileSync } from 'node:fs';
import { type DecisionAnswer, fromDecisionFunction } from '@evalmany/core';
import { describe, expect, it } from 'vitest';
import { metricDecisionSets } from '../src/metric-decisions.js';
import {
  aCase,
  fakeContext,
  fakeModel,
  judgeData,
  looseMetricJudge,
  shippedMetrics,
} from './helpers.js';

interface ScoreRow {
  id: string;
  options: { threshold?: number };
  yes: number[];
  value: number;
  pass: boolean;
  threshold: number;
}
interface RefusedRow {
  id: string;
  mode: 'decisions' | 'model';
  metric?: string;
  options: Record<string, unknown>;
  error: string;
}
const fixture = JSON.parse(
  readFileSync(
    new URL('../../../spec/fixtures/decisions/metric-threshold.json', import.meta.url),
    'utf8',
  ),
) as {
  metric: string;
  scores: ScoreRow[];
  sameIdentity: [object, object][];
  differentIdentity: [object, object][];
  refused: RefusedRow[];
};

const metricOf = (id: string) => {
  const metric = shippedMetrics().find(
    ({ template }) => `${template.id}@${template.version}` === id,
  );
  if (!metric) throw new Error(`missing ${id}`);
  return metric;
};
const client = (answers: DecisionAnswer[] = []) =>
  fromDecisionFunction('fake:decisions', () => ({ model: 'snapshot', answers }));
const yesNo = (yes: number[]): DecisionAnswer[] =>
  yes.map((probability, index) => ({ kind: 'yesNo', name: `q${index + 1}`, probability }));
const score = (options: object, yes: number[]) =>
  looseMetricJudge(metricOf(fixture.metric), { decisions: client(yesNo(yes)), ...options }).score({
    evalCase: aCase('c', 'input'),
    output: { request: 'Which plan?', sources: ['Pro includes support.'], answer: 'Pro.' },
    ctx: fakeContext(),
  });

describe('the threshold of a decision verdict metric', () => {
  it('has no threshold in a question set: the judge owns it', () => {
    for (const set of Object.values(metricDecisionSets))
      expect(set).not.toHaveProperty('threshold');
  });

  it.each(fixture.scores)('$id', async ({ options, yes, value, pass, threshold }) => {
    const result = await score(options, yes);
    expect(result.value).toBeCloseTo(value, 12);
    expect(result.pass).toBe(pass);
    expect(result.data).toHaveProperty('threshold', threshold);
  });

  it('records one identity for the default and an explicit 0.5, and another for each other threshold', async () => {
    const settingsHash = async (options: object) =>
      judgeData(await score(options, [1, 1]))['settingsHash'];
    for (const [left, right] of fixture.sameIdentity)
      expect(await settingsHash(left)).toBe(await settingsHash(right));
    for (const [left, right] of fixture.differentIdentity)
      expect(await settingsHash(left)).not.toBe(await settingsHash(right));
  });

  it.each([NaN, Infinity, -Infinity])('refuses non-finite threshold %s', (threshold) => {
    expect(() =>
      looseMetricJudge(metricOf(fixture.metric), { decisions: client(), threshold }),
    ).toThrow(/threshold must be a finite number from 0 to 1/);
  });

  it.each(fixture.refused)(
    'refuses $id when the judge is made',
    ({ mode, metric, options, error }) => {
      const modes = {
        model: { model: fakeModel([]) },
        decisions: { decisions: client() },
      };
      expect(() =>
        looseMetricJudge(metricOf(metric ?? fixture.metric), { ...modes[mode], ...options }),
      ).toThrow(new RegExp(`^metricJudge: ${error.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`));
    },
  );
});
