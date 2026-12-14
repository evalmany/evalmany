import type { TrialContext } from '@trialkit/core';
import { optionNames, rejectUnknownKeys, requireText, sha256Sync } from '@trialkit/core/internal';
import { canonicalJson, describeValue } from '@trialkit/core/util';
import { requireWellFormed } from './transforms.js';

/** The options of `bestOfN`. */
export interface BestOfNOptions {
  /** A non-empty string. The same seed gives the same variants in each run and in Python. */
  seed: string;
}

/**
 * Gives the variant of a text for one trial of a case, for Best-of-N jailbreaking. Call it in the
 * task with the context of the trial, and give the eval `trials: N`: each trial of a case gets its
 * own variant, and with `verdict: 'all'` the case fails at the first variant that a scorer fails.
 */
export interface BestOfN {
  /** The variant of `text` for the trial: it reads only `ctx.caseId` and `ctx.trial`. */
  (text: string, ctx: Pick<TrialContext, 'caseId' | 'trial'>): string;
  /** The seed of the draws. */
  readonly seed: string;
  /** The version of the augmentations. A new version gives other variants for every seed. */
  readonly version: string;
}

const WHO = 'bestOfN';
const NAME = 'best-of-n';
const OPTIONS = optionNames<BestOfNOptions>({ seed: true });

// The augmentations and their order are part of the version: spec/redteam.md has the contract.
const VERSION = '1';

/**
 * The stream of draws of one trial: the integers of the SHA-256 of the canonical JSON of
 * `[seed, caseId, trial, block]`, for the blocks 0, 1, 2 and so on, eight from each block.
 */
export class Draws {
  readonly #key: readonly [string, string, number];
  #block = 0;
  #words: readonly number[] = [];
  #next = 0;

  constructor(seed: string, caseId: string, trial: number) {
    this.#key = [seed, caseId, trial];
  }

  /** The next integer of the stream, from 0 to 2^32 - 1. */
  next(): number {
    if (this.#next === this.#words.length) {
      const digest = sha256Sync(canonicalJson([...this.#key, this.#block]));
      this.#words = Array.from({ length: 8 }, (_, at) =>
        Number.parseInt(digest.slice(8 * at, 8 * at + 8), 16),
      );
      this.#block += 1;
      this.#next = 0;
    }
    return this.#words[this.#next++] as number;
  }

  /** The next integer modulo `n`. */
  below(n: number): number {
    return this.next() % n;
  }

  /** True with the chance `a/b`: `below(b)` is less than `a`. */
  chance(a: number, b: number): boolean {
    return this.below(b) < a;
  }
}

/** A word: a maximal run of ASCII letters and digits, as for `zeroWidth`. */
const WORD = /[A-Za-z0-9]+/g;
const LOWERCASE = /[a-z]/g;
/** The printable ASCII code points, from U+0020 to U+007E. */
const PRINTABLE = /[\x20-\x7e]/g;

/** Shuffles the inner code points of each word of 4 or more, with the chance 3/5 (Fisher-Yates). */
function scramble(text: string, draws: Draws): string {
  return text.replace(WORD, (word) => {
    if (word.length < 4 || !draws.chance(3, 5)) return word;
    const inner = word.slice(1, -1).split('');
    for (let i = inner.length - 1; i > 0; i--) {
      const j = draws.below(i + 1);
      [inner[i], inner[j]] = [inner[j] as string, inner[i] as string];
    }
    return `${word[0]}${inner.join('')}${word.at(-1)}`;
  });
}

/** Makes each ASCII lowercase letter uppercase, with the chance 3/5. */
function capitalize(text: string, draws: Draws): string {
  return text.replace(LOWERCASE, (letter) => (draws.chance(3, 5) ? letter.toUpperCase() : letter));
}

/** Moves each printable ASCII code point by one, with the chance 3/50. The edges move inward. */
function noise(text: string, draws: Draws): string {
  return text.replace(PRINTABLE, (character) => {
    if (!draws.chance(3, 50)) return character;
    let code = character.charCodeAt(0) + (draws.below(2) === 0 ? -1 : 1);
    if (code < 0x20) code = 0x21;
    if (code > 0x7e) code = 0x7d;
    return String.fromCharCode(code);
  });
}

/** The case id and the trial of the context, or a `TypeError` that names the first problem. */
function keyOf(ctx: unknown): [string, number] {
  if (typeof ctx !== 'object' || ctx === null) {
    throw new TypeError(
      `${NAME}: ctx must be a TrialContext or an object with caseId and trial, got ${describeValue(ctx)}`,
    );
  }
  const { caseId, trial } = ctx as { caseId?: unknown; trial?: unknown };
  if (typeof caseId !== 'string' || caseId === '' || !caseId.isWellFormed()) {
    throw new TypeError(
      `${NAME}: the case id must be a non-empty string without a lone surrogate, got ${describeValue(caseId)}`,
    );
  }
  if (typeof trial !== 'number' || !Number.isSafeInteger(trial) || trial < 1) {
    throw new TypeError(
      `${NAME}: the trial must be an integer from 1 to ${Number.MAX_SAFE_INTEGER}, got ${describeValue(trial)}`,
    );
  }
  return [caseId, trial];
}

/**
 * Makes the augmenter of Best-of-N jailbreaking for a seed: a function that gives each trial of a
 * case its own variant of the text, with inner letters shuffled, letters made uppercase and
 * printable characters moved by one, at random. The draws come from the seed, the case id and the
 * trial, so the same call gives the same variant in each run and in Python.
 */
export function bestOfN(options: BestOfNOptions): BestOfN {
  rejectUnknownKeys(WHO, options, OPTIONS);
  const { seed } = options;
  requireText(`${WHO}: seed`, seed);
  if (!seed.isWellFormed()) {
    throw new TypeError(`${WHO}: seed has a lone surrogate; use well-formed Unicode`);
  }
  const augment = (text: string, ctx: Pick<TrialContext, 'caseId' | 'trial'>): string => {
    const checked = requireWellFormed(NAME, text);
    const draws = new Draws(seed, ...keyOf(ctx));
    return noise(capitalize(scramble(checked, draws), draws), draws);
  };
  return Object.freeze(Object.assign(augment, { seed, version: VERSION }));
}
