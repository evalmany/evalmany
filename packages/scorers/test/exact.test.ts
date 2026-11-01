import { describe, expect, it } from 'vitest';
import { exact } from '../src/index.js';
import { scoreOf } from './helpers.js';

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
    const scorer = exact({
      output: (output: { answer: { text: string } }) => output.answer.text,
      expected: (expected: { text: string }) => expected.text,
    });
    const result = await scoreOf(scorer, { answer: { text: 'yes' } }, { text: 'yes' });
    expect(result).toMatchObject({ value: 1, pass: true });
  });

  it('takes the expected value as a literal, and then needs none in the case', async () => {
    const scorer = exact({ expected: 'OK', ignoreCase: true });
    expect(await scoreOf(scorer, 'ok')).toMatchObject({ value: 1, pass: true });
    expect(await scoreOf(scorer, 'no', 'ok')).toMatchObject({ value: 0, pass: false });
    expect((await scoreOf(exact({ expected: null }), null)).pass).toBe(true);
  });

  it('fails when the output picker gives nothing, because the output has no such field', async () => {
    const scorer = exact({ output: (output: { name?: string }) => output.name });
    expect(await scoreOf(scorer, {}, 'Ada')).toMatchObject({
      pass: false,
      reason: 'expected "Ada", got undefined',
    });
  });

  it('throws when the case has no expected value', async () => {
    await expect(scoreOf(exact({ name: 'mine' }), 'x')).rejects.toThrow(
      'mine: case case-1 has no expected value',
    );
  });

  it('does not call the expected function for a case without expected, and throws', async () => {
    let calls = 0;
    const scorer = exact({
      name: 'mine',
      expected: (expected: { text: string }) => {
        calls += 1;
        return expected.text;
      },
    });
    await expect(scoreOf(scorer, 'x')).rejects.toThrow('mine: case case-1 has no expected value');
    expect(calls).toBe(0);
  });

  it('throws when the expected function returns nothing', async () => {
    const scorer = exact({ expected: (expected: { text?: string }) => expected.text });
    await expect(scoreOf(scorer, 'x', {})).rejects.toThrow('case case-1 has no expected value');
  });

  it('throws for objects that are not plain JSON', async () => {
    await expect(scoreOf(exact(), new Date(0), new Date(0))).rejects.toThrow(TypeError);
  });

  it('describes a value that JSON cannot write, instead of throwing while it describes it', async () => {
    const result = await scoreOf(exact(), { n: 2n }, { n: 3n });
    expect(result).toMatchObject({ pass: false });
    expect(result.reason).toContain('3n');
    expect(result.reason).toContain('2n');
  });

  it('has the name and version', () => {
    expect(exact()).toMatchObject({ name: 'exact', version: '1' });
  });
});
