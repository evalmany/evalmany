// Rules that read a case of `context-relevance` without reading its meaning: how many sources it
// has, how long they are, how many words of the question they share, and whether a title is in the
// question. `shortcutScores` gives the balanced accuracy of the best threshold of each rule, fitted
// on the cases themselves, so it is an upper bound of what a rule can do. The Python test
// (`test_shortcuts.py`) holds the same rules and the same words (`real/shared/content-words.json`).
import { contentWords, sharedCount } from '../../real/shared/words.ts';

export interface SourcedCase {
  readonly question: string;
  readonly sources: readonly string[];
  readonly pass: boolean;
}

/** The characters of a text as Unicode code points, as Python counts them. */
const lengthOf = (text: string) => [...text].length;
const sum = (numbers: readonly number[]) => numbers.reduce((total, number) => total + number, 0);

/** The title of a source: the text before the first `: `. */
const titleOf = (source: string) => source.slice(0, Math.max(0, source.indexOf(': ')));

/** The value of each rule for one case. */
function rulesOf({ question, sources }: SourcedCase): Record<string, number> {
  const words = contentWords(question);
  const lengths = sources.map(lengthOf);
  const shared = sources.map((source) => sharedCount(words, contentWords(source)));
  const share = shared.map((count) => (words.size === 0 ? 0 : count / words.size));
  const titles = sources.map(titleOf);
  const titleShared = titles.map((title) => sharedCount(words, contentWords(title)));
  const named = titles.map((title) => {
    const bare = title.replace(/\s*\([^)]*\)\s*$/, '').toLowerCase();
    return bare !== '' && question.toLowerCase().includes(bare) ? 1 : 0;
  });
  return {
    sourceCount: sources.length,
    totalLength: sum(lengths),
    minLength: Math.min(...lengths),
    maxLength: Math.max(...lengths),
    sharedWordsMin: Math.min(...shared),
    sharedWordsMax: Math.max(...shared),
    sharedWordsSum: sum(shared),
    sharedShareMin: Math.min(...share),
    sharedShareMax: Math.max(...share),
    sharedShareSum: sum(share),
    titleWordsMax: Math.max(...titleShared),
    titleWordsSum: sum(titleShared),
    titleInQuestion: sum(named),
  };
}

/** The balanced accuracy of the best "pass when above the threshold, or when below it" rule. */
export function bestBalancedAccuracy(
  values: readonly number[],
  passes: readonly boolean[],
): number {
  const total = passes.filter(Boolean).length;
  const others = passes.length - total;
  const sorted = values.map((value, at) => ({ value, pass: passes[at] === true }));
  sorted.sort((a, b) => a.value - b.value);
  let best = 0.5;
  let passesBelow = 0;
  let failsBelow = 0;
  for (const [at, { value, pass }] of sorted.entries()) {
    if (pass) passesBelow += 1;
    else failsBelow += 1;
    if (sorted[at + 1]?.value === value) continue;
    // Rule "pass when above the threshold": the passes above it and the fails at or below it.
    const accuracy = ((total - passesBelow) / total + failsBelow / others) / 2;
    best = Math.max(best, accuracy, 1 - accuracy);
  }
  return best;
}

/** The best balanced accuracy of each rule on `cases`, by the name of the rule. */
export function shortcutScores(cases: readonly SourcedCase[]): Record<string, number> {
  const rows = cases.map(rulesOf);
  const passes = cases.map(({ pass }) => pass);
  return Object.fromEntries(
    Object.keys(rows[0] ?? {}).map((name) => [
      name,
      bestBalancedAccuracy(
        rows.map((row) => row[name] ?? 0),
        passes,
      ),
    ]),
  );
}
