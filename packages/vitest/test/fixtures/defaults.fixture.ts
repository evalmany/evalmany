import { defineEval, infrastructureError, type Reporter, type RunStarted } from '@evalmany/core';
import { afterAll, describe, expect } from 'vitest';
import { describeEval, type EvalIt, evalSuite, withDefaults } from '../../src/index.js';

const config = { model: 'fake', temperature: 0 };
const shared = withDefaults({ trials: 5, verdict: 'majority', earlyStop: null, errorRetries: 1 });

function observeIdentity(policy: RunStarted['policy']) {
  const starts: RunStarted[] = [];
  const reporters: Reporter[] = [
    {
      onEvent(event) {
        if (event.type === 'RunStarted') starts.push(event);
      },
    },
  ];
  afterAll(() => {
    const direct = starts.find((event) => event.labels['variant'] === 'direct');
    const bound = starts.find((event) => event.labels['variant'] === 'bound');
    if (!(direct && bound)) throw new Error('expected both suites to record RunStarted');
    expect(direct.config).toEqual(config);
    expect(direct.configHash).toMatch(/^sha256:/);
    expect(direct.dataset.hash).toMatch(/^sha256:/);
    expect(bound.config).toEqual(direct.config);
    expect(bound.configHash).toBe(direct.configHash);
    expect(bound.dataset).toEqual(direct.dataset);
    expect(bound.policy).toEqual(direct.policy);
    expect(bound.policy).toEqual(policy);
  });
  return { config, reporters };
}

describe('test form', () => {
  const options = observeIdentity({
    trials: 5,
    verdict: 'majority',
    earlyStop: true,
    errorRetries: 1,
  });
  const task = (input: string) => input.length;
  const declare = (evalIt: EvalIt<string, number>) => {
    const attempts: number[] = [];
    evalIt('a', async ({ run, trial }) => {
      attempts.push(trial);
      if (trial === 1) throw infrastructureError('unavailable');
      expect(await run('abc')).toBe(3);
    });
    afterAll(() => expect(attempts).toEqual([1, 2, 3, 4]));
  };
  describeEval(
    'letters',
    {
      ...options,
      task,
      labels: { variant: 'direct' },
      trials: 5,
      verdict: 'majority',
      earlyStop: true,
      errorRetries: 1,
    },
    declare,
  );
  shared.describeEval(
    'letters',
    {
      ...options,
      task,
      labels: { variant: 'bound' },
      trials: null,
      verdict: null,
      earlyStop: null,
      errorRetries: null,
    },
    declare,
  );
});

describe('definition form', () => {
  const options = observeIdentity({
    trials: 2,
    verdict: 'majority',
    earlyStop: false,
    errorRetries: 0,
  });
  for (const variant of ['direct', 'bound']) {
    const register = variant === 'bound' ? shared.evalSuite : evalSuite;
    register(
      defineEval({
        name: 'letters definition',
        dataset: { id: 'letters', cases: [{ id: 'a', input: 'abc', expected: 3 }] },
        task: (input) => input.length,
        scorers: [
          {
            name: 'length',
            version: '1',
            score: ({ output, evalCase }) => ({
              value: Number(output === evalCase.expected),
              pass: output === evalCase.expected,
            }),
          },
        ],
        trials: 2,
        verdict: variant === 'bound' ? null : 'majority',
        earlyStop: false,
        errorRetries: 0,
      }),
      { ...options, labels: { variant } },
    );
  }
});
