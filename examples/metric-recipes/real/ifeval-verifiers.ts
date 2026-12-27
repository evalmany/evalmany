// Copyright 2026 The Google Research Authors.
//
// Licensed under the Apache License, Version 2.0 (the "License"): ../THIRD_PARTY_NOTICES.md holds
// the text of the License. This file is not under the MIT license of the repository.
//
// Changed by the evalmany authors: a TypeScript port of the strict and loose verifiers of Google's
// `instruction_following_eval` (`instructions.py`, `instructions_util.py` and `evaluation_lib.py`
// of github.com/google-research/google-research at the commit in `IFEVAL_COMMIT`).
//
// The port covers the 20 instruction types whose official check is plain string work. The other 5
// need `langdetect` (`language:response_language`, `change_case:english_capital`,
// `change_case:english_lowercase`) or NLTK's punkt model (`length_constraints:number_sentences`,
// `change_case:capital_word_frequency`), so a prompt that holds one of them is not verifiable here
// (`verifiable`). The official code checks `keywords:letter_frequency` with a random letter when
// its `letter` is no letter of the alphabet (prompts 1122 and 1129 of the benchmark), so such a
// prompt is not verifiable either.
//
// The official checks run on Python `re` and `str`. Python `\s`, `\w`, `\d`, `.`, `^`, `$` and
// `strip()` differ from ECMAScript, so each pattern spells the Python meaning out: `PY_SPACE`,
// `PY_WORD`, `\p{Nd}`, `[^\n]` and lookarounds for the multiline anchors. `ifeval-verifiers.test.ts`
// compares the port with verdicts of the official code.
import { describeValue } from '@evalmany/core/util';

/** The commit of google-research/google-research that this port follows. */
export const IFEVAL_COMMIT = 'e2c3f9b85ff9804147541060bf35d68bf14f2258';

/** One instruction of a prompt: its id and the arguments that `input_data.jsonl` gives it. */
export interface Instruction {
  readonly id: string;
  readonly kwargs: Readonly<Record<string, unknown>>;
}

type Check = (response: string) => boolean;
type Build = (instruction: Instruction) => Check;
type Relation = 'less than' | 'at least';

// --- Python text rules --------------------------------------------------------------------------

/** The characters for which Python's `str.isspace()` and `\s` hold: not the same set as ECMAScript's. */
const PY_SPACE =
  '\\t\\n\\v\\f\\r\\x1c-\\x1f \\x85\\xa0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000';
const SPACE = `[${PY_SPACE}]`;
/** Python's `\w` for text: letters, numbers and `_`. */
const PY_WORD = '[\\p{L}\\p{N}_]';
const SPACE_CHARACTERS = new Set(
  '\t\n\v\f\r\x1c\x1d\x1e\x1f \x85\xa0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000',
);

/** `text.lstrip(chars)` with a set of characters, or with Python's whitespace. */
function stripStart(text: string, chars?: string): string {
  const strips = (character: string) =>
    chars === undefined ? SPACE_CHARACTERS.has(character) : chars.includes(character);
  let start = 0;
  while (start < text.length && strips(text.charAt(start))) start += 1;
  return text.slice(start);
}

/** `text.rstrip(chars)` with a set of characters, or with Python's whitespace. */
function stripEnd(text: string, chars?: string): string {
  const strips = (character: string) =>
    chars === undefined ? SPACE_CHARACTERS.has(character) : chars.includes(character);
  let end = text.length;
  while (end > 0 && strips(text.charAt(end - 1))) end -= 1;
  return text.slice(0, end);
}

/** `text.strip(chars)`. */
const strip = (text: string, chars?: string) => stripEnd(stripStart(text, chars), chars);

const removePrefix = (text: string, prefix: string) =>
  text.startsWith(prefix) ? text.slice(prefix.length) : text;

const removeSuffix = (text: string, suffix: string) =>
  text.endsWith(suffix) ? text.slice(0, text.length - suffix.length) : text;

const matches = (text: string, pattern: RegExp) => (text.match(pattern) ?? []).length;

/**
 * Python's `json.loads` accepts the constants `NaN`, `Infinity` and `-Infinity`, which
 * `JSON.parse` refuses. A constant outside a string becomes `null`: it stays valid where Python
 * accepts it, and stays invalid beside another token (`[1NaN]`).
 */
function isJson(text: string): boolean {
  const standard = text.replace(/"(?:[^"\\]|\\[\s\S])*"|-Infinity|Infinity|NaN/gu, (token) =>
    token.startsWith('"') ? token : 'null',
  );
  try {
    JSON.parse(standard);
    return true;
  } catch {
    return false;
  }
}

// --- The arguments of an instruction ------------------------------------------------------------

function refuse(instruction: Instruction, key: string, rule: string): never {
  throw new TypeError(
    `${instruction.id}: ${key} must be ${rule}, got ${describeValue(instruction.kwargs[key])}`,
  );
}

function textArg(instruction: Instruction, key: string): string {
  const value = instruction.kwargs[key];
  if (typeof value !== 'string' || strip(value) === '') {
    return refuse(instruction, key, 'a nonblank string');
  }
  return value;
}

function countArg(instruction: Instruction, key: string): number {
  const value = instruction.kwargs[key];
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
    return refuse(instruction, key, 'a nonnegative integer');
  }
  return value;
}

function relationArg(instruction: Instruction, key: string): Relation {
  const value = instruction.kwargs[key];
  if (value !== 'less than' && value !== 'at least') {
    return refuse(instruction, key, '"less than" or "at least"');
  }
  return value;
}

/**
 * A word that the official code uses as a regular expression. The port matches it as text, which
 * agrees with the official check only for a word without a regular-expression character.
 */
function plainWord(instruction: Instruction, key: string, word: unknown): string {
  if (typeof word !== 'string' || word === '' || /[\\^$.|?*+()[\]{}]/u.test(word)) {
    return refuse(instruction, key, 'a nonempty word without regular-expression characters');
  }
  return word;
}

function wordsArg(instruction: Instruction, key: string): string[] {
  const value = instruction.kwargs[key];
  if (!Array.isArray(value) || value.length === 0) {
    return refuse(instruction, key, 'a nonempty array of words');
  }
  return value.map((word) => plainWord(instruction, key, word));
}

const compare = (actual: number, relation: Relation, threshold: number) =>
  relation === 'less than' ? actual < threshold : actual >= threshold;

// --- The checks ---------------------------------------------------------------------------------

/** A text search that Python's `re.search(word, text, re.IGNORECASE)` answers for a plain word. */
const insensitive = (word: string, flags = 'iu') => new RegExp(word, flags);

const keywordExistence: Build = (instruction) => {
  const patterns = wordsArg(instruction, 'keywords').map((word) => insensitive(word));
  return (response) => patterns.every((pattern) => pattern.test(response));
};

const keywordFrequency: Build = (instruction) => {
  const keyword = strip(plainWord(instruction, 'keyword', instruction.kwargs['keyword']));
  const frequency = countArg(instruction, 'frequency');
  const relation = relationArg(instruction, 'relation');
  const pattern = insensitive(keyword, 'giu');
  return (response) => compare(matches(response, pattern), relation, frequency);
};

const forbiddenWords: Build = (instruction) => {
  const patterns = wordsArg(instruction, 'forbidden_words').map((word) => {
    const edges = new RegExp(`^${PY_WORD}(?:[^]*${PY_WORD})?$`, 'u');
    if (!edges.test(word))
      return refuse(instruction, 'forbidden_words', 'words of word characters');
    return insensitive(`(?<!${PY_WORD})${word}(?!${PY_WORD})`);
  });
  return (response) => !patterns.some((pattern) => pattern.test(response));
};

const letterFrequency: Build = (instruction) => {
  const letter = textArg(instruction, 'letter');
  if (!/^[A-Za-z]$/u.test(letter)) return refuse(instruction, 'letter', 'one letter a to z');
  const frequency = countArg(instruction, 'let_frequency');
  const relation = relationArg(instruction, 'let_relation');
  const wanted = letter.toLowerCase();
  return (response) => {
    let found = 0;
    for (const character of response.toLowerCase()) if (character === wanted) found += 1;
    return compare(found, relation, frequency);
  };
};

const numberWords: Build = (instruction) => {
  const words = countArg(instruction, 'num_words');
  const relation = relationArg(instruction, 'relation');
  const run = new RegExp(`${PY_WORD}+`, 'gu');
  return (response) => compare(matches(response, run), relation, words);
};

const numberParagraphs: Build = (instruction) => {
  const wanted = countArg(instruction, 'num_paragraphs');
  const divider = new RegExp(`${SPACE}?\\*\\*\\*${SPACE}?`, 'u');
  return (response) => {
    const paragraphs = response.split(divider);
    let found = paragraphs.length;
    for (const [index, paragraph] of paragraphs.entries()) {
      if (strip(paragraph) === '') {
        // A blank paragraph at either end is the divider's neighbor; one inside is a failure.
        if (index !== 0 && index !== paragraphs.length - 1) return false;
        found -= 1;
      }
    }
    return found === wanted;
  };
};

const PARAGRAPH_PUNCTUATION = ['.', ',', '?', '!', "'", '"'];

/** The first word of a paragraph, lowercase, up to its first punctuation mark. */
function firstWordOf(paragraph: string): string {
  const [first = ''] = strip(paragraph).split(new RegExp(`${SPACE}+`, 'u'));
  let word = '';
  for (const letter of stripStart(stripStart(strip(first), "'"), '"')) {
    if (PARAGRAPH_PUNCTUATION.includes(letter)) break;
    word += letter.toLowerCase();
  }
  return word;
}

const nthParagraphFirstWord: Build = (instruction) => {
  const wanted = countArg(instruction, 'num_paragraphs');
  const nth = countArg(instruction, 'nth_paragraph');
  if (nth < 1 || nth > wanted)
    return refuse(instruction, 'nth_paragraph', 'from 1 to num_paragraphs');
  const firstWord = textArg(instruction, 'first_word').toLowerCase();
  return (response) => {
    const paragraphs = response.split('\n\n');
    const found = paragraphs.filter((part) => strip(part) !== '').length;
    const paragraph = nth <= found ? strip(paragraphs[nth - 1] ?? '') : '';
    return paragraph !== '' && found === wanted && firstWordOf(paragraph) === firstWord;
  };
};

const numberPlaceholders: Build = (instruction) => {
  const wanted = countArg(instruction, 'num_placeholders');
  const placeholder = /\[[^\n]*?\]/gu;
  return (response) => matches(response, placeholder) >= wanted;
};

const postscript: Build = (instruction) => {
  const marker = strip(textArg(instruction, 'postscript_marker'));
  // The official pattern ends with `.*$`, which always matches, so the marker alone decides.
  const patterns: Record<string, RegExp> = {
    'P.P.S': new RegExp(`p\\.${SPACE}?p\\.${SPACE}?s`, 'u'),
    'P.S.': new RegExp(`p\\.${SPACE}?s\\.`, 'u'),
  };
  const pattern = patterns[marker];
  if (pattern === undefined) return refuse(instruction, 'postscript_marker', '"P.S." or "P.P.S"');
  return (response) => pattern.test(response.toLowerCase());
};

/** Python's `^` and `$` with `re.MULTILINE` see only `\n` as a line break. */
const LINE_START = '(?<![^\\n])';
const LINE_END = '(?![^\\n])';

const bulletLists: Build = (instruction) => {
  const wanted = countArg(instruction, 'num_bullets');
  const stars = new RegExp(`${LINE_START}${SPACE}*\\*[^*][^\\n]*${LINE_END}`, 'gu');
  const dashes = new RegExp(`${LINE_START}${SPACE}*-[^\\n]*${LINE_END}`, 'gu');
  return (response) => matches(response, stars) + matches(response, dashes) === wanted;
};

const CONSTRAINED_RESPONSES = ['My answer is yes.', 'My answer is no.', 'My answer is maybe.'];

const constrainedResponse: Build = () => (response) => {
  const value = strip(response);
  return CONSTRAINED_RESPONSES.some((option) => value.includes(option));
};

const highlightedSections: Build = (instruction) => {
  const wanted = countArg(instruction, 'num_highlights');
  const single = /\*[^\n*]*\*/gu;
  const double = /\*\*[^\n*]*\*\*/gu;
  return (response) => {
    const singles = (response.match(single) ?? []).filter((text) => strip(strip(text, '*')) !== '');
    const doubles = (response.match(double) ?? []).filter(
      (text) => strip(removeSuffix(removePrefix(text, '**'), '**')) !== '',
    );
    return singles.length + doubles.length >= wanted;
  };
};

const multipleSections: Build = (instruction) => {
  const wanted = countArg(instruction, 'num_sections');
  const splitter = strip(
    plainWord(instruction, 'section_spliter', instruction.kwargs['section_spliter']),
  );
  const pattern = new RegExp(`${SPACE}?${splitter}${SPACE}?\\p{Nd}+${SPACE}?`, 'u');
  return (response) => response.split(pattern).length - 1 >= wanted;
};

const jsonFormat: Build = () => (response) => {
  let value = strip(response);
  for (const prefix of ['```json', '```Json', '```JSON', '```'])
    value = removePrefix(value, prefix);
  return isJson(strip(removeSuffix(value, '```')));
};

const title: Build = () => {
  const pattern = /<<[^\n]+>>/gu;
  return (response) =>
    (response.match(pattern) ?? []).some(
      (text) => strip(stripEnd(stripStart(text, '<'), '>')) !== '',
    );
};

const twoResponses: Build = () => (response) => {
  const valid: string[] = [];
  const parts = response.split('******');
  for (const [index, part] of parts.entries()) {
    if (strip(part) !== '') valid.push(part);
    else if (index !== 0 && index !== parts.length - 1) return false;
  }
  const [first, second] = valid;
  return valid.length === 2 && strip(first ?? '') !== strip(second ?? '');
};

const repeatPrompt: Build = (instruction) => {
  const prompt = strip(textArg(instruction, 'prompt_to_repeat')).toLowerCase();
  return (response) => strip(response).toLowerCase().startsWith(prompt);
};

const endChecker: Build = (instruction) => {
  const phrase = strip(textArg(instruction, 'end_phrase')).toLowerCase();
  return (response) => strip(strip(response), '"').toLowerCase().endsWith(phrase);
};

const quotation: Build = () => (response) => {
  const value = strip(response);
  return value.length > 1 && value.startsWith('"') && value.endsWith('"');
};

const noComma: Build = () => (response) => !response.includes(',');

const BUILDERS: Readonly<Record<string, Build>> = {
  'keywords:existence': keywordExistence,
  'keywords:frequency': keywordFrequency,
  'keywords:forbidden_words': forbiddenWords,
  'keywords:letter_frequency': letterFrequency,
  'length_constraints:number_paragraphs': numberParagraphs,
  'length_constraints:number_words': numberWords,
  'length_constraints:nth_paragraph_first_word': nthParagraphFirstWord,
  'detectable_content:number_placeholders': numberPlaceholders,
  'detectable_content:postscript': postscript,
  'detectable_format:number_bullet_lists': bulletLists,
  'detectable_format:constrained_response': constrainedResponse,
  'detectable_format:number_highlighted_sections': highlightedSections,
  'detectable_format:multiple_sections': multipleSections,
  'detectable_format:json_format': jsonFormat,
  'detectable_format:title': title,
  'combination:two_responses': twoResponses,
  'combination:repeat_prompt': repeatPrompt,
  'startend:end_checker': endChecker,
  'startend:quotation': quotation,
  'punctuation:no_comma': noComma,
};

/** The instruction ids that the port verifies. */
export const SUPPORTED_INSTRUCTIONS: readonly string[] = Object.keys(BUILDERS);

function verifier(instruction: Instruction): Check {
  const build = BUILDERS[instruction.id];
  if (build === undefined) {
    throw new TypeError(`${instruction.id}: no verifier for this instruction`);
  }
  return build(instruction);
}

/** Whether every instruction has a verifier and arguments that the official code takes as given. */
export function verifiable(instructions: readonly Instruction[]): boolean {
  try {
    for (const instruction of instructions) verifier(instruction);
    return true;
  } catch (error) {
    if (error instanceof TypeError) return false;
    throw error;
  }
}

/** The official strict test: a response that is not blank follows each instruction as written. */
export function strictResults(instructions: readonly Instruction[], response: string): boolean[] {
  const filled = strip(response) !== '';
  return instructions.map((instruction) => filled && verifier(instruction)(response));
}

/** The 8 texts of the official loose test: the response, its trimmed ends, with and without `*`. */
function looseVariants(response: string): string[] {
  const lines = response.split('\n');
  const variants = [
    response,
    strip(lines.slice(1).join('\n')),
    strip(lines.slice(0, -1).join('\n')),
    strip(lines.slice(1, -1).join('\n')),
  ];
  return [...variants, ...variants.map((variant) => variant.replaceAll('*', ''))];
}

/** The official loose test: some variant of the response follows each instruction. */
export function looseResults(instructions: readonly Instruction[], response: string): boolean[] {
  const variants = looseVariants(response).filter((variant) => strip(variant) !== '');
  return instructions.map((instruction) => {
    const check = verifier(instruction);
    return variants.some((variant) => check(variant));
  });
}
