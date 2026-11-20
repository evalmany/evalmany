import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  type Instruction,
  looseResults,
  SUPPORTED_INSTRUCTIONS,
  strictResults,
  verifiable,
} from '../../real/ifeval-verifiers.ts';

interface Row {
  id: string;
  origin?: string;
  kwargs: Record<string, unknown>;
  response: string;
  strict: boolean;
  loose: boolean;
}

const { rows } = JSON.parse(
  readFileSync(new URL('./fixtures/ifeval-verdicts.json', import.meta.url), 'utf8'),
) as { rows: Row[] };

describe('the port of the IFEval verifiers', () => {
  it('gives the verdicts of the official code on each row of the fixture', () => {
    const wrong = rows.filter(({ id, kwargs, response, strict, loose }) => {
      const instruction: Instruction = { id, kwargs };
      return (
        strictResults([instruction], response)[0] !== strict ||
        looseResults([instruction], response)[0] !== loose
      );
    });
    expect(
      wrong.map(({ id, response }) => `${id}: ${JSON.stringify(response).slice(0, 60)}`),
    ).toEqual([]);
  });

  it('has rows for each instruction that it covers, with passes and failures', () => {
    for (const id of SUPPORTED_INSTRUCTIONS) {
      const own = rows.filter((row) => row.id === id);
      expect(
        own.some((row) => row.strict),
        `${id} has a pass`,
      ).toBe(true);
      expect(
        own.some((row) => !row.strict),
        `${id} has a failure`,
      ).toBe(true);
    }
    expect(SUPPORTED_INSTRUCTIONS).toHaveLength(20);
    expect(rows.some((row) => !row.strict && row.loose)).toBe(true);
  });

  it('treats a blank response as a failure whatever the instruction', () => {
    const instruction: Instruction = { id: 'punctuation:no_comma', kwargs: {} };
    expect(strictResults([instruction], ' \n\u00a0')).toEqual([false]);
    expect(looseResults([instruction], '')).toEqual([false]);
  });

  it('accepts in the loose test what the strict test refuses at the ends of a response', () => {
    const instruction: Instruction = { id: 'punctuation:no_comma', kwargs: {} };
    const response = 'Sure, here it is:\nNo commas follow.';
    expect(strictResults([instruction], response)).toEqual([false]);
    expect(looseResults([instruction], response)).toEqual([true]);
  });

  it('is not verifiable for a type that needs a language or sentence model', () => {
    for (const id of [
      'language:response_language',
      'length_constraints:number_sentences',
      'change_case:capital_word_frequency',
      'change_case:english_capital',
      'change_case:english_lowercase',
    ]) {
      expect(verifiable([{ id, kwargs: {} }]), id).toBe(false);
    }
  });

  it('is not verifiable for a letter that the official code replaces with a random one', () => {
    const letter = (value: string): Instruction => ({
      id: 'keywords:letter_frequency',
      kwargs: { letter: value, let_frequency: 4, let_relation: 'at least' },
    });
    expect(verifiable([letter('e')])).toBe(true);
    expect(verifiable([letter('#')])).toBe(false);
    expect(verifiable([letter('!')])).toBe(false);
  });

  it('names the argument and its value when one is wrong', () => {
    const bad: Instruction = {
      id: 'length_constraints:number_words',
      kwargs: { num_words: 5, relation: 'around' },
    };
    expect(() => strictResults([bad], 'one two')).toThrow(
      'length_constraints:number_words: relation must be "less than" or "at least", got "around"',
    );
  });

  it('counts words as Python does: letters and numbers, not combining marks', () => {
    const instruction: Instruction = {
      id: 'length_constraints:number_words',
      kwargs: { num_words: 5, relation: 'at least' },
    };
    expect(strictResults([instruction], 'a\u0301 b\u0301 c d e')).toEqual([true]);
    expect(strictResults([instruction], 'a b c d')).toEqual([false]);
  });
});
