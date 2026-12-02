import { readFile } from 'node:fs/promises';
import { describe, expect, it } from 'vitest';
import { comparePair, findBase, findReusableSavedRun } from '../src/server/saved-run.js';
import { withRecorder } from './compare-history.js';

const SAVED = { model: 'small', temperature: 0, nested: { a: 1, b: 2 } };
const DRAFT = { model: 'large', temperature: 0, nested: { a: 1, b: 2 } };
const ALL_PASS = { a: 'pass', b: 'pass', c: 'pass' } as const;

const options = { evalName: 'triage', savedConfig: SAVED };

describe('findBase', () => {
  it('returns the latest run that ran the saved config', async () => {
    await withRecorder(async (record) => {
      const old = await record({ time: '2026-11-01T10:00:00Z', script: ALL_PASS, config: SAVED });
      const latest = await record({
        time: '2026-11-02T10:00:00Z',
        script: ALL_PASS,
        config: SAVED,
      });
      const base = findBase([latest, old], options);
      expect(base?.runId).toBe(latest.runId);
    });
  });

  it('matches a config whose keys have another order', async () => {
    await withRecorder(async (record) => {
      const run = await record({
        time: '2026-11-01T10:00:00Z',
        script: ALL_PASS,
        config: { nested: { b: 2, a: 1 }, temperature: 0, model: 'small' },
      });
      expect(findBase([run], options)?.runId).toBe(run.runId);
    });
  });

  it('skips a newer run of another config, a run without config and a run of another eval', async () => {
    await withRecorder(async (record) => {
      const match = await record({ time: '2026-11-01T10:00:00Z', script: ALL_PASS, config: SAVED });
      const candidates = [
        await record({ time: '2026-11-02T10:00:00Z', script: ALL_PASS, config: DRAFT }),
        await record({ time: '2026-11-03T10:00:00Z', script: ALL_PASS }),
        await record({
          time: '2026-11-04T10:00:00Z',
          script: ALL_PASS,
          config: SAVED,
          evalName: 'other',
        }),
      ];
      expect(findBase([match, ...candidates], options)?.runId).toBe(match.runId);
      expect(findBase(candidates, options)).toBeUndefined();
    });
  });

  it('skips a run that did not complete and a run that stopped early', async () => {
    await withRecorder(async (record) => {
      const match = await record({ time: '2026-11-01T10:00:00Z', script: ALL_PASS, config: SAVED });
      const incomplete = await record({
        time: '2026-11-02T10:00:00Z',
        script: ALL_PASS,
        config: SAVED,
        incomplete: true,
      });
      const stopped = await record({
        time: '2026-11-03T10:00:00Z',
        script: ALL_PASS,
        config: SAVED,
        stopEarly: true,
      });
      expect(incomplete.completed).toBe(false);
      expect(stopped.stoppedBy).toBe('tokenBudget');
      expect(findBase([match, incomplete, stopped], options)?.runId).toBe(match.runId);
      expect(findBase([incomplete, stopped], options)).toBeUndefined();
    });
  });

  it('skips a run in which a case ended in error', async () => {
    await withRecorder(async (record) => {
      const match = await record({ time: '2026-11-01T10:00:00Z', script: ALL_PASS, config: SAVED });
      const errored = await record({
        time: '2026-11-02T10:00:00Z',
        script: { a: 'pass', b: 'error', c: 'pass' },
        config: SAVED,
      });
      expect(errored.outcomes.error).toBe(1);
      expect(errored.completed).toBe(true);
      expect(errored.stoppedBy).toBeUndefined();
      expect(findBase([match, errored], options)?.runId).toBe(match.runId);
      expect(findBase([errored], options)).toBeUndefined();
    });
  });

  it('rejects a passing case with a recorded error trial from both saved-base paths', async () => {
    await withRecorder(async (record) => {
      const clean = await record({
        time: '2026-11-01T10:00:00Z',
        script: { a: 'pass' },
        config: SAVED,
      });
      const retried = await record({
        time: '2026-11-02T10:00:00Z',
        script: { a: 'pass' },
        config: SAVED,
        errorBeforePass: true,
      });
      expect(retried.completed).toBe(true);
      expect(retried.outcomes).toMatchObject({ pass: 1, error: 0 });
      expect(retried.errors).toBe(1);
      expect(findBase([retried, clean], options)?.runId).toBe(clean.runId);
      expect(findBase([retried], options)).toBeUndefined();
      const rows = [{ id: 'a', input: 'a', expected: 'right' }];
      expect(
        findReusableSavedRun([retried], {
          ...options,
          loadedCases: rows,
          selection: rows,
          trials: 1,
          policy: retried.policy,
          scorers: [{ name: 'exact', version: '1' }],
          labels: {},
        }),
      ).toBeUndefined();
    });
  });

  it('orders runs that started at the same time by run id', async () => {
    await withRecorder(async (record) => {
      const first = await record({ time: '2026-11-01T10:00:00Z', script: ALL_PASS, config: SAVED });
      const second = await record({
        time: '2026-11-01T10:00:00Z',
        script: ALL_PASS,
        config: SAVED,
      });
      const expected = first.runId > second.runId ? first : second;
      expect(findBase([first, second], options)?.runId).toBe(expected.runId);
      expect(findBase([second, first], options)?.runId).toBe(expected.runId);
    });
  });
});

describe('findReusableSavedRun', () => {
  const loadedCases = [
    { id: 'a', input: 'a', expected: 'right' },
    { id: 'b', input: 'b', expected: 'right' },
    { id: 'c', input: 'c', expected: 'right' },
  ];
  const selection = loadedCases;
  const reusable = {
    ...options,
    loadedCases,
    selection,
    trials: 1,
    policy: { trials: 1, verdict: 'all', earlyStop: true, errorRetries: 0 },
    scorers: [{ name: 'exact', version: '1' }],
    labels: {},
  };

  it('never reuses a run whose recorded case fields or policy differ from the saved selection', async () => {
    await withRecorder(async (record) => {
      const base = { id: 'a', input: 'a', expected: 'right' };
      const selected = [base];
      const request = {
        ...options,
        loadedCases: selected,
        selection: selected,
        trials: 1,
        policy: { trials: 1, verdict: 'all', earlyStop: true, errorRetries: 0 },
        scorers: [{ name: 'exact', version: '1' }],
        labels: {},
      };
      const clean = await record({
        time: '2026-11-01T10:00:00Z',
        script: { a: 'pass' },
        config: SAVED,
        rows: [base],
      });
      expect(findReusableSavedRun([clean], request)?.runId).toBe(clean.runId);
      expect(
        findReusableSavedRun([clean], {
          ...request,
          scorers: [{ name: 'exact', version: '2' }],
        }),
      ).toBeUndefined();
      for (const row of [
        { ...base, expected: 'wrong' },
        { ...base, tags: ['changed'] },
        { ...base, metadata: { source: 'changed' } },
        { ...base, skip: 'changed' },
        { ...base, xfail: 'changed' },
      ]) {
        const stale = await record({
          time: '2026-11-02T10:00:00Z',
          script: { a: 'pass' },
          config: SAVED,
          rows: [row],
        });
        expect(findReusableSavedRun([stale], request), JSON.stringify(row)).toBeUndefined();
      }
      const differentPolicy = {
        ...clean,
        policy: { ...clean.policy, earlyStop: !clean.policy.earlyStop },
      };
      expect(findReusableSavedRun([differentPolicy], request)).toBeUndefined();
    });
  });

  it('reuses only exactly equal string labels, independent of order', async () => {
    const { cases } = JSON.parse(
      await readFile(
        new URL('../../../spec/fixtures/suite-identities.json', import.meta.url),
        'utf8',
      ),
    ) as {
      cases: {
        title: string;
        base: { labels?: Record<string, string> };
        head: { labels?: Record<string, string> };
      }[];
    };
    const identity = cases.find(
      ({ title }) => title === 'lone surrogate labels remain valid strings',
    );
    const model = identity?.base.labels?.['model'];
    const other = identity?.head.labels?.['model'];
    if (model === undefined || other === undefined) throw new Error('missing label fixture');
    await withRecorder(async (record) => {
      const current = await record({
        time: '2026-11-01T10:00:00Z',
        script: ALL_PASS,
        config: SAVED,
        labels: { model, studio: 'true' },
      });
      const old = await record({
        time: '2026-11-02T10:00:00Z',
        script: ALL_PASS,
        config: SAVED,
        labels: { model: other, studio: 'true' },
      });
      const expected = { ...reusable, labels: { studio: 'true', model } };
      expect(findReusableSavedRun([old], expected)).toBeUndefined();
      expect(findReusableSavedRun([old, current], expected)?.runId).toBe(current.runId);
      expect(findReusableSavedRun([current], { ...expected, labels: undefined })).toBeUndefined();
    });
  });

  it('reuses the latest clean run of the exact selection, but not a larger dataset', async () => {
    await withRecorder(async (record) => {
      const old = await record({ time: '2026-11-01T10:00:00Z', script: ALL_PASS, config: SAVED });
      const latest = await record({
        time: '2026-11-02T10:00:00Z',
        script: ALL_PASS,
        config: { nested: { b: 2, a: 1 }, temperature: 0, model: 'small' },
      });
      expect(findReusableSavedRun([latest, old], reusable)?.runId).toBe(latest.runId);
      expect(findReusableSavedRun([old], reusable)?.runId).toBe(old.runId);
      expect(
        findReusableSavedRun([old], { ...reusable, selection: selection.slice(0, 2) }),
      ).toBeUndefined();
    });
  });

  it('rejects each kind of unclean run and a different or missing saved config or eval', async () => {
    await withRecorder(async (record) => {
      const recordings = [
        { incomplete: true },
        { stopEarly: true },
        { script: { a: 'pass', b: 'pass', c: 'error' } as const },
        { config: DRAFT },
        { evalName: 'other' },
      ];
      for (const change of recordings) {
        const run = await record({
          time: '2026-11-01T10:00:00Z',
          script: ALL_PASS,
          config: SAVED,
          ...change,
        });
        expect(findReusableSavedRun([run], reusable), JSON.stringify(change)).toBeUndefined();
      }
      const noConfig = await record({ time: '2026-11-01T10:00:00Z', script: ALL_PASS });
      expect(findReusableSavedRun([noConfig], reusable)).toBeUndefined();
    });
  });

  it('rejects the wrong trial count, a missing selected case, and changed or missing input hashes', async () => {
    await withRecorder(async (record) => {
      const wrongTrials = await record({
        time: '2026-11-01T10:00:00Z',
        script: ALL_PASS,
        config: SAVED,
        trials: 2,
      });
      const missingCase = await record({
        time: '2026-11-01T10:00:00Z',
        script: { a: 'pass', c: 'pass' },
        config: SAVED,
      });
      const changedInput = await record({
        time: '2026-11-01T10:00:00Z',
        script: ALL_PASS,
        config: SAVED,
        inputs: { a: 'another input' },
      });
      const clean = await record({
        time: '2026-11-01T10:00:00Z',
        script: ALL_PASS,
        config: SAVED,
      });
      const missingHash = await record({
        time: '2026-11-01T10:00:00Z',
        script: ALL_PASS,
        config: SAVED,
        omitInputHash: true,
      });
      for (const run of [wrongTrials, missingCase, changedInput, missingHash]) {
        expect(findReusableSavedRun([run], reusable)).toBeUndefined();
      }
      expect(findReusableSavedRun([clean], { ...reusable, trials: 2 })).toBeUndefined();
      expect(findReusableSavedRun([wrongTrials], { ...reusable, trials: 2 })?.runId).toBe(
        wrongTrials.runId,
      );
    });
  });

  it('rejects any selected edit or new row, but ignores changes outside the selection', async () => {
    await withRecorder(async (record) => {
      const run = await record({
        time: '2026-11-01T10:00:00Z',
        script: { a: 'pass' },
        config: SAVED,
      });
      for (const changed of [
        { id: 'a', input: 'new', expected: 'right' },
        { id: 'a', input: 'a', expected: 'changed' },
        { id: 'a', input: 'a', expected: 'right', tags: ['changed'] },
        { id: 'a', input: 'a', expected: 'right', metadata: { changed: true } },
        { id: 'a', input: 'a', expected: 'right', skip: 'changed' },
        { id: 'a', input: 'a', expected: 'right', xfail: 'changed' },
        { id: 'new', input: 'a', expected: 'right' },
      ]) {
        expect(findReusableSavedRun([run], { ...reusable, selection: [changed] })).toBeUndefined();
      }
      expect(findReusableSavedRun([run], { ...reusable, selection: [] })).toBeUndefined();
      expect(findReusableSavedRun([run], { ...reusable, loadedCases: [] })).toBeUndefined();
      const first = loadedCases[0];
      if (!first) throw new Error('Missing selected fixture');
      expect(findReusableSavedRun([run], { ...reusable, selection: [first] })?.runId).toBe(
        run.runId,
      );
    });
  });
});

describe('comparePair', () => {
  it('compares the exact two runs with different configs and retains edited case flips', async () => {
    await withRecorder(async (record) => {
      const inputs = { a: 'edited input' };
      const saved = await record({
        time: '2026-11-01T10:00:00Z',
        script: ALL_PASS,
        config: SAVED,
        inputs,
      });
      const draft = await record({
        time: '2026-11-02T10:00:00Z',
        script: { a: 'fail', b: 'pass', c: 'pass' },
        config: DRAFT,
        inputs,
      });
      const result = comparePair(saved, draft, { total: 3, selectionEdited: true });
      expect(result).not.toHaveProperty('refused');
      if ('refused' in result) throw new Error(result.refused);
      expect(result).toMatchObject({ compared: 3, total: 3, verdict: false });
      expect(result.comparison.evals[0]?.flips.map(({ caseId }) => caseId)).toEqual(['a']);
      expect(result.comparison.evals[0]?.cases.inputChanged).toEqual([]);
      expect(result.comparison.evals[0]?.rates.cases.base?.rate).toBe(1);
      expect(result.comparison.evals[0]?.rates.cases.head?.rate).toBeCloseTo(2 / 3);
      expect(comparePair(saved, draft, { total: 3, selectionEdited: false })).toMatchObject({
        compared: 3,
        verdict: true,
      });
    });
  });

  it('shows partial selection flips without a verdict', async () => {
    await withRecorder(async (record) => {
      const saved = await record({
        time: '2026-11-01T10:00:00Z',
        script: { a: 'pass', b: 'pass' },
        config: SAVED,
      });
      const draft = await record({
        time: '2026-11-02T10:00:00Z',
        script: { a: 'fail', b: 'pass' },
        config: DRAFT,
      });
      const result = comparePair(saved, draft, { total: 3, selectionEdited: true });
      if ('refused' in result) throw new Error(result.refused);
      expect(result).toMatchObject({ compared: 2, total: 3, verdict: false });
      expect(result.comparison.evals[0]?.flips.map(({ caseId }) => caseId)).toEqual(['a']);
      expect(result.comparison.evals[0]?.rates.cases.base?.rate).toBe(1);
      expect(result.comparison.evals[0]?.rates.cases.head?.rate).toBe(0.5);
    });
  });

  it('refuses incomplete, stopped, errored and differently named runs on either side', async () => {
    await withRecorder(async (record) => {
      const good = await record({ time: '2026-11-01T10:00:00Z', script: ALL_PASS, config: SAVED });
      const incomplete = await record({
        time: '2026-11-02T10:00:00Z',
        script: ALL_PASS,
        incomplete: true,
      });
      const stopped = await record({
        time: '2026-11-03T10:00:00Z',
        script: ALL_PASS,
        stopEarly: true,
      });
      const errored = await record({
        time: '2026-11-04T10:00:00Z',
        script: { a: 'error', b: 'pass', c: 'pass' },
      });
      const other = await record({
        time: '2026-11-05T10:00:00Z',
        script: ALL_PASS,
        evalName: 'other',
      });
      const pairOptions = { total: 3, selectionEdited: false };
      for (const [run, reason] of [
        [incomplete, 'did not complete'],
        [stopped, 'stopped by the token budget'],
        [errored, 'error case'],
      ] as const) {
        expect(comparePair(run, good, pairOptions)).toEqual({
          refused: expect.stringContaining(reason),
        });
        expect(comparePair(good, run, pairOptions)).toEqual({
          refused: expect.stringContaining(reason),
        });
      }
      expect(comparePair(good, other, pairOptions)).toEqual({
        refused: expect.stringContaining('different eval names'),
      });
    });
  });

  it.each([
    ['tokenBudget', 'stopped by the token budget'],
    ['runTimeout', 'stopped by the run time limit'],
    ['maxErrors', 'stopped by the error limit'],
    ['signal', 'stopped by an abort'],
    ['error', 'stopped by a callback that threw'],
    ['newCause', 'stopped early (newCause)'],
    ['constructor', 'stopped early (constructor)'],
  ])('says what stopped a run on either side: %s', async (stoppedBy, text) => {
    await withRecorder(async (record) => {
      const good = await record({ time: '2026-11-01T10:00:00Z', script: ALL_PASS, config: SAVED });
      const stopped = { ...good, stoppedBy };
      const pairOptions = { total: 3, selectionEdited: false };
      expect(comparePair(stopped, good, pairOptions)).toEqual({ refused: `Saved run ${text}.` });
      expect(comparePair(good, stopped, pairOptions)).toEqual({
        refused: `Your changes run ${text}.`,
      });
    });
  });
});
