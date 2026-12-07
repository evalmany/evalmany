import { expect, it, vi } from 'vitest';
import { defineEval, forConfigs, runEval } from '../src/index.js';
import { equals, memoryReporter, readSpec } from './helpers.js';
import { errorOfReport, execute, suiteOf } from './test-form-support.js';

type Identity = { name: string; labels?: Record<string, string> };
const identities = readSpec<{
  cases: { title: string; base: Identity; head: Identity; duplicate: boolean }[];
}>('fixtures/suite-identities.json');

it.each(identities.cases.filter(({ base, head }) => base.name === head.name))(
  'checks the full label identity: $title',
  ({ base, head, duplicate }) => {
    const configs = [base, { labels: { other: 'middle' } }, head].map(({ labels = {} }) => ({
      labels,
    }));
    const declare = vi.fn((labels: Record<string, string>) => labels);
    const run = () => forConfigs(configs, (_, { labels }) => declare(labels));
    if (duplicate) {
      expect(run).toThrow(/configs\[0\].*configs\[2\].*same labels/);
      expect(declare).not.toHaveBeenCalled();
    } else {
      expect(run()).toEqual(configs.map(({ labels }) => labels));
    }
  },
);

it('refuses an empty config list instead of reporting no results', () => {
  expect(() => forConfigs([], () => {})).toThrow(/configs.*nonempty.*\[\]/);
});

it.each([
  { labels: undefined, message: /configs\[1\]\.labels.*undefined/ },
  { labels: [], message: /configs\[1\]\.labels.*\[\]/ },
  { labels: { model: 1 }, message: /configs\[1\]\.labels\.model.*1/ },
])('refuses invalid labels $labels before declaring any config', ({ labels, message }) => {
  const configs = [{ labels: { model: 'a' } }, { labels }] as { labels: Record<string, string> }[];
  const declare = vi.fn();
  expect(() => forConfigs(configs, declare)).toThrow(message);
  expect(declare).not.toHaveBeenCalled();
});

it.each([
  { labels: [], message: /configs\[0\]\.labels.*\[\]/ },
  { labels: { model: 1 }, message: /configs\[0\]\.labels\.model.*1/ },
])(
  'classifies malformed labels $labels as misuse in both eval forms',
  async ({ labels, message }) => {
    const task = () => {
      forConfigs([{ labels } as never], () => {});
      return 'right';
    };
    const reporter = memoryReporter();
    const definition = defineEval({
      name: 'invalid-config',
      dataset: { cases: [{ id: 'case', input: 'x', expected: 'right' }] },
      task,
      scorers: [equals],
    });
    await runEval(definition, { reporters: [reporter] });
    const suite = suiteOf((evalIt) => evalIt('case', () => void task()), { reporters: [reporter] });
    const report = await execute(suite, 'case');
    await suite.close();
    expect(errorOfReport(report)).toBeInstanceOf(TypeError);
    expect(errorOfReport(report).message).toMatch(message);
    const trials = reporter.events.filter((event) => event.type === 'TrialCompleted');
    expect(trials.map(({ outcome, errorClass }) => ({ outcome, errorClass }))).toEqual([
      { outcome: 'error', errorClass: 'misuse' },
      { outcome: 'error', errorClass: 'misuse' },
    ]);
  },
);

it('records a separate run per config with the labels captured before the first callback', async () => {
  const first = { suffix: '!', labels: { model: 'a' } };
  const second = { suffix: '?', labels: { model: 'b' } };
  const reporter = memoryReporter();
  const results = await Promise.all(
    forConfigs([first, second], ({ suffix }, options) => {
      first.labels.model = 'changed';
      second.labels.model = 'changed';
      const definition = defineEval({
        name: 'suffix',
        dataset: { cases: [{ id: 'hello', input: 'Hello', expected: 'Hello!' }] },
        task: (text) => text + suffix,
        scorers: [equals],
      });
      return runEval(definition, { ...options, reporters: [reporter] });
    }),
  );

  expect(results.map(({ cases }) => cases[0]?.outcome)).toEqual(['pass', 'fail']);
  const started = new Map(
    reporter.events
      .filter((event) => event.type === 'RunStarted')
      .map(({ runId, labels }) => [runId, labels]),
  );
  expect(results.map(({ runId }) => started.get(runId))).toEqual([{ model: 'a' }, { model: 'b' }]);
});
