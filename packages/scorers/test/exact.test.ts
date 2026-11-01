import { describe, expect, it } from 'vitest';
import { exact } from '../src/index.js';
import { caseOf, scoreCase, scoreOf } from './helpers.js';

describe('exact', () => {
  it('passes equal JSON values and fails different ones', async () => {
    const scorer = exact();
    expect(await scoreOf(scorer, { a: [1, 'x', null] }, { a: [1, 'x', null] })).toMatchObject({
      value: 1,
      pass: true,
    });
    expect(await scoreOf(scorer, [1, 2], [2, 1])).toMatchObject({ value: 0, pass: false });
    expect(await scoreOf(scorer, true, false)).toMatchObject({ value: 0, pass: false });
    expect(await scoreOf(scorer, { a: 1 }, { a: 1, b: 2 })).toMatchObject({ pass: false });
  });

  it('compares strings exactly by default and folds case and trim when asked', async () => {
    expect((await scoreOf(exact(), 'Hi ', 'hi')).pass).toBe(false);
    expect((await scoreOf(exact({ ignoreCase: true }), 'HI', 'hi')).pass).toBe(true);
    expect((await scoreOf(exact({ trim: true }), '  hi\n', 'hi')).pass).toBe(true);
    expect((await scoreOf(exact({ trim: true, ignoreCase: true }), ' HI ', 'hi')).pass).toBe(true);
  });

  it('applies string folding inside nested values', async () => {
    const scorer = exact({ ignoreCase: true, trim: true });
    expect((await scoreOf(scorer, { name: [' Ada '] }, { name: ['ada'] })).pass).toBe(true);
  });

  it('reads the field to score and the expected value from picker functions', async () => {
    type Out = { answer: { text: string } };
    const scorer = exact<unknown, Out, { text: string }, string, string | undefined>({
      output: (o) => o.answer.text,
      expected: (c) => c.expected?.text,
    });
    const result = await scoreCase(
      scorer,
      { answer: { text: 'yes' } },
      caseOf<unknown, { text: string }>({ text: 'yes' }),
    );
    expect(result).toMatchObject({ value: 1, pass: true });
  });

  it('throws when the case has no expected value', async () => {
    await expect(scoreOf(exact({ name: 'mine' }), 'x')).rejects.toThrow(
      'mine: case case-1 has no expected value',
    );
  });

  it('throws for objects that are not plain JSON', async () => {
    await expect(scoreOf(exact(), new Date(0), new Date(0))).rejects.toThrow(TypeError);
  });

  it('has the name and version', () => {
    expect(exact()).toMatchObject({ name: 'exact', version: '1' });
  });
});
