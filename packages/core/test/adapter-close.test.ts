import { describe, expect, it } from 'vitest';
import { createSuite } from '../src/adapter.js';
import { defineEval, isInfrastructureError, type Reporter, rate } from '../src/index.js';
import { execute, executeAll, outcomes, partialLine, passing, right } from './adapter-support.js';

describe('createSuite: a run that stopped early', () => {
  /** Each trial uses 10 tokens. */
  const spending = defineEval({
    name: 'spending',
    dataset: {
      id: 'spending',
      cases: [
        { id: 'first', input: 'right' },
        { id: 'second', input: 'right' },
      ],
    },
    task: async (input, ctx) => {
      ctx.addUsage({ inputTokens: 10 });
      return input;
    },
    scorers: [right],
  });

  it('fails close() when the token budget kept a case from starting, and names the cause', async () => {
    const suite = createSuite(spending, { tokenBudget: 10 });
    expect((await execute(suite, 'first')).report).toEqual({ status: 'pass' });
    // The skipped test does not fail: the suite fails in close().
    expect((await execute(suite, 'second')).report).toEqual({
      status: 'skip',
      message: 'token budget of 10 reached',
    });
    await expect(suite.close()).rejects.toThrow(
      'run stopped early by tokenBudget: not every case ran to a verdict',
    );
  });

  it('does not fail close() when the last trial used the budget up and every case has its verdict', async () => {
    const suite = createSuite(spending, { tokenBudget: 20 });
    await executeAll(suite);
    await expect(suite.close()).resolves.toBeUndefined();
  });

  it('lists the reporter errors and the early stop together', async () => {
    const failing: Reporter = {
      onEvent: ({ type }) => {
        if (type === 'RunStarted') throw new Error('disk full');
      },
    };
    const suite = createSuite(spending, { tokenBudget: 10, reporters: [failing] });
    await executeAll(suite);
    await expect(suite.close()).rejects.toThrow(
      'reporter error: Error: disk full\nrun stopped early by tokenBudget',
    );
  });

  it('fails the test of a case whose filter threw, and close() names the error as the cause', async () => {
    const filter = ({ id }: { id: string }) => {
      if (id === 'second') throw new Error('bad filter');
      return true;
    };
    const suite = createSuite(spending, { filter });
    expect((await execute(suite, 'first')).report).toEqual({ status: 'pass' });
    expect((await execute(suite, 'second')).error).toMatchObject({ message: 'bad filter' });
    await expect(suite.close()).rejects.toThrow(
      'run stopped early by error: not every case ran to a verdict',
    );
  });
});

describe('createSuite: a run in which no case ran to a verdict', () => {
  // A skipped test does not fail, so a suite in which every case skipped passes unless `close()`
  // says that nothing ran. The cases skip themselves, as a task does without an account.
  const skipping = defineEval({
    name: 'skipping',
    dataset: {
      id: 'skipping',
      cases: [
        { id: 'first', input: 'x' },
        { id: 'second', input: 'y' },
      ],
    },
    task: async (_input, ctx): Promise<string> => ctx.skip('no account'),
    scorers: [right],
    checks: [rate({ name: 'all pass' }).atLeast(1)],
  });
  const failure = 'no case ran to a verdict';

  it('fails close() when every case skipped, and no test failed', async () => {
    const suite = createSuite(skipping);
    const last = await executeAll(suite);
    for (const name of ['first', 'second']) {
      expect((await execute(suite, name)).report).toEqual({
        status: 'skip',
        message: 'no account',
      });
    }
    expect(last.error).toBeUndefined();
    await expect(suite.close()).rejects.toMatchObject({
      message: `${failure}\n${partialLine('2 of 2', '"first" (no account), "second" (no account)')}`,
    });
  });

  it('fails close() when a filter dropped every case', async () => {
    const suite = createSuite(passing, { filter: () => false });
    await executeAll(suite);
    await expect(suite.close()).rejects.toMatchObject({
      message: `${failure}\n${partialLine('2 of 2', '"first" (filtered out), "second" (filtered out)')}`,
    });
  });

  it('does not fail close() when a name filter ran the set checks only: no case ran', async () => {
    // The test of the set checks skips, and the person who chose it knows that no case ran.
    const suite = createSuite(passing);
    expect((await execute(suite, 'set checks')).report).toMatchObject({ status: 'skip' });
    await expect(suite.close()).resolves.toBeUndefined();
  });

  it('fails close() when only cases that the dataset skips ran', async () => {
    const suite = createSuite(outcomes);
    await execute(suite, 'not-ready');
    await expect(suite.close()).rejects.toMatchObject({ message: failure });
  });

  it.each([
    ['a case that passed', 'passes'],
    ['a case that failed', 'fails'],
    ['a case that is known to fail (xfail)', 'known-bug'],
    ['a case that is known to fail and passed (xpass)', 'fixed-bug'],
  ])('does not fail close() when %s ran', async (_, caseId) => {
    // The failed case fails its own test: close() has nothing to add.
    const suite = createSuite(outcomes);
    await execute(suite, caseId);
    await expect(suite.close()).resolves.toBeUndefined();
  });

  it('does not add the line when the only case ended in error: its test failed', async () => {
    const suite = createSuite(outcomes);
    expect(isInfrastructureError((await execute(suite, 'errors')).error)).toBe(true);
    await expect(suite.close()).resolves.toBeUndefined();
  });

  it('names the reporter errors first, then the missing verdict', async () => {
    const failing: Reporter = {
      onEvent: ({ type }) => {
        if (type === 'RunStarted') throw new Error('disk full');
      },
    };
    const suite = createSuite(skipping, { reporters: [failing] });
    await executeAll(suite);
    await expect(suite.close()).rejects.toMatchObject({
      message: `reporter error: Error: disk full\n${failure}\n${partialLine('2 of 2', '"first" (no account), "second" (no account)')}`,
    });
  });

  it('fails close() when the runner aborted every case', async () => {
    const suite = createSuite(passing);
    await execute(suite, 'first', AbortSignal.abort());
    await execute(suite, 'second', AbortSignal.abort());
    await expect(suite.close()).rejects.toMatchObject({
      message: `${failure}\n${partialLine('2 of 2', '"first" (case aborted), "second" (case aborted)')}`,
    });
  });

  it('names the early stop and the partial checks, not the missing verdict, when the run stopped early', async () => {
    // The run is not `ok`, and the line about the early stop says that cases did not run.
    const spendingSkip = defineEval({
      ...skipping,
      task: async (_input, ctx): Promise<string> => {
        ctx.addUsage({ inputTokens: 10 });
        return ctx.skip('no account');
      },
    });
    const suite = createSuite(spendingSkip, { tokenBudget: 10 });
    await executeAll(suite);
    await expect(suite.close()).rejects.toMatchObject({
      message: `run stopped early by tokenBudget: not every case ran to a verdict\n${partialLine('2 of 2', '"first" (no account), "second" (token budget of 10 reached)')}`,
    });
  });
});

describe('createSuite: a token budget that counted nothing', () => {
  it('fails close() when the trials reported no token: the budget could stop nothing', async () => {
    const suite = createSuite(passing, { tokenBudget: 1000 });
    expect((await executeAll(suite)).error).toBeUndefined();
    await expect(suite.close()).rejects.toMatchObject({
      message: 'tokenBudget set but the task reported no usage: call ctx.addUsage',
    });
  });

  it('does not fail close() when the trials reported tokens', async () => {
    const counting = defineEval({
      ...passing,
      task: async (input: string, ctx) => {
        ctx.addUsage({ inputTokens: 1 });
        return input;
      },
    });
    const suite = createSuite(counting, { tokenBudget: 1000 });
    await executeAll(suite);
    await expect(suite.close()).resolves.toBeUndefined();
  });
});
