import { readFileSync } from 'node:fs';
import { type DecisionAnswer, fromDecisionFunction } from '@trialkit/core';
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
  metric?: string;
  options: { threshold?: number };
  yes: number[];
  value: number;
  pass: boolean;
  threshold: number;
}
interface IdentityRow {
  metric?: string;
  options: [object, object];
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
  default: number;
  defaults: Record<string, number>;
  evidence: Record<string, unknown>;
  scores: ScoreRow[];
  sameIdentity: IdentityRow[];
  differentIdentity: IdentityRow[];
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
const score = (options: object, yes: number[], metric = fixture.metric) =>
  looseMetricJudge(metricOf(metric), { decisions: client(yesNo(yes)), ...options }).score({
    evalCase: aCase('c', 'input'),
    output: fixture.evidence[metric],
    ctx: fakeContext(),
  });

describe('the threshold of a decision verdict metric', () => {
  it('gives a default threshold to the metrics of the fixture only', () => {
    const defaults = Object.entries(metricDecisionSets).flatMap(([id, { threshold }]) =>
      threshold === undefined ? [] : [[id, threshold]],
    );
    expect(Object.fromEntries(defaults)).toEqual(fixture.defaults);
  });

  it.each(fixture.scores)('$id', async ({ metric, options, yes, value, pass, threshold }) => {
    const result = await score(options, yes, metric);
    expect(result.value).toBeCloseTo(value, 12);
    expect(result.pass).toBe(pass);
    expect(result.data).toHaveProperty('threshold', threshold);
  });

  it('gives an explicit threshold equal to the default the same settings hash, and another threshold a different one', async () => {
    const identities = ({ metric, options }: IdentityRow) =>
      Promise.all(
        options.map(
          async (option) => judgeData(await score(option, [1, 1], metric))['settingsHash'],
        ),
      );
    for (const row of fixture.sameIdentity) {
      const [a, b] = await identities(row);
      expect(a).toBe(b);
    }
    for (const row of fixture.differentIdentity) {
      const [a, b] = await identities(row);
      expect(a).not.toBe(b);
    }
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
