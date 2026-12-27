import { fromFunction } from '@evalmany/core';
import { describe, expect, it } from 'vitest';
import { aiSdkModel } from '../src/ai-sdk.js';
import { anthropicModel } from '../src/anthropic.js';
import { calibrate } from '../src/calibrate.js';
import { generateCases } from '../src/generate.js';
import { classifierJudge, rubricJudge, trajectoryJudge } from '../src/judge.js';
import { metricJudge } from '../src/metric.js';
import { contextSufficiencyV1, faithfulnessV1 } from '../src/metrics.js';
import { type OpenaiChatClient, openaiModel } from '../src/openai.js';
import { pairwiseJudge } from '../src/pairwise.js';

const model = fromFunction('fake:judge', () => ({ text: '{}', model: 'fake' }));
const extra = { bogus: undefined };
const client = {
  chat: { completions: { create: async () => ({}) } },
} as unknown as OpenaiChatClient;

describe('unknown judge and model options', () => {
  it.each([
    ['rubricJudge', () => rubricJudge({ model, rubric: 'rubric', ...extra })],
    ['trajectoryJudge', () => trajectoryJudge({ model, rubric: 'rubric', ...extra })],
    [
      'classifierJudge',
      () => classifierJudge({ model, rubric: 'rubric', choices: { yes: 1 }, ...extra }),
    ],
    ['metricJudge', () => metricJudge(faithfulnessV1, { model, ...extra })],
    ['pairwiseJudge', () => pairwiseJudge({ model, rubric: 'rubric', ...extra })],
    ['openaiModel', () => openaiModel({ client, model: 'fake', ...extra })],
    [
      'anthropicModel',
      () =>
        anthropicModel({
          client: {
            messages: {
              create: async () => ({ model: 'm', stop_reason: 'end_turn', content: [] }),
            },
          },
          model: 'fake',
          ...extra,
        }),
    ],
    ['aiSdkModel', () => aiSdkModel({ model: 'fake', ...extra })],
  ] as const)('%s rejects unknown keys even when undefined', (name, call) => {
    expect(call).toThrow(`${name}: "bogus" is not an option`);
  });

  it('rejects unknown generation options before calling the model', async () => {
    await expect(
      generateCases({ model, source: { description: 'tickets' }, count: 1, ...extra }),
    ).rejects.toThrow('generateCases: "bogus" is not an option');
  });

  it.each(['bogus', 'labels', 'tokenBudget', 'reporters'])(
    'calibrate rejects undeclared %s',
    async (key) => {
      const judge = rubricJudge({ model, rubric: 'rubric' });
      await expect(calibrate(judge, [], { [key]: undefined })).rejects.toThrow(
        `calibrate: "${key}" is not an option`,
      );
    },
  );
});

describe('judge pass-label options', () => {
  it.each([
    [
      'classifierJudge',
      (rule: (label: string) => boolean) =>
        classifierJudge({ model, rubric: 'rubric', choices: { yes: 1 }, ...{ passLabel: rule } }),
    ],
    [
      'metricJudge',
      (rule: (label: string) => boolean) =>
        metricJudge(contextSufficiencyV1, { model, ...{ passLabel: rule } }),
    ],
    [
      'pairwiseJudge',
      (rule: (label: string) => boolean) =>
        pairwiseJudge({ model, rubric: 'rubric', ...{ passLabel: rule } }),
    ],
  ] as const)('%s applies passLabel when it is created', (_, make) => {
    const labels: string[] = [];
    make((label) => {
      labels.push(label);
      return true;
    });
    expect(labels.length).toBeGreaterThan(0);
  });
});
