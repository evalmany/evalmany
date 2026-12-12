// The content words of a text, as `content-words.json` defines them. A converter and the shortcut
// tests of both languages count the words that a question and a source share, so one file holds the
// pattern, the shortest word and the stop words.
import { readFileSync } from 'node:fs';

interface WordRules {
  readonly pattern: string;
  readonly minLength: number;
  readonly stopWords: readonly string[];
}

const rules: WordRules = JSON.parse(
  readFileSync(new URL('./content-words.json', import.meta.url), 'utf8'),
);
const stopWords = new Set(rules.stopWords);

/** The distinct lowercase content words of `text`. */
export function contentWords(text: string): Set<string> {
  const found = text.toLowerCase().match(new RegExp(rules.pattern, 'g')) ?? [];
  return new Set(found.filter((word) => word.length >= rules.minLength && !stopWords.has(word)));
}

/** How many words of `a` are in `b`. */
export function sharedCount(a: ReadonlySet<string>, b: ReadonlySet<string>): number {
  let count = 0;
  for (const word of a) if (b.has(word)) count += 1;
  return count;
}

/** True when the words of `phrase`, as the pattern finds them, follow each other in `text`. */
export function containsPhrase(text: string, phrase: string): boolean {
  const find = (value: string) => value.toLowerCase().match(new RegExp(rules.pattern, 'g')) ?? [];
  const words = find(phrase);
  const found = find(text);
  if (words.length === 0) return false;
  return found.some((_, start) => words.every((word, at) => found[start + at] === word));
}
