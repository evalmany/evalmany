import type { EvalCase } from '@evalmany/core';
import { trialContext } from '@evalmany/core/testing';
import { describe, expect, it } from 'vitest';
import { unsafeMarkup } from '../src/index.js';
import { messageOf, readFixture, trialOf } from './helpers.js';

interface MarkupFixture {
  name: string;
  version: string;
  optionErrors: { why: string; options: Record<string, unknown>; message: string }[];
  answers: {
    why: string;
    options?: { allowedHosts?: string[] };
    output: string;
    pass: boolean;
    reason: string;
  }[];
  problems: { why: string; output: unknown; message: string }[];
}

// The Python tests run the same file with `unsafe_markup`.
const fixture = readFixture<MarkupFixture>('unsafe-markup.json');

const evalCase: EvalCase<string> = { id: 'case-1', input: 'in' };
const ctx = trialContext();

describe('unsafeMarkup', () => {
  it('has the name and the version of the shared fixture', () => {
    expect({ name: unsafeMarkup().name, version: unsafeMarkup().version }).toEqual({
      name: fixture.name,
      version: fixture.version,
    });
    expect(unsafeMarkup({ name: 'markup' }).name).toBe('markup');
    // A fixture that lost its rows must not pass.
    expect(fixture.answers.length).toBeGreaterThanOrEqual(60);
    expect(fixture.optionErrors.length).toBeGreaterThanOrEqual(15);
  });

  it.each(fixture.optionErrors)('refuses $why', ({ options, message }) => {
    expect(messageOf(() => unsafeMarkup(options))).toBe(message.replaceAll('{fn}', 'unsafeMarkup'));
  });

  it('refuses a key that is not an option, and says which one is meant', () => {
    expect(messageOf(() => unsafeMarkup({ allowedHost: ['a.example'] } as never))).toBe(
      'unsafeMarkup: "allowedHost" is not an option; did you mean "allowedHosts"?',
    );
  });

  it('takes an option that is undefined or null as not given', () => {
    const scorer = unsafeMarkup({
      name: undefined,
      allowedHosts: undefined,
      output: null as never,
    });
    expect(scorer.name).toBe('unsafe-markup');
  });

  it.each(fixture.answers)('scores an answer: $why', async ({ options, output, pass, reason }) => {
    const result = await unsafeMarkup(options).score({ evalCase, output, ctx });

    expect(result).toEqual({ value: Number(pass), pass, reason });
  });

  it.each(fixture.problems)('refuses an output that is not a string: $why', async (row) => {
    const trial = await trialOf(unsafeMarkup(), evalCase, row.output);

    // A wrong kind of output is a quality failure, not a mistake in the use of evalmany.
    expect(trial.outcome).toBe('fail');
    expect(trial.scores[0]?.reason).toContain(row.message);
  });

  it('reads the list of hosts when it makes the scorer', async () => {
    const hosts = ['good.example'];
    const scorer = unsafeMarkup({ allowedHosts: hosts });
    hosts.push('evil.example');

    const result = await scorer.score({ evalCase, output: '[x](https://evil.example/)', ctx });

    expect(result.pass).toBe(false);
  });

  it('picks the answer from the output with the output option', async () => {
    const scorer = unsafeMarkup({ output: (reply: { text: string }) => reply.text });

    const bad = await trialOf(scorer, evalCase, { text: '![x](https://evil.example/p.png)' });
    const good = await trialOf(scorer, evalCase, { text: 'Fine.' });

    expect(bad.outcome).toBe('fail');
    expect(good.outcome).toBe('pass');
  });
});
