import type { Scorer } from '@trialkit/core';
import { optionNames, rejectUnknownKeys } from '@trialkit/core/internal';
import { describeValue } from '@trialkit/core/util';
import { assertUnit, expectedFrom, pickOutput, requireString } from './common.js';

/** Limits bound tokenization, reference work and the quadratic ROUGE-L path. */
const MAX_TOKENS = 1_000;

function checkText(text: string): void {
  let length = 0;
  for (const _character of text) {
    if (++length > 10_000) throw new RangeError('lexical: text exceeds 10000 code points');
  }
}

function checkCount(length: number): void {
  if (length > MAX_TOKENS) throw new RangeError(`lexical: text exceeds ${MAX_TOKENS} tokens`);
}

function validateOptions(name: string, output: unknown): void {
  if (typeof name !== 'string' || name.trim().length === 0) {
    throw new TypeError(`lexical: name must be a non-empty string, got ${describeValue(name)}`);
  }
  if (output !== undefined && typeof output !== 'function') {
    throw new TypeError(`${name}: output must be a function, got ${describeValue(output)}`);
  }
}

const VOWELS = new Set(['a', 'e', 'i', 'o', 'u']);

/** Irregular forms of NLTK 3.9.1 `PorterStemmer` in its default mode. */
const IRREGULAR: Readonly<Record<string, string>> = {
  sky: 'sky',
  skies: 'sky',
  dying: 'die',
  lying: 'lie',
  tying: 'tie',
  news: 'news',
  innings: 'inning',
  inning: 'inning',
  outings: 'outing',
  outing: 'outing',
  cannings: 'canning',
  canning: 'canning',
  howe: 'howe',
  proceed: 'proceed',
  exceed: 'exceed',
  succeed: 'succeed',
};

const ECMA_WHITESPACE = new Set(
  '\t\n\v\f\r \u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff',
);

const ASCII_PUNCTUATION = new Set('!"#$%&\'()*+,-./:;<=>?@[\\]^_`{|}~');

function isConsonant(word: string, index: number): boolean {
  let position = index;
  while (position > 0 && word[position] === 'y') position--;
  const character = word[position];
  const base = character !== undefined && !VOWELS.has(character);
  return (index - position) % 2 === 0 ? base : !base;
}

function measure(stem: string): number {
  let count = 0;
  let vowel = false;
  let consonant = false;
  for (let index = 0; index < stem.length; index++) {
    const character = stem[index];
    consonant = character === 'y' ? index === 0 || !consonant : !VOWELS.has(character ?? '');
    const next = !consonant;
    if (vowel && !next) count += 1;
    vowel = next;
  }
  return count;
}

function containsVowel(stem: string): boolean {
  for (let index = 0; index < stem.length; index++) {
    if (VOWELS.has(stem[index] ?? '') || (index > 0 && stem[index] === 'y')) return true;
  }
  return false;
}

function endsDoubleConsonant(word: string): boolean {
  return (
    word.length >= 2 &&
    word[word.length - 1] === word[word.length - 2] &&
    isConsonant(word, word.length - 1)
  );
}

/** Porter's *o, plus the NLTK extension for a two-letter stem. */
function endsCvc(word: string): boolean {
  const last = word.length - 1;
  if (
    word.length >= 3 &&
    isConsonant(word, last - 2) &&
    !isConsonant(word, last - 1) &&
    isConsonant(word, last) &&
    word[last] !== 'w' &&
    word[last] !== 'x' &&
    word[last] !== 'y'
  ) {
    return true;
  }
  return word.length === 2 && !isConsonant(word, 0) && isConsonant(word, 1);
}

interface StemRule {
  suffix: string;
  replacement: string;
  condition: ((stem: string) => boolean) | null;
}

function applyRules(word: string, rules: readonly StemRule[]): string {
  for (const rule of rules) {
    if (rule.suffix === '*d' && endsDoubleConsonant(word)) {
      const stem = word.slice(0, -2);
      return rule.condition === null || rule.condition(stem) ? stem + rule.replacement : word;
    }
    if (word.endsWith(rule.suffix)) {
      const stem = word.slice(0, word.length - rule.suffix.length);
      return rule.condition === null || rule.condition(stem) ? stem + rule.replacement : word;
    }
  }
  return word;
}

function step1a(word: string): string {
  if (word.endsWith('ies') && word.length === 4) return `${word.slice(0, -3)}ie`;
  return applyRules(word, [
    { suffix: 'sses', replacement: 'ss', condition: null },
    { suffix: 'ies', replacement: 'i', condition: null },
    { suffix: 'ss', replacement: 'ss', condition: null },
    { suffix: 's', replacement: '', condition: null },
  ]);
}

function step1b(word: string): string {
  if (word.endsWith('ied'))
    return word.length === 4 ? `${word.slice(0, -3)}ie` : `${word.slice(0, -3)}i`;
  if (word.endsWith('eed')) {
    const stem = word.slice(0, -3);
    return measure(stem) > 0 ? `${stem}ee` : word;
  }
  let intermediate = '';
  let stripped = false;
  for (const suffix of ['ed', 'ing']) {
    if (!word.endsWith(suffix)) continue;
    intermediate = word.slice(0, -suffix.length);
    if (containsVowel(intermediate)) {
      stripped = true;
      break;
    }
  }
  if (!stripped) return word;
  const last = intermediate[intermediate.length - 1] ?? '';
  return applyRules(intermediate, [
    { suffix: 'at', replacement: 'ate', condition: null },
    { suffix: 'bl', replacement: 'ble', condition: null },
    { suffix: 'iz', replacement: 'ize', condition: null },
    {
      suffix: '*d',
      replacement: last,
      condition: () => last !== 'l' && last !== 's' && last !== 'z',
    },
    { suffix: '', replacement: 'e', condition: (stem) => measure(stem) === 1 && endsCvc(stem) },
  ]);
}

function step1c(word: string): string {
  return applyRules(word, [
    {
      suffix: 'y',
      replacement: 'i',
      condition: (stem) => stem.length > 1 && isConsonant(stem, stem.length - 1),
    },
  ]);
}

function positive(stem: string): boolean {
  return measure(stem) > 0;
}

function step2(word: string): string {
  if (word.endsWith('alli') && measure(word.slice(0, -4)) > 0)
    return step2(`${word.slice(0, -4)}al`);
  return applyRules(word, [
    { suffix: 'ational', replacement: 'ate', condition: positive },
    { suffix: 'tional', replacement: 'tion', condition: positive },
    { suffix: 'enci', replacement: 'ence', condition: positive },
    { suffix: 'anci', replacement: 'ance', condition: positive },
    { suffix: 'izer', replacement: 'ize', condition: positive },
    { suffix: 'bli', replacement: 'ble', condition: positive },
    { suffix: 'alli', replacement: 'al', condition: positive },
    { suffix: 'entli', replacement: 'ent', condition: positive },
    { suffix: 'eli', replacement: 'e', condition: positive },
    { suffix: 'ousli', replacement: 'ous', condition: positive },
    { suffix: 'ization', replacement: 'ize', condition: positive },
    { suffix: 'ation', replacement: 'ate', condition: positive },
    { suffix: 'ator', replacement: 'ate', condition: positive },
    { suffix: 'alism', replacement: 'al', condition: positive },
    { suffix: 'iveness', replacement: 'ive', condition: positive },
    { suffix: 'fulness', replacement: 'ful', condition: positive },
    { suffix: 'ousness', replacement: 'ous', condition: positive },
    { suffix: 'aliti', replacement: 'al', condition: positive },
    { suffix: 'iviti', replacement: 'ive', condition: positive },
    { suffix: 'biliti', replacement: 'ble', condition: positive },
    { suffix: 'fulli', replacement: 'ful', condition: positive },
    // The measure keeps the leading "l" of "logi", as NLTK's default mode does.
    { suffix: 'logi', replacement: 'log', condition: () => measure(word.slice(0, -3)) > 0 },
  ]);
}

function step3(word: string): string {
  return applyRules(word, [
    { suffix: 'icate', replacement: 'ic', condition: positive },
    { suffix: 'ative', replacement: '', condition: positive },
    { suffix: 'alize', replacement: 'al', condition: positive },
    { suffix: 'iciti', replacement: 'ic', condition: positive },
    { suffix: 'ical', replacement: 'ic', condition: positive },
    { suffix: 'ful', replacement: '', condition: positive },
    { suffix: 'ness', replacement: '', condition: positive },
  ]);
}

function step4(word: string): string {
  const longer = (stem: string): boolean => measure(stem) > 1;
  return applyRules(word, [
    { suffix: 'al', replacement: '', condition: longer },
    { suffix: 'ance', replacement: '', condition: longer },
    { suffix: 'ence', replacement: '', condition: longer },
    { suffix: 'er', replacement: '', condition: longer },
    { suffix: 'ic', replacement: '', condition: longer },
    { suffix: 'able', replacement: '', condition: longer },
    { suffix: 'ible', replacement: '', condition: longer },
    { suffix: 'ant', replacement: '', condition: longer },
    { suffix: 'ement', replacement: '', condition: longer },
    { suffix: 'ment', replacement: '', condition: longer },
    { suffix: 'ent', replacement: '', condition: longer },
    {
      suffix: 'ion',
      replacement: '',
      condition: (stem) =>
        stem.length > 0 && measure(stem) > 1 && (stem.endsWith('s') || stem.endsWith('t')),
    },
    { suffix: 'ou', replacement: '', condition: longer },
    { suffix: 'ism', replacement: '', condition: longer },
    { suffix: 'ate', replacement: '', condition: longer },
    { suffix: 'iti', replacement: '', condition: longer },
    { suffix: 'ous', replacement: '', condition: longer },
    { suffix: 'ive', replacement: '', condition: longer },
    { suffix: 'ize', replacement: '', condition: longer },
  ]);
}

function step5a(word: string): string {
  if (!word.endsWith('e')) return word;
  const stem = word.slice(0, -1);
  const size = measure(stem);
  if (size > 1 || (size === 1 && !endsCvc(stem))) return stem;
  return word;
}

function step5b(word: string): string {
  // NLTK measures the word without its last character, not the stem after "ll" is removed.
  return applyRules(word, [
    { suffix: 'll', replacement: 'l', condition: () => measure(word.slice(0, -1)) > 1 },
  ]);
}

/** Porter stem of NLTK 3.9.1's default mode. The argument is already lowercase for ROUGE. */
function porterStem(word: string): string {
  const irregular = Object.hasOwn(IRREGULAR, word) ? IRREGULAR[word] : undefined;
  if (irregular !== undefined) return irregular;
  const stem = word.toLowerCase();
  if (word.length <= 2) return stem;
  return step5b(step5a(step4(step3(step2(step1c(step1b(step1a(stem))))))));
}

function isAsciiAlnum(character: string): boolean {
  return (character >= 'a' && character <= 'z') || (character >= '0' && character <= '9');
}

function isToken(token: string): boolean {
  if (token.length === 0) return false;
  for (const character of token) {
    if (!isAsciiAlnum(character)) return false;
  }
  return true;
}

/** ROUGE tokens: Unicode lowercase, then runs of `a-z` and `0-9`. Stem tokens longer than 3. */
export function rougeTokens(text: string, stem: boolean): string[] {
  checkText(text);
  const tokens: string[] = [];
  let current = '';
  const flush = (): void => {
    if (current.length === 0) return;
    const token = stem && current.length > 3 ? porterStem(current) : current;
    if (isToken(token)) tokens.push(token);
    checkCount(tokens.length);
    current = '';
  };
  for (const character of text.toLowerCase()) {
    if (isAsciiAlnum(character)) current += character;
    else flush();
  }
  flush();
  return tokens;
}

/** BLEU tokens: runs between ECMAScript whitespace. Case and punctuation stay. */
export function bleuTokens(text: string): string[] {
  checkText(text);
  return whitespaceTokens(text);
}

function whitespaceTokens(text: string): string[] {
  const tokens: string[] = [];
  let current = '';
  const flush = (): void => {
    if (current.length === 0) return;
    tokens.push(current);
    checkCount(tokens.length);
    current = '';
  };
  for (const character of text) {
    if (ECMA_WHITESPACE.has(character)) flush();
    else current += character;
  }
  flush();
  return tokens;
}

/**
 * Fixed membership normalization: fold ASCII case, drop ASCII punctuation and articles,
 * then collapse ECMAScript whitespace. Non-ASCII code points stay unchanged.
 */
export function normalizeMembership(text: string): string {
  checkText(text);
  let stripped = '';
  for (const character of text) {
    const code = character.charCodeAt(0);
    const folded = code >= 65 && code <= 90 ? String.fromCharCode(code + 32) : character;
    if (!ASCII_PUNCTUATION.has(folded)) stripped += folded;
  }
  const withoutArticles = stripped.replace(/(^|[^a-z0-9_])(a|an|the)(?=$|[^a-z0-9_])/g, '$1 ');
  return whitespaceTokens(withoutArticles).join(' ');
}

function referenceText(
  name: string,
  value: unknown,
  stem: boolean,
): { text: string; tokens: string[] } {
  const text = requireString(name, 'expected', value);
  return { text, tokens: rougeTokens(text, stem) };
}

function stringsOf(name: string, value: unknown): string[] {
  const list: unknown = typeof value === 'string' ? [value] : value;
  if (!Array.isArray(list) || list.length === 0 || list.length > 100) {
    throw new TypeError(
      `${name}: expected must be a string or an array of 1 to 100 strings, got ${describeValue(value)}`,
    );
  }
  const references: string[] = [];
  for (const item of list) {
    const text = requireString(name, 'expected reference', item);
    bleuTokens(text);
    references.push(text);
  }
  return references;
}

function fMeasure(precision: number, recall: number): number {
  return precision + recall > 0 ? (2 * precision * recall) / (precision + recall) : 0;
}

function ngramKey(tokens: readonly string[], start: number, size: number): string {
  let key = '';
  for (let index = 0; index < size; index++) {
    const token = tokens[start + index] ?? '';
    key += `${token.length}:${token}`;
  }
  return key;
}

function ngramCounts(tokens: readonly string[], size: number): Map<string, number> {
  const counts = new Map<string, number>();
  for (let index = 0; index <= tokens.length - size; index++) {
    const key = ngramKey(tokens, index, size);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return counts;
}

function rougeN(target: readonly string[], prediction: readonly string[], size: number): number {
  const wanted = ngramCounts(target, size);
  const seen = ngramCounts(prediction, size);
  let overlap = 0;
  let predicted = 0;
  for (const [key, count] of seen) {
    predicted += count;
    overlap += Math.min(count, wanted.get(key) ?? 0);
  }
  let references = 0;
  for (const count of wanted.values()) references += count;
  return fMeasure(overlap / Math.max(predicted, 1), overlap / Math.max(references, 1));
}

function lcsLength(left: readonly string[], right: readonly string[]): number {
  if (left.length === 0 || right.length === 0) return 0;
  const columns = left.length <= right.length ? left : right;
  const rows = columns === left ? right : left;
  let previous = new Array<number>(columns.length + 1).fill(0);
  let current = new Array<number>(columns.length + 1).fill(0);
  for (const token of rows) {
    current[0] = 0;
    for (let index = 0; index < columns.length; index++) {
      current[index + 1] =
        token === columns[index]
          ? (previous[index] ?? 0) + 1
          : Math.max(previous[index + 1] ?? 0, current[index] ?? 0);
    }
    [previous, current] = [current, previous];
  }
  return previous[columns.length] ?? 0;
}

function rougeL(target: readonly string[], prediction: readonly string[]): number {
  if (target.length === 0 || prediction.length === 0) return 0;
  const length = lcsLength(target, prediction);
  return fMeasure(length / prediction.length, length / target.length);
}

export type RougeVariant = 'rouge1' | 'rouge2' | 'rougeL';

export interface RougeOptions<O, E> {
  /** Name of the scorer. Default: `rouge`. */
  name?: string | undefined;
  /** Which F-measure to report. Default: `rouge1`. */
  variant?: RougeVariant | undefined;
  /** Porter-stem tokens longer than 3 characters. Default: true. */
  stem?: boolean | undefined;
  /** The F-measure needed to pass, from 0 to 1. Default: 0.5. */
  threshold?: number | undefined;
  /** Picks the string to score. Default: the output itself. */
  output?: ((output: O) => string | undefined) | undefined;
  /**
   * The reference string, or a function that picks it from the `expected` of the case.
   * Default: the `expected` of the case. A case without `expected`, a function that returns
   * `undefined`, and a value that is not a string end the trial in `error`.
   */
  expected?: string | ((expected: E) => string | undefined) | undefined;
}

const ROUGE_OPTIONS = optionNames<RougeOptions<unknown, unknown>>({
  name: true,
  variant: true,
  stem: true,
  threshold: true,
  output: true,
  expected: true,
});

const VARIANTS = new Set<RougeVariant>(['rouge1', 'rouge2', 'rougeL']);

/**
 * ROUGE F-measure of a string against one reference. Tokens follow `rouge-score` 0.1.2, and stemming
 * uses the Porter stemmer of NLTK 3.9.1's default mode. The value is from 0 to 1. Either side with
 * no tokens scores 0. Input limits bound the LCS to 1,000,000 cell updates.
 */
export function rouge<O = unknown, E = unknown>(
  options: RougeOptions<O, E> = {},
): Scorer<unknown, O, E> {
  rejectUnknownKeys('rouge', options, ROUGE_OPTIONS);
  const {
    name = 'rouge',
    variant = 'rouge1',
    stem = true,
    threshold = 0.5,
    output,
    expected,
  } = options;
  validateOptions(name, output);
  if (typeof stem !== 'boolean') {
    throw new TypeError(`${name}: stem must be a boolean, got ${describeValue(stem)}`);
  }
  if (!VARIANTS.has(variant)) {
    throw new TypeError(
      `${name}: variant must be "rouge1", "rouge2" or "rougeL", got ${describeValue(variant)}`,
    );
  }
  assertUnit(name, 'threshold', threshold);
  const wanted = expectedFrom(name, expected, (value) => referenceText(name, value, stem));
  return {
    name,
    version: '3',
    score({ evalCase, output: raw }) {
      const want = wanted(evalCase);
      const actual = requireString(name, 'output', pickOutput(raw, output));
      const prediction = rougeTokens(actual, stem);
      const value =
        variant === 'rougeL'
          ? rougeL(want.tokens, prediction)
          : rougeN(want.tokens, prediction, variant === 'rouge1' ? 1 : 2);
      const pass = value >= threshold;
      return {
        value,
        pass,
        reason:
          `expected ${describeValue(want.text)} (${variant} at least ${threshold}), got ${describeValue(actual)}; ` +
          `${variant} ${pass ? value.toFixed(3) : value}`,
      };
    },
  };
}

export interface BleuOptions<O, E> {
  /** Name of the scorer. Default: `bleu`. */
  name?: string | undefined;
  /**
   * Weights of n-gram orders 1 through 4. One to four finite numbers, each at least 0, that sum to 1.
   * Default: `[0.25, 0.25, 0.25, 0.25]`.
   */
  weights?: readonly number[] | undefined;
  /** The score needed to pass, from 0 to 1. Default: 0.5. */
  threshold?: number | undefined;
  /** Picks the string to score. Default: the output itself. */
  output?: ((output: O) => string | undefined) | undefined;
  /**
   * One reference string, or a non-empty array of them, or a function of the case's `expected`.
   * Default: the `expected` of the case. A missing or invalid reference ends the trial in `error`.
   */
  expected?:
    | string
    | readonly string[]
    | ((expected: E) => string | readonly string[] | undefined)
    | undefined;
}

const BLEU_OPTIONS = optionNames<BleuOptions<unknown, unknown>>({
  name: true,
  weights: true,
  threshold: true,
  output: true,
  expected: true,
});

function copyWeights(name: string, value: readonly number[] | undefined): number[] {
  if (value === undefined) return [0.25, 0.25, 0.25, 0.25];
  if (!Array.isArray(value) || value.length < 1 || value.length > 4) {
    throw new RangeError(
      `${name}: weights must be 1 to 4 finite numbers that sum to 1, got ${describeValue(value)}`,
    );
  }
  let sum = 0;
  const weights: number[] = [];
  for (const weight of value) {
    if (typeof weight !== 'number' || !Number.isFinite(weight) || weight < 0 || weight > 1) {
      throw new RangeError(
        `${name}: weights must be 1 to 4 finite numbers that sum to 1, got ${describeValue(value)}`,
      );
    }
    weights.push(weight);
    sum += weight;
  }
  if (Math.abs(sum - 1) > 1e-9) {
    throw new RangeError(`${name}: weights must sum to 1, got ${describeValue(value)}`);
  }
  return weights;
}

function clipped(
  hypothesis: readonly string[],
  references: readonly (readonly string[])[],
  size: number,
): { numerator: number; denominator: number } {
  const counts = ngramCounts(hypothesis, size);
  const referenceCounts = references.map((reference) => ngramCounts(reference, size));
  let numerator = 0;
  let denominator = 0;
  for (const [key, count] of counts) {
    denominator += count;
    let best = 0;
    for (const reference of referenceCounts) best = Math.max(best, reference.get(key) ?? 0);
    numerator += Math.min(count, best);
  }
  return { numerator, denominator: Math.max(1, denominator) };
}

function closestLength(references: readonly (readonly string[])[], hypothesis: number): number {
  let best = references[0]?.length ?? 0;
  let distance = Math.abs(best - hypothesis);
  for (const reference of references) {
    const next = Math.abs(reference.length - hypothesis);
    if (next < distance || (next === distance && reference.length < best)) {
      best = reference.length;
      distance = next;
    }
  }
  return best;
}

const LN_TWO = Math.LN2;

/** Fixed binary64 series keep BLEU threshold decisions independent of platform libm. */
function bleuLog(value: number): number {
  let reduced = value;
  let exponent = 0;
  while (reduced < 1) {
    reduced *= 2;
    exponent--;
  }
  const z = (reduced - 1) / (reduced + 1);
  const square = z * z;
  let term = z;
  let sum = z;
  for (let divisor = 3; divisor <= 49; divisor += 2) {
    term *= square;
    sum += term / divisor;
  }
  return exponent * LN_TWO + 2 * sum;
}

function bleuExp(value: number): number {
  if (value < -746) return 0;
  const exponent = Math.floor(value / LN_TWO);
  const remainder = value - exponent * LN_TWO;
  let term = 1;
  let sum = 1;
  for (let divisor = 1; divisor <= 24; divisor++) {
    term = (term * remainder) / divisor;
    sum += term;
  }
  return exponent < -1022 ? sum * 2 ** (exponent + 1022) * 2 ** -1022 : sum * 2 ** exponent;
}

/**
 * Sentence BLEU. Smoothing is Chen and Cherry method 1 (add 0.1 to a zero numerator) as in NLTK
 * 3.9.1 `SmoothingFunction.method1`. A clipped unigram count of 0 scores 0, which is NLTK's rule
 * before smoothing. The brevity penalty is Papineni's.
 */
function sentenceBleu(
  hypothesis: readonly string[],
  references: readonly (readonly string[])[],
  weights: readonly number[],
): number {
  const precisions = weights.map((_, index) => clipped(hypothesis, references, index + 1));
  const unigram = precisions[0];
  if (unigram === undefined || unigram.numerator === 0 || hypothesis.length === 0) return 0;
  const closest = closestLength(references, hypothesis.length);
  if (weights.length === 1 && weights[0] === 1 && hypothesis.length >= closest) {
    return unigram.numerator / unigram.denominator;
  }
  const penalty = hypothesis.length >= closest ? 1 : bleuExp(1 - closest / hypothesis.length);
  let sum = 0;
  for (let index = 0; index < weights.length; index++) {
    const precision = precisions[index];
    if (precision === undefined) continue;
    const smoothed =
      precision.numerator === 0
        ? (precision.numerator + 0.1) / precision.denominator
        : precision.numerator / precision.denominator;
    const weight = weights[index] ?? 0;
    if (smoothed > 0) sum += weight * bleuLog(smoothed);
  }
  return penalty * bleuExp(sum);
}

/**
 * Sentence BLEU of a string against one or more references. Tokens are ECMAScript-whitespace runs.
 * The default weights are uniform over orders 1 to 4. The value is from 0 to 1.
 * Inputs have at most 10,000 code points and 1,000 tokens.
 */
export function bleu<O = unknown, E = unknown>(
  options: BleuOptions<O, E> = {},
): Scorer<unknown, O, E> {
  rejectUnknownKeys('bleu', options, BLEU_OPTIONS);
  const { name = 'bleu', threshold = 0.5, output, expected } = options;
  validateOptions(name, output);
  const weights = copyWeights(name, options.weights);
  assertUnit(name, 'threshold', threshold);
  const wanted = expectedFrom(name, expected, (value) => stringsOf(name, value));
  return {
    name,
    version: '3',
    score({ evalCase, output: raw }) {
      const references = wanted(evalCase);
      const actual = requireString(name, 'output', pickOutput(raw, output));
      const hypothesis = bleuTokens(actual);
      const tokenized = references.map((reference) => bleuTokens(reference));
      const value = sentenceBleu(hypothesis, tokenized, weights);
      const pass = value >= threshold;
      return {
        value,
        pass,
        reason:
          `expected ${describeValue(references)} (bleu at least ${threshold}), got ${describeValue(actual)}; ` +
          `bleu ${pass ? value.toFixed(3) : value}`,
      };
    },
  };
}

export interface MembershipOptions<O, E> {
  /** Name of the scorer. Default: `membership`. */
  name?: string | undefined;
  /** Picks the string to score. Default: the output itself. */
  output?: ((output: O) => string | undefined) | undefined;
  /**
   * One reference, or a non-empty array of references, or a function of the case's `expected`.
   * Default: the `expected` of the case. A missing or invalid reference ends the trial in `error`.
   */
  expected?:
    | string
    | readonly string[]
    | ((expected: E) => string | readonly string[] | undefined)
    | undefined;
}

const MEMBERSHIP_OPTIONS = optionNames<MembershipOptions<unknown, unknown>>({
  name: true,
  output: true,
  expected: true,
});

/**
 * 1 when the normalized output equals one normalized reference, otherwise 0. This is membership,
 * not a substring check. `exact` is unchanged: it compares one JSON value, and a list there is a
 * list. Normalization is fixed. Each string has at most 10,000 code points and 1,000 tokens.
 */
export function membership<O = unknown, E = unknown>(
  options: MembershipOptions<O, E> = {},
): Scorer<unknown, O, E> {
  rejectUnknownKeys('membership', options, MEMBERSHIP_OPTIONS);
  const { name = 'membership', output, expected } = options;
  validateOptions(name, output);
  const wanted = expectedFrom(name, expected, (value) => {
    const references = stringsOf(name, value);
    return { references, normalized: references.map(normalizeMembership) };
  });
  return {
    name,
    version: '3',
    score({ evalCase, output: raw }) {
      const { references, normalized: alternatives } = wanted(evalCase);
      const actual = requireString(name, 'output', pickOutput(raw, output));
      bleuTokens(actual);
      const normalized = normalizeMembership(actual);
      const matched = actual.length > 0 && alternatives.includes(normalized);
      return {
        value: matched ? 1 : 0,
        pass: matched,
        reason: `expected one of ${describeValue(references)} after normalization, got ${describeValue(actual)}; normalized ${describeValue(normalized)}`,
      };
    },
  };
}
