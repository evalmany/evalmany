import type { Scorer } from '@trialkit/core';
import { describe, expect, it } from 'vitest';
import { calibrate, classifierJudge, type LabeledOutput, rubricJudge } from '../src/index.js';
import { aCase, caseIn, choiceText, fakeModel, rejection, verdictText } from './helpers.js';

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
        expected: human,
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
      { caseId: 'c5', human: true, judge: false, reason: 'verdict c5' },
      { caseId: 'c6', human: false, judge: true, reason: 'verdict c6' },
      { caseId: 'c7', human: false, judge: true, reason: 'verdict c7' },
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
    expect(report.disagreements.map((d) => [d.caseId, d.human, d.judge])).toEqual([
      ['c6', 'A', 'B'],
      ['c7', 'B', 'A'],
      ['c12', 'B', 'C'],
      ['c13', 'C', 'B'],
      ['c14', 'C', 'B'],
    ]);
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

  it('has no kappa when everybody used one label, and no numbers when there are no cases', async () => {
    const same = fromTable([[true, true, 5]]);
    const report = await calibrate(same.judge, same.labeled);
    expect(report.n).toBe(5);
    expect(report.agreement).toBe(1);
    expect(report.kappa).toBeNaN();
    expect(report.confusion).toEqual({ true: { true: 5 } });

    const empty = await calibrate(fixedJudge({}), []);
    expect(empty.n).toBe(0);
    expect(empty.agreement).toBeNaN();
    expect(empty.kappa).toBeNaN();
    expect(empty).toMatchObject({ confusion: {}, disagreements: [], errors: [] });
  });

  it('keeps a label such as __proto__ as a key of the matrix', async () => {
    const { labeled, judge } = fromTable([['__proto__', 'x', 1]]);
    const report = await calibrate(judge, labeled);
    expect(Object.keys(report.confusion)).toEqual(['__proto__', 'x']);
    expect(Object.getPrototypeOf(report.confusion)).toBe(Object.prototype);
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
        if (args.evalCase.id === 'c3') throw new Error('judge down');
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

  it('lists a rejected promise, and a thrown value that is not an Error', async () => {
    const { labeled, judge: fixed } = fromTable([[true, true, 3]]);
    const judge: Scorer<string, string, string> = {
      ...fixed,
      async score(args) {
        if (args.evalCase.id === 'c1') throw new TypeError('async failure');
        if (args.evalCase.id === 'c2') throw 'plain text';
        return fixed.score(args);
      },
    };
    const report = await calibrate(judge, labeled);
    expect(report.errors).toEqual([
      { caseId: 'c1', message: 'async failure' },
      { caseId: 'c2', message: 'plain text' },
    ]);
    expect(report.n).toBe(1);
  });

  it('lists every case when no verdict can be read, and reports no numbers', async () => {
    const judge = rubricJudge({ model: fakeModel(() => 'no JSON here'), rubric: 'r' });
    const labeled: Labeled[] = ['a', 'b'].map((id) => ({
      evalCase: aCase<string, string>(id, id),
      output: id,
      expected: true,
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
    const report = await calibrate(judge, only ? [{ ...only, expected: 'polite' }] : []);
    expect(report.n).toBe(0);
    expect(report.errors).toHaveLength(1);
    expect(report.errors[0]?.message).toContain('data.label');
    expect(report.errors[0]?.message).toContain('polite');
  });

  it('lists a case where the judge calls ctx.skip', async () => {
    const judge: Scorer<string, string, string> = {
      name: 'skipper',
      version: '1',
      score: ({ ctx }) => ctx.skip('not today'),
    };
    const report = await calibrate(judge, fromTable([[true, true, 1]]).labeled);
    expect(report.errors).toHaveLength(1);
    expect(report.errors[0]?.caseId).toBe('c1');
    expect(report.errors[0]?.message).toContain('not today');
  });
});

describe('calibrate: the trial context', () => {
  it('has the case id, one attempt and a signal that never aborts', async () => {
    const seen: [string, number, boolean][] = [];
    const judge: Scorer<string, string, string> = {
      name: 'spy',
      version: '1',
      score({ ctx }) {
        ctx.attach('note', 1);
        seen.push([ctx.caseId, ctx.attempt, ctx.signal.aborted]);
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
   * and `state.most` the most that waited together. The first calls start before `calibrate`
   * returns its promise, so a test can count them without any timer.
   */
  function gatedJudge() {
    const gate = Promise.withResolvers<void>();
    const state = { running: 0, most: 0 };
    const judge: Scorer<string, string, string> = {
      name: 'gated',
      version: '1',
      async score() {
        state.running += 1;
        state.most = Math.max(state.most, state.running);
        await gate.promise;
        state.running -= 1;
        return { value: 0, pass: false };
      },
    };
    return { judge, state, open: () => gate.resolve() };
  }
  const humans = (count: number) => fromTable([[true, true, count]]).labeled;

  it('runs 4 calls at a time by default', async () => {
    const { judge, state, open } = gatedJudge();
    const run = calibrate(judge, humans(10));
    expect(state.running).toBe(4);
    open();
    const report = await run;
    expect(report.n).toBe(10);
    expect(state.most).toBe(4);
  });

  it.each([1, 2, 3, Number.POSITIVE_INFINITY])(
    'runs %s calls at a time when asked, with 6 cases',
    async (concurrency) => {
      const { judge, state, open } = gatedJudge();
      const run = calibrate(judge, humans(6), { concurrency });
      expect(state.running).toBe(Math.min(concurrency, 6));
      open();
      const report = await run;
      expect(report.n).toBe(6);
      expect(state.most).toBe(Math.min(concurrency, 6));
    },
  );

  it('keeps the order of the cases, whatever call ends first', async () => {
    const gates = new Map(['c1', 'c2', 'c3'].map((id) => [id, Promise.withResolvers<void>()]));
    const judge: Scorer<string, string, string> = {
      name: 'ordered',
      version: '1',
      async score({ evalCase }) {
        await gates.get(evalCase.id)?.promise;
        return { value: 0, pass: false };
      },
    };
    const run = calibrate(judge, humans(3), { concurrency: 3 });
    // The calls end in the reverse order of the cases.
    for (const id of ['c3', 'c2', 'c1']) gates.get(id)?.resolve();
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

describe('calibrate: real judges', () => {
  const ids = ['a', 'b', 'c', 'd'];
  const cases = (expected: (id: string) => Human): Labeled[] =>
    ids.map((id) => ({
      evalCase: aCase<string, string>(id, `input ${id}`),
      output: `output ${id}`,
      expected: expected(id),
    }));

  it('compares the pass flag of a rubric judge with a human pass or fail', async () => {
    const decisions: Record<string, boolean> = { a: true, b: true, c: false, d: true };
    const model = fakeModel((request) => ({
      text: verdictText(decisions[caseIn(request, ids)] ?? false, 'because'),
      usage: { inputTokens: 200, outputTokens: 20 },
    }));
    const judge = rubricJudge<string, string, string>({ model, rubric: 'Names the limit.' });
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
    expect(report.disagreements).toEqual([
      { caseId: 'b', human: false, judge: true, reason: 'because' },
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
    const judge = classifierJudge<string, string, string>({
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
    expect(report.disagreements).toEqual([
      { caseId: 'c', human: 'rude', judge: 'polite', reason: 'reason c' },
    ]);
  });

  it('compares the pass flag of a classifier with a human pass or fail', async () => {
    const polite = ['a', 'd'];
    const model = fakeModel((request) =>
      choiceText(polite.includes(caseIn(request, ids)) ? 'polite' : 'rude'),
    );
    const judge = classifierJudge<string, string, string>({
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
