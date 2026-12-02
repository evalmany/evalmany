import { defineEval, runEval } from '@trialkit/core';
import { describe, expect, it } from 'vitest';
import { exact, regex, type StandardSchemaV1, schema } from '../src/index.js';
import { scoreOf } from './helpers.js';

// Each test runs a snippet of the "Whole-string and JSON checks" section of the package README.
// Change a snippet there and here together.
describe('README recipes', () => {
  it('exact({ trim: true }) ignores whitespace around a string and nothing else', async () => {
    const scorer = exact({ trim: true });
    expect((await scoreOf(scorer, '  billing\n', 'billing')).pass).toBe(true);
    expect((await scoreOf(scorer, 'billing', ' billing ')).pass).toBe(true);
    expect((await scoreOf(scorer, 'Billing', 'billing')).pass).toBe(false);
    expect((await scoreOf(scorer, 'bill ing', 'billing')).pass).toBe(false);
    expect((await scoreOf(scorer, 'billing now', 'billing')).pass).toBe(false);
  });

  describe('whole-string pattern', () => {
    const whole = regex({ pattern: /^(?:[A-Z]{3}-\d{4})$/ });

    it('accepts the whole string and rejects text around it', async () => {
      expect((await scoreOf(whole, 'ABC-1234')).pass).toBe(true);
      expect((await scoreOf(whole, 'ref ABC-1234')).pass).toBe(false);
      expect((await scoreOf(whole, 'ABC-1234 done')).pass).toBe(false);
      expect((await scoreOf(whole, 'ABC-12345')).pass).toBe(false);
    });

    // `\d` matches 0-9 only in JavaScript. The Python recipe writes `[0-9]` for the same check.
    it('rejects digits that are not ASCII', async () => {
      expect((await scoreOf(whole, 'ABC-\u0661\u0662\u0663\u0664')).pass).toBe(false);
    });

    it('rejects a match on one line of several, because the pattern has no m flag', async () => {
      const text = 'first line\nABC-1234\nlast line';
      expect((await scoreOf(whole, text)).pass).toBe(false);
      // With the m flag, ^ and $ match at each line, and the same text passes.
      const perLine = regex({ pattern: /^(?:[A-Z]{3}-\d{4})$/m });
      expect((await scoreOf(perLine, text)).pass).toBe(true);
    });

    it('rejects a final newline; the output picker trims the text first', async () => {
      expect((await scoreOf(whole, 'ABC-1234\n')).pass).toBe(false);
      const trimmed = regex({
        pattern: /^(?:[A-Z]{3}-\d{4})$/,
        output: (text: string) => text.trim(),
      });
      expect((await scoreOf(trimmed, ' ABC-1234\n')).pass).toBe(true);
      expect((await scoreOf(trimmed, ' ABC-1234 x\n')).pass).toBe(false);
    });

    it('wraps an alternation, so the anchors cover every branch', async () => {
      const either = regex({ pattern: /^(?:yes|no)$/ });
      expect((await scoreOf(either, 'yes')).pass).toBe(true);
      expect((await scoreOf(either, 'no')).pass).toBe(true);
      expect((await scoreOf(either, 'yes please')).pass).toBe(false);
      expect((await scoreOf(either, 'say no')).pass).toBe(false);
      // Without the group, ^yes|no$ matches "yes please" and "say no".
      const bare = regex({ pattern: /^yes|no$/ });
      expect((await scoreOf(bare, 'yes please')).pass).toBe(true);
    });
  });

  describe('JSON correctness', () => {
    // Any Standard Schema v1 validator works; this one needs an object with a string `name`.
    const person: StandardSchemaV1 = {
      '~standard': {
        validate: (value) =>
          typeof value === 'object' &&
          value !== null &&
          'name' in value &&
          typeof value.name === 'string'
            ? { value }
            : { issues: [{ message: 'expected an object with a string name' }] },
      },
    };
    const jsonPerson = schema({ schema: person, output: (text: string) => JSON.parse(text) });

    const run = () =>
      runEval(
        defineEval({
          name: 'json-recipe',
          dataset: {
            cases: [
              { id: 'valid', input: '{"name":"Ada"}' },
              { id: 'wrong-shape', input: '{"name":7}' },
              { id: 'invalid-json', input: '{"name":' },
              { id: 'not-json', input: 'Sure! {"name":"Ada"}' },
            ],
          },
          task: (text) => text,
          scorers: [jsonPerson],
        }),
      );

    it('passes valid JSON of the right shape and fails the rest', async () => {
      const result = await run();
      expect(result.cases.map((c) => [c.caseId, c.outcome])).toEqual([
        ['valid', 'pass'],
        ['wrong-shape', 'fail'],
        ['invalid-json', 'fail'],
        ['not-json', 'fail'],
      ]);
    });

    it('scores a parse error as a fail with the parse message, not as an error', async () => {
      const result = await run();
      const invalid = result.cases.find((c) => c.caseId === 'invalid-json');
      expect(invalid).toMatchObject({ outcome: 'fail', failures: 1, errors: 0 });
      let parseMessage = '';
      try {
        JSON.parse('{"name":');
      } catch (error) {
        parseMessage = error instanceof Error ? error.message : '';
      }
      expect(parseMessage).not.toBe('');
      expect(invalid?.trials[0]?.scores).toEqual([
        { name: 'schema', version: '3', value: 0, pass: false, reason: parseMessage },
      ]);
    });

    it('reports a shape problem with the validator issue', async () => {
      const result = await run();
      const wrong = result.cases.find((c) => c.caseId === 'wrong-shape');
      expect(wrong?.trials[0]?.scores[0]?.reason).toContain(
        'expected an object with a string name',
      );
    });
  });
});
