import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { splitSentences } from '../src/sentences.js';

const { cases } = JSON.parse(
  readFileSync(new URL('../../../spec/fixtures/decisions/sentences.json', import.meta.url), 'utf8'),
) as { cases: { name: string; text: string; sentences: string[] }[] };

it.each(cases)('splits $name', ({ text, sentences }) => {
  expect(splitSentences(text)).toEqual(sentences);
});
