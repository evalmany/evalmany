import { describe, expect, it } from 'vitest';
import { compareWithSaved, editedCaseIds, findBase } from '../src/compare.js';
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

  it('never returns the head run', async () => {
    await withRecorder(async (record) => {
      const old = await record({ time: '2026-11-01T10:00:00Z', script: ALL_PASS, config: SAVED });
      const head = await record({ time: '2026-11-02T10:00:00Z', script: ALL_PASS, config: SAVED });
      expect(findBase([old, head], { ...options, headRunId: head.runId })?.runId).toBe(old.runId);
      expect(findBase([head], { ...options, headRunId: head.runId })).toBeUndefined();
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

describe('compareWithSaved', () => {
  it('shows a flip and a regression of a gated case, and gives a verdict for a full run', async () => {
    await withRecorder(async (record) => {
      const tags = { a: ['regression'] };
      const base = await record({
        time: '2026-11-01T10:00:00Z',
        script: ALL_PASS,
        config: SAVED,
        tags,
      });
      const head = await record({
        time: '2026-11-02T10:00:00Z',
        script: { a: 'fail', b: 'pass', c: 'pass' },
        config: DRAFT,
        tags,
      });
      const result = compareWithSaved(base, head, { total: 3, edited: [] });
      expect(result.comparison.evals[0]?.flips.map(({ caseId, kind }) => [caseId, kind])).toEqual([
        ['a', 'regression'],
      ]);
      expect(result.comparison.regressed).toBe(true);
      expect(result).toMatchObject({ compared: 3, total: 3, verdict: true, notComparable: [] });
    });
  });

  it('gives no verdict when the head ran only some of the cases', async () => {
    await withRecorder(async (record) => {
      const base = await record({ time: '2026-11-01T10:00:00Z', script: ALL_PASS, config: SAVED });
      const head = await record({
        time: '2026-11-02T10:00:00Z',
        script: { a: 'pass', b: 'fail' },
        config: DRAFT,
      });
      const result = compareWithSaved(base, head, { total: 3, edited: [] });
      expect(result).toMatchObject({ compared: 2, total: 3, verdict: false });
      // The flip and the rates still show.
      expect(result.comparison.evals[0]?.flips.map(({ caseId }) => caseId)).toEqual(['b']);
      expect(result.comparison.evals[0]?.cases.onlyBase).toEqual(['c']);
      // The dataset hash differs because the head ran fewer cases: the comparison names it.
      expect(result.comparison.evals[0]?.differences.map(({ kind }) => kind)).toContain('dataset');
    });
  });

  it('lists an edited case as not comparable and leaves it out of the comparison', async () => {
    await withRecorder(async (record) => {
      const tags = { b: ['regression'] };
      const base = await record({
        time: '2026-11-01T10:00:00Z',
        script: ALL_PASS,
        config: SAVED,
        tags,
      });
      const head = await record({
        time: '2026-11-02T10:00:00Z',
        script: { a: 'pass', b: 'fail', c: 'pass' },
        config: DRAFT,
        tags,
      });
      const result = compareWithSaved(base, head, { total: 3, edited: ['b'] });
      expect(result).toMatchObject({ compared: 2, verdict: false, notComparable: ['b'] });
      // The edited case has no flip, no tag rate and no regression.
      expect(result.comparison.evals[0]?.flips).toEqual([]);
      expect(result.comparison.evals[0]?.tags).toEqual([]);
      expect(result.comparison.regressed).toBe(false);
    });
  });

  it('gives no verdict while a case is edited, also when every case was compared', async () => {
    await withRecorder(async (record) => {
      const base = await record({ time: '2026-11-01T10:00:00Z', script: ALL_PASS, config: SAVED });
      const head = await record({ time: '2026-11-02T10:00:00Z', script: ALL_PASS, config: DRAFT });
      // A caller that lists an edited id that the runs do not have (a case that the page added and did not run).
      expect(compareWithSaved(base, head, { total: 3, edited: [] }).verdict).toBe(true);
      expect(compareWithSaved(base, head, { total: 3, edited: ['new'] }).verdict).toBe(false);
    });
  });

  it('leaves a case with another input out of the count', async () => {
    await withRecorder(async (record) => {
      const base = await record({ time: '2026-11-01T10:00:00Z', script: ALL_PASS, config: SAVED });
      const head = await record({
        time: '2026-11-02T10:00:00Z',
        script: ALL_PASS,
        config: DRAFT,
        inputs: { b: 'a new input' },
      });
      const result = compareWithSaved(base, head, { total: 3, edited: [] });
      expect(result.comparison.evals[0]?.cases.inputChanged).toEqual(['b']);
      expect(result).toMatchObject({ compared: 2, verdict: false });
    });
  });

  it('does not count a case that errored in the head run', async () => {
    await withRecorder(async (record) => {
      const base = await record({ time: '2026-11-01T10:00:00Z', script: ALL_PASS, config: SAVED });
      const head = await record({
        time: '2026-11-02T10:00:00Z',
        script: { a: 'pass', b: 'error', c: 'pass' },
        config: DRAFT,
      });
      const result = compareWithSaved(base, head, { total: 3, edited: [] });
      expect(result).toMatchObject({ compared: 2, verdict: false });
      expect(result.comparison.regressed).toBe(true);
    });
  });

  it('reports no compared case when the runs share none', async () => {
    await withRecorder(async (record) => {
      const base = await record({
        time: '2026-11-01T10:00:00Z',
        script: { a: 'pass' },
        config: SAVED,
      });
      const head = await record({
        time: '2026-11-02T10:00:00Z',
        script: { x: 'pass' },
        config: DRAFT,
      });
      const result = compareWithSaved(base, head, { total: 1, edited: [] });
      expect(result).toMatchObject({ compared: 0, verdict: false });
      expect(result.comparison.evals).toEqual([]);
      expect(result.comparison.notCompared[0]?.cases?.onlyBase).toEqual(['a']);
    });
  });

  it('refuses to compare a run with itself', async () => {
    await withRecorder(async (record) => {
      const run = await record({ time: '2026-11-01T10:00:00Z', script: ALL_PASS, config: SAVED });
      expect(() => compareWithSaved(run, run, { total: 3, edited: [] })).toThrow(
        /base and head chose the same run id/,
      );
    });
  });
});

describe('editedCaseIds', () => {
  const loaded = [
    { id: 'a', input: 'one', expected: 'x', tags: ['t'] },
    { id: 'b', input: { text: 'two', n: 2 } },
    { id: 'c', input: 'three', metadata: { owner: 'me' } },
  ];

  it('lists an edit of input, expected or tags, and a new case, in draft order', () => {
    const draft = [
      { id: 'new', input: 'fresh' },
      { id: 'a', input: 'one changed', expected: 'x', tags: ['t'] },
      { id: 'b', input: { text: 'two', n: 2 }, expected: 'y' },
      { id: 'c', input: 'three', tags: ['t'] },
    ];
    expect(editedCaseIds(loaded, draft)).toEqual(['new', 'a', 'b', 'c']);
  });

  it('lists nothing for the same values with keys in another order, a null for an absent field and an empty list for absent tags', () => {
    const draft = [
      { tags: ['t'], expected: 'x', input: 'one', id: 'a' },
      { id: 'b', input: { n: 2, text: 'two' }, expected: null, tags: [] },
      { id: 'c', input: 'three', metadata: { owner: 'someone else' } },
    ];
    expect(editedCaseIds(loaded, draft)).toEqual([]);
  });

  it('does not list a case that the draft removed', () => {
    expect(editedCaseIds(loaded, [loaded[0] ?? {}])).toEqual([]);
  });
});
