import { readFileSync } from 'node:fs';
import { defineEval, runEval } from '@evalmany/core';
import { describe, expect, it } from 'vitest';
import { generateAttacks } from '../src/attacks.js';
import * as embeddingApi from '../src/embedding.js';
import * as generateApi from '../src/generate.js';
import * as judgeApi from '../src/index.js';
import {
  classifierJudge,
  conversationDagJudge,
  conversationStepsJudge,
  dagJudge,
  decisionJudge,
  generateSteps,
  metricJudge,
  pairwiseJudge,
  refineAttack,
  rubricJudge,
  simulateAttacker,
  simulateUser,
  stepsJudge,
  trajectoryJudge,
} from '../src/index.js';
import { faithfulnessV1 } from '../src/metrics.js';
import * as visionApi from '../src/vision.js';
import { imageCoherenceV1, imageMetricJudge } from '../src/vision.js';

// The same fixture runs in Python: python/judge/tests/test_model_misuse.py.
const fixture = JSON.parse(
  readFileSync(new URL('../../../spec/fixtures/model-misuse.json', import.meta.url), 'utf8'),
) as {
  value: object;
  exempt: Record<'connectors' | 'noClient', { fn: string | null }[]>;
  calls: {
    fn: string;
    option: string;
    options: Record<string, unknown>;
    message: string;
  }[];
};

type Call = (options: never) => unknown;
const calls: Record<string, Call> = {
  rubricJudge,
  classifierJudge,
  trajectoryJudge,
  pairwiseJudge,
  conversationDagJudge,
  conversationStepsJudge,
  dagJudge,
  decisionJudge,
  generateAttacks,
  generateCases: generateApi.generateCases,
  generateLabels: generateApi.generateLabels,
  generateSteps,
  refineAttack: (options: never) =>
    refineAttack({
      respond: () => 'answer',
      grader: { name: 'accept', version: '1', score: () => ({ pass: true, value: 1 }) },
      ...(options as object),
    } as never),
  simulateAttacker,
  stepsJudge,
  simulateUser: (options: never) =>
    simulateUser({ respond: () => 'answer', ...(options as object) } as never),
  embeddingSimilarity: embeddingApi.embeddingSimilarity,
  imageMetricJudge: (options: never) =>
    imageMetricJudge(imageCoherenceV1, {
      evidence: () => ({ parts: [] }),
      ...(options as object),
    } as never),
  metricJudge: (options: never) =>
    metricJudge(faithfulnessV1, { evidence: () => ({}), ...(options as object) } as never),
} as never;

describe('a model or decisions client that is not one', () => {
  it.each(fixture.calls)('ends the trial of $fn in misuse for its $option', async (row) => {
    const named = (_token: string, name: string) => (name === 'fn' ? row.fn : name);
    const call = calls[row.fn] as Call;
    const attempts: string[] = [];
    const count = () => attempts.push(row.fn);
    const client = { ...fixture.value, generate: count, decide: count, embed: count };
    const options = { ...row.options, [row.option]: client } as never;

    const result = await runEval(
      defineEval({
        name: 'model-misuse',
        dataset: { cases: [{ id: 'case', input: null }] },
        task: async () => {
          await call(options);
          return 'unreached';
        },
        scorers: [{ name: 'accept', version: '1', score: () => ({ pass: true, value: 1 }) }],
      }),
    );

    expect(result.cases[0]?.trials[0]).toMatchObject({
      outcome: 'error',
      errorClass: 'misuse',
      error: { message: row.message.replace(/\{(\w+)\}/g, named) },
    });
    expect(attempts).toEqual([]);
  });

  it('has a row for each public function that is not exempt', () => {
    const exports = [judgeApi, generateApi, visionApi, embeddingApi].flatMap((api) =>
      Object.entries(api)
        .filter(([name, value]) => typeof value === 'function' && /^[a-z]/.test(name))
        .map(([name]) => name),
    );
    const exempt = Object.values(fixture.exempt).flatMap((list) => list.map(({ fn }) => fn));
    const known = new Set([...fixture.calls.map(({ fn }) => fn), ...exempt]);

    expect(exports.filter((name) => !known.has(name))).toEqual([]);
  });
});
