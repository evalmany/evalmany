import { readFileSync } from 'node:fs';
import { runEval, type Scorer, type Span, wilson } from '@trialkit/core';
import { describe, expect, it, vi } from 'vitest';
import { calibrate, classifierJudge, type LabeledOutput, rubricJudge } from '../src/index.js';
import {
  aCase,
  caseIn,
  choiceText,
  evalOf,
  fakeModel,
  judgeData,
  rejection,
  verdictText,
} from './helpers.js';

type Human = boolean | string;
type Labeled = LabeledOutput<string, string, string>;

/** A scorer with a fixed verdict per case: a boolean is a pass flag, a string is a class label. */
function fixedJudge(verdicts: Record<string, Human>): Scorer<string, string, string> {
  return {
    name: 'fixed',
    version: '1',
    score({ evalCase }) {
      const verdict = verdicts[evalCase.id];
      if (verdict === undefined) throw new Error(`no verdict for ${evalCase.id}`);
      return typeof verdict === 'boolean'
        ? { value: verdict ? 1 : 0, pass: verdict, reason: `verdict ${evalCase.id}` }
        : { value: 1, pass: true, reason: `label ${evalCase.id}`, data: { label: verdict } };
    },
  };
}

/**
 * Cases c1, c2, ... from a table: [what the human said, what the judge says, how many cases].
 * Returns the labeled cases and a judge that gives the stated verdicts.
 */
function fromTable<T extends Human>(table: readonly (readonly [T, T, number])[]) {
  const labeled: Labeled[] = [];
  const verdicts: Record<string, T> = {};
  for (const [human, judge, count] of table) {
    for (let i = 0; i < count; i += 1) {
      const id = `c${labeled.length + 1}`;
      labeled.push({
        evalCase: aCase<string, string>(id, `input ${id}`),
        output: `output ${id}`,
        label: human,
      });
      verdicts[id] = judge;
    }
  }
  return { labeled, judge: fixedJudge(verdicts) };
}

describe('calibrate: statistics', () => {
  it('computes agreement, kappa and the confusion matrix of a known pass/fail table', async () => {
    // Human pass: 4 cases that the judge passes, 1 that it fails.
    // Human fail: 2 cases that the judge passes, 3 that it fails.
    const { labeled, judge } = fromTable([
      [true, true, 4],
      [true, false, 1],
      [false, true, 2],
      [false, false, 3],
    ]);
    const report = await calibrate(judge, labeled);

    expect(report.n).toBe(10);
    // 7 of 10 agree.
    expect(report.agreement).toBe(0.7);
    // By hand: people passed 5 and failed 5; the judge passed 6 and failed 4. Chance agreement is
    // 0.5 x 0.6 + 0.5 x 0.4 = 0.5, so kappa = (0.7 - 0.5) / (1 - 0.5) = 0.4.
    expect(report.kappa).toBe(0.4);
    expect(report.confusion).toEqual({
      false: { false: 3, true: 2 },
      true: { false: 1, true: 4 },
    });
    expect(report.disagreements).toEqual([
      { caseId: 'c5', human: true, judgeLabel: false, reason: 'verdict c5' },
      { caseId: 'c6', human: false, judgeLabel: true, reason: 'verdict c6' },
      { caseId: 'c7', human: false, judgeLabel: true, reason: 'verdict c7' },
    ]);
    expect(report.errors).toEqual([]);
    expect(report.usage).toEqual({ inputTokens: 0, outputTokens: 0 });
  });

  it('computes them for three labels, with a complete matrix', async () => {
    // Rows are the human label, columns the judge label.
    //        A  B  C
    //   A    5  1  0   (6)
    //   B    1  4  1   (6)
    //   C    0  2  6   (8)
    //       (6) (7) (7)  n = 20, on the diagonal: 15
    const { labeled, judge } = fromTable([
      ['A', 'A', 5],
      ['A', 'B', 1],
      ['B', 'A', 1],
      ['B', 'B', 4],
      ['B', 'C', 1],
      ['C', 'B', 2],
      ['C', 'C', 6],
    ]);
    const report = await calibrate(judge, labeled);

    expect(report.n).toBe(20);
    expect(report.agreement).toBe(0.75);
    // By hand: chance = (6 x 6 + 6 x 7 + 8 x 7) / 20^2 = 134 / 400 = 0.335, so
    // kappa = (0.75 - 0.335) / (1 - 0.335) = 0.415 / 0.665 = 83 / 133.
    expect(report.kappa).toBeCloseTo(83 / 133, 12);
    expect(report.kappa).toBeCloseTo(0.62406, 5);
    expect(report.confusion).toEqual({
      A: { A: 5, B: 1, C: 0 },
      B: { A: 1, B: 4, C: 1 },
      C: { A: 0, B: 2, C: 6 },
    });
    expect(report.disagreements.map((d) => [d.caseId, d.human, d.judgeLabel])).toEqual([
      ['c6', 'A', 'B'],
      ['c7', 'B', 'A'],
      ['c12', 'B', 'C'],
      ['c13', 'C', 'B'],
      ['c14', 'C', 'B'],
    ]);
  });

  it('computes a many-label permuted table, and lists the case where the judge threw', async () => {
    // Five labels, each judged as the next one: every pair disagrees and the matrix is a cycle.
    const { labeled, judge: fixed } = fromTable([
      ['A', 'B', 4],
      ['B', 'C', 4],
      ['C', 'D', 4],
      ['D', 'E', 4],
      ['E', 'A', 4],
    ]);
    labeled.push({
      evalCase: aCase<string, string>('err', 'input err'),
      output: 'output err',
      label: 'A',
    });
    const judge: Scorer<string, string, string> = {
      ...fixed,
      score(args) {
        if (args.evalCase.id === 'err') {
          throw Object.assign(new Error('judge down'), { status: 503 });
        }
        return fixed.score(args);
      },
    };
    const report = await calibrate(judge, labeled);

    expect(report.n).toBe(20);
    expect(report.agreement).toBe(0);
    // Each label holds 4 rows and 4 columns, so chance = 5 x (4 x 4) / 400 = 1 / 5, and
    // kappa = (0 - 1/5) / (1 - 1/5) = -1/4.
    expect(report.kappa).toBe(-0.25);
    expect(report.confusion).toEqual({
      A: { A: 0, B: 4, C: 0, D: 0, E: 0 },
      B: { A: 0, B: 0, C: 4, D: 0, E: 0 },
      C: { A: 0, B: 0, C: 0, D: 4, E: 0 },
      D: { A: 0, B: 0, C: 0, D: 0, E: 4 },
      E: { A: 4, B: 0, C: 0, D: 0, E: 0 },
    });
    expect(report.errors).toEqual([{ caseId: 'err', message: 'judge down' }]);
  });

  it('is 0 when the judge agrees no more than chance, and negative when it is worse', async () => {
    const none = fromTable([
      [true, true, 1],
      [true, false, 1],
      [false, true, 1],
      [false, false, 1],
    ]);
    expect((await calibrate(none.judge, none.labeled)).kappa).toBe(0);

    const opposite = fromTable([
      [true, false, 1],
      [false, true, 1],
    ]);
    const report = await calibrate(opposite.judge, opposite.labeled);
    expect(report.agreement).toBe(0);
    expect(report.kappa).toBe(-1);
  });

  it('is 1 for full agreement on both labels', async () => {
    const { labeled, judge } = fromTable([
      [true, true, 3],
      [false, false, 2],
    ]);
    const report = await calibrate(judge, labeled);
    expect([report.agreement, report.kappa]).toEqual([1, 1]);
    expect(report.disagreements).toEqual([]);
  });

  it('adds a row and a column for a label that only one side used', async () => {
    const { labeled, judge } = fromTable([
      ['A', 'A', 1],
      ['A', 'D', 1],
    ]);
    const report = await calibrate(judge, labeled);
    expect(report.confusion).toEqual({ A: { A: 1, D: 1 }, D: { A: 0, D: 0 } });
    expect([report.agreement, report.kappa]).toEqual([0.5, 0]);
  });

  it('has no kappa when everybody used one label', async () => {
    const same = fromTable([[true, true, 5]]);
    const report = await calibrate(same.judge, same.labeled);
    expect(report.n).toBe(5);
    expect(report.agreement).toBe(1);
    expect(report.kappa).toBeNaN();
    expect(report.confusion).toEqual({ true: { true: 5 } });
  });

  it('keeps a label such as __proto__ as a key of the matrix', async () => {
    const { labeled, judge } = fromTable([['__proto__', 'x', 1]]);
    const report = await calibrate(judge, labeled);
    expect(Object.keys(report.confusion)).toEqual(['__proto__', 'x']);
    expect(Object.getPrototypeOf(report.confusion)).toBe(Object.prototype);
  });
});

describe('calibrate: input', () => {
  // `calibrate` runs on `runEval`, which does not run an eval that has no case.
  it('rejects an empty list: there is nothing to agree on', async () => {
    const error = await rejection(calibrate(fixedJudge({}), []));
    expect(error).toBeInstanceOf(TypeError);
    expect(error.message).toContain('no cases');
  });

  it('rejects two cases with one id, because a result is found by its case id', async () => {
    const { labeled, judge } = fromTable([[true, true, 2]]);
    const [first] = labeled;
    const twice = first ? [first, first] : [];
    const error = await rejection(calibrate(judge, twice));
    expect(error).toBeInstanceOf(TypeError);
    expect(error.message).toContain('"c1"');
  });
});

describe('calibrate: errors', () => {
  it('lists a case where the judge throws and leaves it out of the agreement', async () => {
    const { labeled, judge: fixed } = fromTable([
      [true, true, 1],
      [true, false, 1],
      [true, true, 1],
    ]);
    const judge: Scorer<string, string, string> = {
      ...fixed,
      score(args) {
        // An HTTP error: core ends the trial in `error`.
        if (args.evalCase.id === 'c3') {
          throw Object.assign(new Error('judge down'), { status: 503 });
        }
        return fixed.score(args);
      },
    };
    const report = await calibrate(judge, labeled);
    expect(report.errors).toEqual([{ caseId: 'c3', message: 'judge down' }]);
    expect(report.n).toBe(2);
    expect(report.agreement).toBe(0.5);
    expect(report.confusion).toEqual({ false: { false: 0, true: 0 }, true: { false: 1, true: 1 } });
    expect(report.disagreements.map((d) => d.caseId)).toEqual(['c2']);
  });

  // In an eval, such an error is a failing score. A judge that threw gave no verdict, so it is not
  // one: counted as one, it would disagree with the human `true` and change the numbers.
  it('lists a case where the judge throws an error that is not about infrastructure, and counts no verdict', async () => {
    const { labeled, judge: fixed } = fromTable([
      [true, true, 1],
      [true, false, 1],
      [true, true, 1],
    ]);
    const judge: Scorer<string, string, string> = {
      ...fixed,
      score(args) {
        if (args.evalCase.id === 'c3') throw new TypeError('the picker could not read the output');
        return fixed.score(args);
      },
    };
    const report = await calibrate(judge, labeled);
    expect(report.errors).toEqual([
      { caseId: 'c3', message: 'the picker could not read the output' },
    ]);
    expect(report.n).toBe(2);
    expect(report.agreement).toBe(0.5);
    expect(report.disagreements.map((d) => d.caseId)).toEqual(['c2']);
  });

  it('lists a case where a picker of a judge returns undefined, or throws', async () => {
    const labeled: Labeled[] = ['a', 'b', 'c'].map((id) => ({
      evalCase: aCase<string, string>(id, id),
      output: id,
      label: true,
    }));
    const model = fakeModel(() => verdictText(true));
    const judge = rubricJudge<string, string, string>({
      model,
      rubric: 'r',
      output: (output) => {
        if (output === 'b') throw new RangeError('no summary in b');
        return output === 'a' ? undefined : output;
      },
    });
    const report = await calibrate(judge, labeled);
    expect(report.errors).toEqual([
      { caseId: 'a', message: 'rubricJudge: the output picker returned undefined for case a' },
      { caseId: 'b', message: 'no summary in b' },
    ]);
    expect(report.n).toBe(1);
    expect(report.agreement).toBe(1);
    expect(model.requests).toHaveLength(1);
  });

  it('lists a rejected promise, and a thrown value that is not an Error', async () => {
    const { labeled, judge: fixed } = fromTable([[true, true, 3]]);
    const judge: Scorer<string, string, string> = {
      ...fixed,
      async score(args) {
        if (args.evalCase.id === 'c1') throw new TypeError('async failure');
        // biome-ignore lint/style/useThrowOnlyError: the test is about a thrown value that is not an Error
        if (args.evalCase.id === 'c2') throw 'plain text';
        return fixed.score(args);
      },
    };
    const report = await calibrate(judge, labeled);
    expect(report.errors).toEqual([
      { caseId: 'c1', message: 'async failure' },
      { caseId: 'c2', message: '"plain text"' },
    ]);
    expect(report.n).toBe(1);
  });

  // A handler that can throw would turn one failed judge call into a failed calibration.
  it('describes a thrown value that cannot be turned into text, without throwing itself', async () => {
    const { labeled, judge: fixed } = fromTable([[true, true, 2]]);
    const judge: Scorer<string, string, string> = {
      ...fixed,
      score(args) {
        if (args.evalCase.id === 'c1') throw Object.create(null);
        return fixed.score(args);
      },
    };
    const report = await calibrate(judge, labeled);
    expect(report.errors).toHaveLength(1);
    expect(report.errors[0]?.caseId).toBe('c1');
    expect(typeof report.errors[0]?.message).toBe('string');
    expect(report.n).toBe(1);
  });

  it('lists every case when no verdict can be read, and reports no numbers', async () => {
    const judge = rubricJudge({ model: fakeModel(() => 'no JSON here'), rubric: 'r' });
    const labeled: Labeled[] = ['a', 'b'].map((id) => ({
      evalCase: aCase<string, string>(id, id),
      output: id,
      label: true,
    }));
    const report = await calibrate(judge, labeled);
    expect(report.n).toBe(0);
    expect(report.agreement).toBeNaN();
    expect(report.errors.map((e) => e.caseId)).toEqual(['a', 'b']);
    expect(report.errors[0]?.message).toMatch(/^judge reply unreadable: /);
  });

  it('lists a case with a class label when the score has no data.label', async () => {
    const { labeled, judge } = fromTable([[true, true, 1]]);
    const [only] = labeled;
    const report = await calibrate(judge, only ? [{ ...only, label: 'polite' }] : []);
    expect(report.n).toBe(0);
    expect(report.errors).toHaveLength(1);
    expect(report.errors[0]?.message).toContain('data.label');
    expect(report.errors[0]?.message).toContain('polite');
  });

  it('lists a case where the judge calls ctx.skip, with the reason', async () => {
    const judge: Scorer<string, string, string> = {
      name: 'skipper',
      version: '1',
      score: ({ ctx }) => ctx.skip('not today'),
    };
    const report = await calibrate(judge, fromTable([[true, true, 1]]).labeled);
    expect(report.errors).toEqual([{ caseId: 'c1', message: 'not today' }]);
  });
});

describe('calibrate: the trial context', () => {
  it('has the case id, trial 1 and a signal that is not aborted', async () => {
    const seen: [string, number, boolean][] = [];
    const judge: Scorer<string, string, string> = {
      name: 'spy',
      version: '1',
      score({ ctx }) {
        ctx.attach('note', 1);
        seen.push([ctx.caseId, ctx.trial, ctx.signal.aborted]);
        return { value: 1, pass: true };
      },
    };
    await calibrate(judge, fromTable([[true, true, 2]]).labeled);
    expect(seen).toEqual([
      ['c1', 1, false],
      ['c2', 1, false],
    ]);
  });

  it('adds up the usage of every call, also of a call that throws', async () => {
    const judge: Scorer<string, string, string> = {
      name: 'costly',
      version: '1',
      score({ evalCase, ctx }) {
        ctx.addUsage({ inputTokens: 100, outputTokens: 10 });
        if (evalCase.id === 'c3') throw new Error('late failure');
        return { value: 1, pass: true };
      },
    };
    const report = await calibrate(judge, fromTable([[true, true, 3]]).labeled);
    expect(report.usage).toEqual({ inputTokens: 300, outputTokens: 30 });
    expect(report.errors).toHaveLength(1);
  });

  it('rejects usage that is not valid, as a trial does', async () => {
    const judge: Scorer<string, string, string> = {
      name: 'broken',
      version: '1',
      score({ ctx }) {
        ctx.addUsage({ inputTokens: -1 });
        return { value: 1, pass: true };
      },
    };
    const report = await calibrate(judge, fromTable([[true, true, 1]]).labeled);
    expect(report.errors).toHaveLength(1);
    expect(report.errors[0]?.message).toContain('addUsage');
    expect(report.usage).toEqual({ inputTokens: 0, outputTokens: 0 });
  });
});

describe('calibrate: concurrency', () => {
  /**
   * A judge whose calls wait until `open()`. `state.running` is the number of calls that wait now,
   * and `state.most` the most that waited together. The calls start after the run starts, so
   * `reached(n)` waits until n calls wait at once: no timer.
   */
  function gatedJudge() {
    const gate = Promise.withResolvers<void>();
    const state = { running: 0, most: 0 };
    const watchers: { count: number; reached: () => void }[] = [];
    const judge: Scorer<string, string, string> = {
      name: 'gated',
      version: '1',
      async score() {
        state.running += 1;
        state.most = Math.max(state.most, state.running);
        for (const watcher of watchers) {
          if (state.running >= watcher.count) watcher.reached();
        }
        await gate.promise;
        state.running -= 1;
        return { value: 0, pass: false };
      },
    };
    const reached = (count: number): Promise<void> => {
      const { promise, resolve } = Promise.withResolvers<void>();
      if (state.running >= count) resolve();
      else watchers.push({ count, reached: resolve });
      return promise;
    };
    return { judge, state, reached, open: () => gate.resolve() };
  }
  const humans = (count: number) => fromTable([[true, true, count]]).labeled;

  it('runs 4 calls at a time by default', async () => {
    const { judge, state, reached, open } = gatedJudge();
    const run = calibrate(judge, humans(10));
    await reached(4);
    open();
    const report = await run;
    expect(report.n).toBe(10);
    expect(state.most).toBe(4);
  });

  it.each([1, 2, 3, Number.POSITIVE_INFINITY])(
    'runs %s calls at a time when asked, with 6 cases',
    async (concurrency) => {
      const { judge, state, reached, open } = gatedJudge();
      const run = calibrate(judge, humans(6), { concurrency });
      await reached(Math.min(concurrency, 6));
      open();
      const report = await run;
      expect(report.n).toBe(6);
      expect(state.most).toBe(Math.min(concurrency, 6));
    },
  );

  it('keeps the order of the cases, whatever call ends first', async () => {
    const gates = Object.fromEntries(
      ['c1', 'c2', 'c3'].map((id) => [id, Promise.withResolvers<void>()]),
    );
    const allStarted = Promise.withResolvers<void>();
    let started = 0;
    const judge: Scorer<string, string, string> = {
      name: 'ordered',
      version: '1',
      async score({ evalCase }) {
        started += 1;
        if (started === 3) allStarted.resolve();
        await gates[evalCase.id]?.promise;
        return { value: 0, pass: false };
      },
    };
    const run = calibrate(judge, humans(3), { concurrency: 3 });
    await allStarted.promise;
    // The calls end in the reverse order of the cases.
    for (const id of ['c3', 'c2', 'c1']) gates[id]?.resolve();
    const report = await run;
    expect(report.disagreements.map((d) => d.caseId)).toEqual(['c1', 'c2', 'c3']);
  });

  it.each([0, -1, 1.5, Number.NaN])('rejects the concurrency %s', async (concurrency) => {
    const { judge } = gatedJudge();
    const error = await rejection(calibrate(judge, humans(1), { concurrency }));
    expect(error).toBeInstanceOf(RangeError);
    expect(error.message).toContain('concurrency');
  });
});

describe('calibrate: signal and time limit', () => {
  const humans = (count: number) => fromTable([[true, true, count]]).labeled;

  it('rejects with the reason of the signal, stops the call that waits and starts no other', async () => {
    const controller = new AbortController();
    const reason = new Error('stop calibrating');
    const started = Promise.withResolvers<void>();
    const signals: AbortSignal[] = [];
    const judge: Scorer<string, string, string> = {
      name: 'waiting',
      version: '1',
      async score({ ctx }) {
        signals.push(ctx.signal);
        started.resolve();
        const aborted = Promise.withResolvers<never>();
        ctx.signal.addEventListener('abort', () => aborted.reject(ctx.signal.reason), {
          once: true,
        });
        await aborted.promise;
        return { value: 1, pass: true };
      },
    };
    const run = calibrate(judge, humans(3), { concurrency: 1, signal: controller.signal });
    await started.promise;
    controller.abort(reason);
    await expect(run).rejects.toBe(reason);
    expect(signals).toHaveLength(1);
    expect(signals[0]?.aborted).toBe(true);
  });

  it('rejects at once when the signal is aborted already, and calls no judge', async () => {
    const controller = new AbortController();
    controller.abort(new Error('never started'));
    let calls = 0;
    const judge: Scorer<string, string, string> = {
      name: 'counting',
      version: '1',
      score() {
        calls += 1;
        return { value: 1, pass: true };
      },
    };
    await expect(calibrate(judge, humans(2), { signal: controller.signal })).rejects.toThrow(
      'never started',
    );
    expect(calls).toBe(0);
  });

  it('lists a call that takes longer than trialTimeoutMs, even when it ignores the signal', async () => {
    const trialTimeoutMs = 20;
    const blocked = Promise.withResolvers<void>();
    const judge: Scorer<string, string, string> = {
      name: 'hanging',
      version: '1',
      async score({ evalCase }) {
        if (evalCase.id === 'c2') {
          blocked.resolve();
          return Promise.withResolvers<never>().promise;
        }
        return { value: 1, pass: true };
      },
    };
    // Advance both the timer and the deadline clock after the blocked call starts.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    try {
      const pending = calibrate(judge, humans(3), { trialTimeoutMs });
      await blocked.promise;
      await vi.advanceTimersByTimeAsync(trialTimeoutMs + 1);
      const report = await pending;
      expect(report.n).toBe(2);
      expect(report.errors).toHaveLength(1);
      expect(report.errors[0]?.caseId).toBe('c2');
      expect(report.errors[0]?.message).toMatch(/timed out/);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([0, 1.5, Number.NaN])('rejects the trialTimeoutMs %s', async (trialTimeoutMs) => {
    const error = await rejection(calibrate(fixedJudge({}), humans(1), { trialTimeoutMs }));
    expect(error).toBeInstanceOf(RangeError);
    expect(error.message).toContain('trialTimeoutMs');
  });
});

describe('calibrate: real judges', () => {
  const ids = ['a', 'b', 'c', 'd'];
  const cases = (label: (id: string) => Human): Labeled[] =>
    ids.map((id) => ({
      evalCase: aCase<string, string>(id, `input ${id}`),
      output: `output ${id}`,
      label: label(id),
    }));

  it('compares the pass flag of a rubric judge with a human pass or fail', async () => {
    const decisions: Record<string, boolean> = { a: true, b: true, c: false, d: true };
    const model = fakeModel((request) => ({
      text: verdictText(decisions[caseIn(request, ids)] ?? false, 'because'),
      usage: { inputTokens: 200, outputTokens: 20 },
    }));
    const judge = rubricJudge({ model, rubric: 'Names the limit.' });
    const human: Record<string, boolean> = { a: true, b: false, c: false, d: true };
    const report = await calibrate(
      judge,
      cases((id) => human[id] ?? false),
    );

    expect(report.n).toBe(4);
    expect(report.agreement).toBe(0.75);
    // People passed 2 and failed 2; the judge passed 3 and failed 1. Chance: 0.5 x 0.75 + 0.5 x 0.25 = 0.5.
    expect(report.kappa).toBe(0.5);
    expect(report.confusion).toEqual({ false: { false: 1, true: 1 }, true: { false: 0, true: 2 } });
    expect(report.results).toEqual([
      { caseId: 'a', human: true, judgeLabel: true },
      { caseId: 'b', human: false, judgeLabel: true },
      { caseId: 'c', human: false, judgeLabel: false },
      { caseId: 'd', human: true, judgeLabel: true },
    ]);
    expect(report.disagreements).toEqual([
      { caseId: 'b', human: false, judgeLabel: true, reason: 'because' },
    ]);
    expect(report.usage).toEqual({ inputTokens: 800, outputTokens: 80 });
    expect(model.requests).toHaveLength(4);
  });

  it('compares the label of a classifier with a human label', async () => {
    const replies: Record<string, string> = { a: 'polite', b: 'rude', c: 'polite', d: 'unclear' };
    const model = fakeModel((request) => {
      const id = caseIn(request, ids);
      return choiceText(replies[id] ?? 'polite', `reason ${id}`);
    });
    const judge = classifierJudge({
      model,
      rubric: 'Rate the tone.',
      choices: { polite: 1, rude: 0 },
    });
    const human: Record<string, string> = { a: 'polite', b: 'rude', c: 'rude', d: 'polite' };
    const report = await calibrate(
      judge,
      cases((id) => human[id] ?? ''),
    );

    // d: the label "unclear" is not one of the choices, so the judge threw.
    expect(report.errors).toHaveLength(1);
    expect(report.errors[0]).toMatchObject({ caseId: 'd' });
    expect(report.errors[0]?.message).toContain('unclear');
    expect(report.n).toBe(3);
    expect(report.agreement).toBeCloseTo(2 / 3, 12);
    expect(report.confusion).toEqual({
      polite: { polite: 1, rude: 0 },
      rude: { polite: 1, rude: 1 },
    });
    expect(report.results).toEqual([
      { caseId: 'a', human: 'polite', judgeLabel: 'polite' },
      { caseId: 'b', human: 'rude', judgeLabel: 'rude' },
      { caseId: 'c', human: 'rude', judgeLabel: 'polite' },
    ]);
    expect(report.disagreements).toEqual([
      { caseId: 'c', human: 'rude', judgeLabel: 'polite', reason: 'reason c' },
    ]);
  });

  it('compares the pass flag of a classifier with a human pass or fail', async () => {
    const polite = ['a', 'd'];
    const model = fakeModel((request) =>
      choiceText(polite.includes(caseIn(request, ids)) ? 'polite' : 'rude'),
    );
    const judge = classifierJudge({
      model,
      rubric: 'Rate the tone.',
      choices: { polite: 1, rude: 0 },
    });
    const report = await calibrate(
      judge,
      cases((id) => polite.includes(id)),
    );
    expect(report).toMatchObject({ n: 4, agreement: 1, errors: [], disagreements: [] });
  });
});

describe('calibrate: recorded spans', () => {
  const span = (spanId: string): Span => ({ name: spanId, spanId, status: 'ok', attributes: {} });
  const labeled: Labeled[] = [
    { evalCase: aCase('a', 'in a'), output: 'out a', label: true, spans: [span('s1'), span('s2')] },
    { evalCase: aCase('b', 'in b'), output: 'out b', label: true, spans: [span('s3')] },
  ];

  it('replays the spans of each case once, in order, through core validation', async () => {
    const before = JSON.stringify(labeled);
    const seen: string[][] = [];
    const judge: Scorer<string, string, string> = {
      name: 'span-evidence',
      version: '1',
      score({ spans, ctx, evalCase }) {
        expect(spans).toEqual(labeled.find((item) => item.evalCase.id === evalCase.id)?.spans);
        expect(ctx.spans).toEqual(spans);
        expect(Object.isFrozen(spans?.[0])).toBe(true);
        seen.push((spans ?? []).map(({ spanId }) => spanId));
        return { value: 1, pass: true };
      },
    };
    for (let repeat = 0; repeat < 2; repeat += 1) {
      const report = await calibrate(judge, labeled, { concurrency: 1 });
      expect(report.errors).toEqual([]);
      expect(report.n).toBe(2);
    }
    expect(seen).toEqual([['s1', 's2'], ['s3'], ['s1', 's2'], ['s3']]);
    expect(JSON.stringify(labeled)).toBe(before);
  });

  it('lists a case whose spans are invalid, without calling the judge for it', async () => {
    const judge = fixedJudge({ a: true, b: true });
    const repeated: Labeled[] = [
      { ...(labeled[0] as Labeled), spans: [span('s1'), span('s1')] },
      labeled[1] as Labeled,
    ];
    const report = await calibrate(judge, repeated, { concurrency: 1 });
    expect(report.n).toBe(1);
    expect(report.errors).toHaveLength(1);
    expect(report.errors[0]).toMatchObject({ caseId: 'a' });
    expect(report.errors[0]?.message).toContain('spanId must be unique');
    expect(report.results).toEqual([{ caseId: 'b', human: true, judgeLabel: true }]);
  });

  it('refuses accessor-backed spans before replaying labeled evidence', async () => {
    let reads = 0;
    const raw = {
      ...span('raw'),
      get attributes() {
        reads++;
        return {};
      },
    };
    const input = { ...(labeled[0] as Labeled), spans: [raw] };
    const report = await calibrate(fixedJudge({ a: true }), [input]);
    expect(report.errors[0]?.message).toContain('spans[0].attributes');
    expect(report.n).toBe(0);
    expect(reads).toBe(0);
  });

  it.each(['data', 'getter'] as const)('refuses inherited spans (%s)', async (kind) => {
    let reads = 0;
    const prototype = Object.defineProperty(
      {},
      'spans',
      kind === 'data'
        ? { value: [span('raw')] }
        : {
            get() {
              reads++;
              return [span('raw')];
            },
          },
    );
    const input: Labeled = { evalCase: aCase('a', 'in a'), output: 'out a', label: true };
    Object.setPrototypeOf(input, prototype);
    const report = await calibrate(fixedJudge({ a: true }), [input]);
    expect(report.errors).toEqual([
      { caseId: 'a', message: 'calibrate: labeled.spans must be plain JSON data' },
    ]);
    expect(report.n).toBe(0);
    expect(reads).toBe(0);
  });

  it('replays a span at the byte limit when its optional fields are null', async () => {
    const attributes = { fill: '' };
    const raw: Span = { ...span('raw'), attributes };
    attributes.fill = 'x'.repeat(1_048_576 - JSON.stringify([raw]).length);
    const input = {
      ...(labeled[0] as Labeled),
      spans: [{ ...raw, parentSpanId: null, start: null, end: null } as unknown as Span],
    };
    const report = await calibrate(fixedJudge({ a: true }), [input]);
    expect(report.errors).toEqual([]);
    expect(report.n).toBe(1);
  });
});

describe('calibrate: the judge of the report', () => {
  const labeled = (...ids: string[]): Labeled[] =>
    ids.map((id) => ({ evalCase: aCase(id, `input ${id}`), output: `output ${id}`, label: true }));

  it('has the fields that the same judge records in an eval, so that scores can be checked against it', async () => {
    const model = fakeModel(() => verdictText(true), 'fake:first');
    const judge = rubricJudge({ model, rubric: 'Be exact.', temperature: 0.5 });
    const report = await calibrate(judge, labeled('a'));
    const run = await runEval(evalOf([judge], ['a']));
    const score = run.cases[0]?.trials[0]?.scores[0];
    if (score === undefined) throw new Error('the eval gave no score');
    const { template, model: modelId, promptHash, settingsHash, promptSource } = judgeData(score);
    expect(report.judge).toEqual({
      template,
      model: modelId,
      promptHash,
      settingsHash,
      promptSource,
    });
    expect(report.judge?.template).toBe('rubric@1');
    expect(report.judge?.model).toBe('fake:first');
  });

  it('rejects a mix of judges after every judge call ran: only the scores tell the judge', async () => {
    const first = fakeModel(() => verdictText(true), 'fake:first');
    const second = fakeModel(() => verdictText(true), 'fake:second');
    const judges: Record<string, Scorer<string, string, string>> = {
      c1: rubricJudge({ model: first, rubric: 'Be exact.' }),
      c2: rubricJudge({ model: second, rubric: 'Be exact.' }),
      c3: rubricJudge({ model: second, rubric: 'Be exact.' }),
    };
    const router: Scorer<string, string, string> = {
      name: 'router',
      version: '1',
      score(args) {
        const judge = judges[args.evalCase.id];
        if (judge === undefined) throw new Error(`no judge for ${args.evalCase.id}`);
        return judge.score(args);
      },
    };
    const error = await rejection(calibrate(router, labeled('c1', 'c2', 'c3')));
    expect(error).toBeInstanceOf(TypeError);
    expect([first.requests.length, second.requests.length]).toEqual([1, 2]);
  });
});

describe('calibrate: repeats', () => {
  const span = (spanId: string): Span => ({ name: spanId, spanId, status: 'ok', attributes: {} });

  /** A judge that gives the labels of a case in call order, and counts its calls. */
  function scripted(labels: Record<string, readonly boolean[]>) {
    const calls: [string, number][] = [];
    const judge: Scorer<string, string, string> = {
      name: 'scripted',
      version: '1',
      score({ evalCase, ctx }) {
        calls.push([evalCase.id, ctx.trial]);
        const pass = labels[evalCase.id]?.[ctx.trial - 1];
        if (pass === undefined) throw new Error(`no call ${ctx.trial} for ${evalCase.id}`);
        return { value: pass ? 1 : 0, pass, reason: `call ${ctx.trial}` };
      },
    };
    return { judge, calls };
  }

  it('has no stability for repeats of 1 or an omitted repeats, and one call for each case', async () => {
    const { judge, calls } = scripted({ c1: [true], c2: [false] });
    const { labeled } = fromTable([[true, true, 2]]);
    for (const options of [{}, { repeats: 1 }]) {
      const report = await calibrate(judge, labeled, options);
      expect(report.stability).toBeUndefined();
      expect('stability' in report).toBe(false);
    }
    expect(calls).toHaveLength(4);
  });

  it('takes agreement, kappa, the matrix and the disagreements from the first call only', async () => {
    // c1: the first call agrees with the human, the later ones do not. c2: the first call
    // disagrees, the later ones agree.
    const { judge } = scripted({ c1: [true, false, false], c2: [false, true, true] });
    const { labeled } = fromTable([[true, true, 2]]);
    const report = await calibrate(judge, labeled, { repeats: 3 });
    expect(report.n).toBe(2);
    expect(report.agreement).toBe(0.5);
    expect(report.results).toEqual([
      { caseId: 'c1', human: true, judgeLabel: true },
      { caseId: 'c2', human: true, judgeLabel: false },
    ]);
    expect(report.disagreements).toEqual([
      { caseId: 'c2', human: true, judgeLabel: false, reason: 'call 1' },
    ]);
    expect(report.confusion).toEqual({ false: { false: 0, true: 0 }, true: { false: 1, true: 1 } });
    expect(report.stability).toMatchObject({ repeats: 3, n: 2, stable: 0, rate: 0 });
    expect(report.stability?.unstable).toEqual([
      { caseId: 'c1', human: true, judgeLabels: [true, false, false] },
      { caseId: 'c2', human: true, judgeLabels: [false, true, true] },
    ]);
  });

  it('makes every call: a decided verdict does not stop the calls, and the trial numbers run from 1', async () => {
    const { judge, calls } = scripted({
      c1: [false, false, false, false],
      c2: [true, true, true, true],
    });
    const { labeled } = fromTable([[true, true, 2]]);
    const report = await calibrate(judge, labeled, { repeats: 4, concurrency: 1 });
    expect(calls.map(([id, trial]) => `${id}:${trial}`)).toEqual([
      'c1:1',
      'c1:2',
      'c1:3',
      'c1:4',
      'c2:1',
      'c2:2',
      'c2:3',
      'c2:4',
    ]);
    expect(report.stability).toMatchObject({ n: 2, stable: 2, rate: 1 });
  });

  it('sets the interval with wilson of the stable cases over the cases with a verdict for every call', async () => {
    const { judge } = scripted({
      c1: [true, true],
      c2: [true, true],
      c3: [true, false],
      c4: [true, true],
    });
    const { labeled } = fromTable([[true, true, 4]]);
    const report = await calibrate(judge, labeled, { repeats: 2 });
    expect(report.stability?.interval).toEqual(wilson(3, 4));
    expect(report.stability?.rate).toBe(0.75);
  });

  it('replays the spans for every call and adds up the usage of every call', async () => {
    const seen: string[][] = [];
    const judge: Scorer<string, string, string> = {
      name: 'costly',
      version: '1',
      score({ ctx }) {
        ctx.addUsage({ inputTokens: 100, outputTokens: 10 });
        seen.push(ctx.spans.map(({ spanId }) => spanId));
        return { value: 1, pass: true };
      },
    };
    const labeled: Labeled[] = [
      {
        evalCase: aCase('a', 'in a'),
        output: 'out a',
        label: true,
        spans: [span('s1'), span('s2')],
      },
    ];
    const report = await calibrate(judge, labeled, { repeats: 3 });
    expect(seen).toEqual([
      ['s1', 's2'],
      ['s1', 's2'],
      ['s1', 's2'],
    ]);
    expect(report.usage).toEqual({ inputTokens: 300, outputTokens: 30 });
  });

  it('lists a later call that skips, with its reason, and makes no further call', async () => {
    const calls: number[] = [];
    const judge: Scorer<string, string, string> = {
      name: 'tired',
      version: '1',
      score({ ctx }) {
        calls.push(ctx.trial);
        if (ctx.trial === 2) ctx.skip('out of quota');
        return { value: 1, pass: true };
      },
    };
    const report = await calibrate(judge, fromTable([[true, true, 1]]).labeled, { repeats: 4 });
    expect(calls).toEqual([1, 2]);
    expect(report.n).toBe(1);
    expect(report.errors).toEqual([]);
    expect(report.stability?.n).toBe(0);
    expect(report.stability?.errors).toEqual([{ caseId: 'c1', message: 'out of quota', call: 2 }]);
  });

  it('lists a later call that times out, with the timeout, and makes no further call', async () => {
    const trialTimeoutMs = 20;
    const blocked = Promise.withResolvers<void>();
    const calls: number[] = [];
    const judge: Scorer<string, string, string> = {
      name: 'hanging',
      version: '1',
      async score({ ctx }) {
        calls.push(ctx.trial);
        if (ctx.trial === 2) {
          blocked.resolve();
          return Promise.withResolvers<never>().promise;
        }
        return { value: 1, pass: true };
      },
    };
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    try {
      const pending = calibrate(judge, fromTable([[true, true, 1]]).labeled, {
        repeats: 3,
        trialTimeoutMs,
      });
      await blocked.promise;
      await vi.advanceTimersByTimeAsync(trialTimeoutMs + 1);
      const report = await pending;
      expect(calls).toEqual([1, 2]);
      expect(report.n).toBe(1);
      expect(report.stability?.errors).toHaveLength(1);
      expect(report.stability?.errors[0]).toMatchObject({ caseId: 'c1', call: 2 });
      expect(report.stability?.errors[0]?.message).toMatch(/timed out/);
    } finally {
      vi.useRealTimers();
    }
  });

  it('lists a later call that throws an error that is not about infrastructure, not as a flip', async () => {
    const { judge, calls } = scripted({ c1: [true] });
    const report = await calibrate(judge, fromTable([[true, true, 1]]).labeled, { repeats: 3 });
    // The second call throws (the script has no label), and the third call is not made.
    expect(calls).toEqual([
      ['c1', 1],
      ['c1', 2],
    ]);
    expect(report.stability?.unstable).toEqual([]);
    expect(report.stability?.errors).toEqual([
      { caseId: 'c1', message: 'no call 2 for c1', call: 2 },
    ]);
  });

  it('calls a judge once for a case whose score cannot give a label, and lists the case once', async () => {
    const calls: number[] = [];
    const judge: Scorer<string, string, string> = {
      name: 'unlabeled',
      version: '1',
      score({ ctx }) {
        calls.push(ctx.trial);
        return { value: 1, pass: true };
      },
    };
    const { labeled } = fromTable([['polite', 'polite', 1]]);
    const report = await calibrate(judge, labeled, { repeats: 3 });
    expect(calls).toEqual([1]);
    expect(report.errors).toHaveLength(1);
    expect(report.errors[0]?.message).toContain('data.label');
    expect(report.stability).toMatchObject({ n: 0, stable: 0, errors: [] });
  });

  it.each([0, -1, 1.5, 21, Number.NaN, Number.POSITIVE_INFINITY, '3', true, null])(
    'rejects repeats of %s before any call',
    async (repeats) => {
      const { judge, calls } = scripted({ c1: [true] });
      const error = await rejection(
        calibrate(judge, fromTable([[true, true, 1]]).labeled, { repeats: repeats as number }),
      );
      expect(error).toBeInstanceOf(RangeError);
      expect(error.message).toContain('repeats must be an integer from 1 to 20');
      expect(calls).toEqual([]);
    },
  );

  it('accepts the cap', async () => {
    const { judge, calls } = scripted({ c1: Array(20).fill(true) });
    const report = await calibrate(judge, fromTable([[true, true, 1]]).labeled, { repeats: 20 });
    expect(calls).toHaveLength(20);
    expect(report.stability).toMatchObject({ repeats: 20, n: 1, stable: 1 });
  });

  it('stops the calls of a case whose score is a class instance without data.label, as core records it', async () => {
    // Core reads the fields of any object, so this score is valid, and it records plain data.
    class ClassScore {
      value = 1;
      pass = true;
      data = { note: 'no label' };
    }
    const calls: number[] = [];
    const judge: Scorer<string, string, string> = {
      name: 'class-score',
      version: '1',
      score({ ctx }) {
        calls.push(ctx.trial);
        return new ClassScore();
      },
    };
    const { labeled } = fromTable([['polite', 'polite', 1]]);
    const report = await calibrate(judge, labeled, { repeats: 5 });
    expect(calls).toEqual([1]);
    expect(report.errors).toHaveLength(1);
    expect(report.errors[0]?.message).toContain('data.label');
  });

  it('keeps calling for a case whose class-instance score has a label', async () => {
    class ClassScore {
      value = 1;
      pass = true;
      data = { label: 'polite' };
    }
    const calls: number[] = [];
    const judge: Scorer<string, string, string> = {
      name: 'class-score',
      version: '1',
      score({ ctx }) {
        calls.push(ctx.trial);
        return new ClassScore();
      },
    };
    const { labeled } = fromTable([['polite', 'polite', 1]]);
    const report = await calibrate(judge, labeled, { repeats: 3 });
    expect(calls).toEqual([1, 2, 3]);
    expect(report.errors).toEqual([]);
    expect(report.stability).toMatchObject({ n: 1, stable: 1, errors: [] });
  });

  it('reads the fields of a returned score once, so a getter that gives its label once still counts', async () => {
    class OnceScore {
      value = 1;
      pass = true;
      reads = 0;
      get data() {
        this.reads += 1;
        return this.reads === 1 ? { label: 'polite' } : { note: 'read again' };
      }
    }
    const calls: number[] = [];
    const judge: Scorer<string, string, string> = {
      name: 'once',
      version: '1',
      score({ ctx }) {
        calls.push(ctx.trial);
        return new OnceScore();
      },
    };
    const { labeled } = fromTable([['polite', 'polite', 1]]);
    const report = await calibrate(judge, labeled, { repeats: 3 });
    expect(calls).toEqual([1, 2, 3]);
    expect(report.errors).toEqual([]);
    expect(report.results).toEqual([{ caseId: 'c1', human: 'polite', judgeLabel: 'polite' }]);
    expect(report.stability).toMatchObject({ n: 1, stable: 1, errors: [] });
  });
});

const calibrationLabels = JSON.parse(
  readFileSync(new URL('../../../spec/fixtures/calibration-labels.json', import.meta.url), 'utf8'),
) as {
  invalid: (boolean | string)[];
  mixed: { id: string; label: boolean | string; key: string }[];
};

it('validates every human calibration label before scoring', async () => {
  let calls = 0;
  const judge = {
    name: 'labels',
    version: '1',
    score: () => {
      calls += 1;
      return { value: 1, pass: true, data: { label: '1' } };
    },
  };
  for (const label of calibrationLabels.invalid) {
    await expect(
      calibrate(judge, [
        { evalCase: aCase('valid', 'q'), output: 'a', label: true },
        { evalCase: aCase('bad', 'q'), output: 'a', label },
      ]),
    ).rejects.toThrow(/calibrate:.*bad.*label.*boolean or string/);
    expect(calls).toBe(0);
  }
});

it('keeps boolean and string calibration labels distinct', async () => {
  const report = await calibrate(
    {
      name: 'labels',
      version: '1',
      score: ({ output }: { output: boolean | string }) => ({
        value: 1,
        pass: typeof output === 'boolean' ? output : true,
        data: { label: output },
      }),
    },
    calibrationLabels.mixed.map(({ id, label }) => ({
      evalCase: aCase(id, 'q'),
      output: label,
      label,
    })),
  );
  expect(report.n).toBe(4);
  expect(report.kappa).toBe(1);
  for (const { key } of calibrationLabels.mixed) expect(report.confusion[key]?.[key]).toBe(1);
  expect(report.agreement * report.n + report.disagreements.length).toBe(report.n);
});
