import { describe, expect, it } from 'vitest';
import { createSuite, createTestSuite, startRun } from '../src/adapter.js';
import { defineEval, type RunOptions, runEval } from '../src/index.js';
import { isolatedTests } from './adapter-support.js';
import { assertValidEvent, memoryReporter, readSpec } from './helpers.js';

type Rule = NonNullable<RunOptions['sample']>;
const fixture = readSpec<{
  dataset: { id: string; tags?: string[] }[];
  cases: { name: string; sample: Rule; selected: string[] }[];
}>('fixtures/sampling.json');
const cases = fixture.dataset.map((row) => ({ ...row, input: row.id }));
const ids = ['i', 'a', 'k'];
const rule = { cases: 3, seed: 'pr' };
const scorer = { name: 'answer', version: '1', score: () => ({ value: 1, pass: true }) };
const task = (input: string) => input;
const definition = defineEval({ name: 'sample', dataset: { cases }, task, scorers: [scorer] });

describe('sampling', () => {
  it.each(fixture.cases)('selects cases in dataset order: $name', async ({ sample, selected }) => {
    const reporter = memoryReporter();
    const matched: string[] = [];
    const result = await runEval(
      {
        ...definition,
        checks: [
          {
            name: 'selected cases',
            evaluate(rows) {
              expect(rows.map(({ caseId }) => caseId)).toEqual(selected);
              return { value: 1, pass: true };
            },
          },
        ],
      },
      {
        sample,
        reporters: [reporter],
        filter(row) {
          matched.push(row.id);
          return true;
        },
      },
    );
    expect(result.summary.ok).toBe(true);
    expect(result.summary.cases).toMatchObject({ pass: selected.length, skip: 0 });
    expect(result.cases.map(({ caseId }) => caseId)).toEqual(selected);
    expect(matched).toEqual(selected);
    expect(reporter.events[0]).toMatchObject({
      sample: { ...sample, ids: selected, total: cases.length },
      dataset: { size: cases.length },
    });
    expect(
      reporter.events.filter((event) => event.type === 'CaseStarted').map(({ caseId }) => caseId),
    ).toEqual(selected);
    for (const event of reporter.events) {
      assertValidEvent(event);
      if ('caseId' in event) expect(selected).toContain(event.caseId);
    }
  });

  it('keeps the full dataset identity without recording unused sample metadata', async () => {
    const reporter = memoryReporter();
    const full = await runEval(definition, { reporters: [reporter] });
    expect(reporter.events[0]).not.toHaveProperty('sample');
    expect((await runEval(definition, { sample: rule })).datasetHash).toBe(full.datasetHash);
  });

  it('exposes the selected cases to a manual driver and rejects sampled-out cases', async () => {
    const run = await startRun(definition, { sample: rule });
    expect(run.cases.map(({ id }) => id)).toEqual(ids);
    await expect(run.runCase({ id: 'b', input: 'b' })).rejects.toThrow(
      /not in the sampled case list.*use run\.cases/,
    );
    for (const row of run.cases) await run.runCase(row);
    expect((await run.finish()).summary.ok).toBe(true);
  });

  it.each(['definition', 'test'])('collects only sampled %s tests', async (form) => {
    const reporter = memoryReporter();
    const sample = { ...rule };
    const options = { sample, reporters: [reporter] };
    const suite =
      form === 'definition'
        ? createSuite(definition, { ...options, concurrency: 2 })
        : createTestSuite('sampling', { ...options, task }, (declare) => {
            for (const row of cases) {
              const { id, tags } = row;
              declare(id, tags === undefined ? {} : { tags }, ({ run }) => run(id));
            }
          });
    sample.cases = 1;
    sample.seed = 'nightly';
    const tests = isolatedTests(suite);
    expect(tests.map(({ name }) => name)).toEqual(ids);
    suite.select(tests.map(({ name }) => name));
    for (const test of tests) expect((await test.run()).status).toBe('pass');
    await suite.close();
    expect(reporter.events[0]).toMatchObject({
      sample: { ...rule, ids, total: cases.length },
    });
  });

  it('keeps tags for an unsampled case that skips before it starts', async () => {
    const reporter = memoryReporter();
    await runEval(definition, {
      filter: ({ id }) => id !== 'a' && id !== 'i',
      reporters: [reporter],
    });
    const skipped = reporter.events.find(
      (event) => event.type === 'CaseCompleted' && event.caseId === 'a',
    );
    expect(skipped).toMatchObject({
      outcome: 'skip',
      tags: cases.find(({ id }) => id === 'a')?.tags,
    });
    for (const id of ['i', 'k']) {
      expect(
        reporter.events.find((event) => event.type === 'CaseCompleted' && event.caseId === id),
      ).not.toHaveProperty('tags');
    }
    assertValidEvent(skipped);
  });

  it('keeps tags for a selected case that skips before it starts', async () => {
    const reporter = memoryReporter();
    await runEval(definition, {
      sample: rule,
      filter: ({ id }) => id !== 'a',
      reporters: [reporter],
    });
    const skipped = reporter.events.find(
      (event) => event.type === 'CaseCompleted' && event.caseId === 'a',
    );
    expect(skipped).toMatchObject({
      outcome: 'skip',
      tags: cases.find(({ id }) => id === 'a')?.tags,
    });
    assertValidEvent(skipped);
  });

  it('runs the full dataset when sample is null', async () => {
    const reporter = memoryReporter();
    const result = await runEval(definition, { sample: null as never, reporters: [reporter] });
    expect(result.cases.map(({ caseId }) => caseId)).toEqual(cases.map(({ id }) => id));
    expect(reporter.events[0]).not.toHaveProperty('sample');
  });

  it.each([
    [{ cases: 0, seed: 'pr' }, /sample\.cases .*got 0/],
    [{ cases: 1.5, seed: 'pr' }, /sample\.cases .*got 1\.5/],
    [{ cases: Number.POSITIVE_INFINITY, seed: 'pr' }, /sample\.cases .*got Infinity/],
    [{ cases: 2 ** 53, seed: 'pr' }, /sample\.cases .*got 9007199254740992/],
    [{ cases: 2 }, /sample\.seed .*got undefined/],
    [{ cases: 2, seed: '' }, /sample\.seed .*got ""/],
    [{ cases: 2, seed: '\ud800' }, /sample\.seed .*got "\\ud800"/],
    [{ cases: 2, seed: 'pr', seats: 1 }, /sample: "seats" is not an option/],
  ])('refuses invalid sample %j at creation', async (invalid, message) => {
    const sample = invalid as Rule;
    await expect(runEval(definition, { sample })).rejects.toThrow(message);
    await expect(startRun(definition, { sample })).rejects.toThrow(message);
    expect(() => createSuite(definition, { sample })).toThrow(message);
    expect(() => createTestSuite('sample', { sample, task }, () => {})).toThrow(message);
  });
});
