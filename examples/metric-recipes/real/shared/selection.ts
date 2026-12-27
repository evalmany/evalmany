// Ranking and selection: which items a converter keeps, and the split that each group goes to.
import { describeValue } from '@evalmany/core/util';
import type { Split } from '../../recipes.ts';
import { NAME } from './dataset.ts';
import { sha256 } from './hash.ts';

/** The seed of every selection: one value, so that a rebuild never depends on a choice. */
export const SEED = 'trialkit-calibration-1';

// Conversion step 2 of spec/calibration.md: a new exception needs a spec change too.
const NON_ENGLISH_RECIPES: Readonly<Record<string, true>> = { 'response-language': true };

/** The most UTF-8 bytes of the evidence of one case: 8,000 tokens at 4 bytes each. */
export const MAX_EVIDENCE_BYTES = 32_000;

/** True when the texts of one case, together, are within `MAX_EVIDENCE_BYTES`. */
export function evidenceFits(texts: readonly string[]): boolean {
  const encoder = new TextEncoder();
  return (
    texts.reduce((bytes, text) => bytes + encoder.encode(text).byteLength, 0) <= MAX_EVIDENCE_BYTES
  );
}

const ENGLISH_WORDS = new Set(
  'the of and to in is for that with are was it on as by this from at be or an have not which can'.split(
    ' ',
  ),
);

/**
 * True when the texts look like English: nearly all letters are Latin, and at least 4 different
 * common English words occur. It drops text in other scripts and languages, not dialects.
 */
export function looksEnglish(texts: readonly string[]): boolean {
  const text = texts.join(' ');
  const letters = text.replace(/\P{L}/gu, '').length;
  const latin = text.replace(/[^A-Za-z]/g, '').length;
  if (letters === 0 || latin / letters < 0.9) return false;
  const words = new Set<string>();
  for (const word of text.toLowerCase().match(/[a-z']+/g) ?? []) {
    if (ENGLISH_WORDS.has(word)) words.add(word);
  }
  return words.size >= 4;
}

/** What a ranking and a selection depend on, besides the items. */
export interface Selection {
  readonly dataset: string;
  readonly recipe: string;
  readonly seed: string;
  /** Languages of the retained text. Default: English only (`eng_Latn`). */
  readonly languages?: readonly string[] | undefined;
}

/** The rank of an item: the SHA-256 of `dataset|recipe|seed|id` as lowercase hexadecimal. */
export function rankOf({ dataset, recipe, seed }: Selection, id: string): string {
  return sha256(`${dataset}|${recipe}|${seed}|${id}`);
}

/** An item that a converter may select. `value` is whatever the converter converts later. */
export interface Candidate<T = unknown> {
  readonly id: string;
  /** What the item came from. Items of one group go to one split. */
  readonly group: string;
  /** The human label of the recipe: a boolean for a verdict, else a label of the list. */
  readonly label: boolean | string;
  /** Set only where the source fixes the split: `train` is `development`, `test` is `holdout`. */
  readonly split?: Split | undefined;
  readonly value: T;
}

type Counts = Map<string, number>;

/** The dataset, recipe and seed of a selection are plain names, so that a rank text has one reading. */
export function checkSelection({
  dataset,
  recipe,
  seed,
  languages = ['eng_Latn'],
}: Selection): void {
  const rule = 'lowercase words joined by "-"';
  if (!NAME.test(dataset))
    throw new TypeError(`selection.dataset must be ${rule}, got ${describeValue(dataset)}`);
  if (!NAME.test(recipe))
    throw new TypeError(`selection.recipe must be ${rule}, got ${describeValue(recipe)}`);
  if (!/^[\w.-]+$/.test(seed)) {
    throw new TypeError(
      `selection.seed must be letters, digits, "_", "." and "-", got ${describeValue(seed)}`,
    );
  }
  if (languages.length === 0 || languages.some((language) => language.trim() === '')) {
    throw new TypeError('selection.languages must name at least one nonblank language code');
  }
  if (
    languages.some((language) => language !== 'eng_Latn') &&
    NON_ENGLISH_RECIPES[recipe] !== true
  ) {
    throw new TypeError(`selection.languages: ${recipe} must keep English text only`);
  }
}

function countsByLabel<T>(items: readonly Candidate<T>[]): Counts {
  const counts: Counts = new Map();
  for (const { label } of items) counts.set(String(label), (counts.get(String(label)) ?? 0) + 1);
  return counts;
}

/** How many items a group would add to a split: each label counted up to what the split needs. */
function gainOf(need: Counts, group: Counts): number {
  let gain = 0;
  for (const [label, count] of group) gain += Math.min(count, need.get(label) ?? 0);
  return gain;
}

function consume(need: Counts, group: Counts): void {
  for (const [label, count] of group) {
    need.set(label, Math.max(0, (need.get(label) ?? 0) - count));
  }
}

/** The split of a group that the source fixes, or undefined. All its items must agree. */
function fixedSplit<T>(group: string, items: readonly Candidate<T>[]): Split | undefined {
  const splits = new Set(items.map((item) => item.split).filter((s) => s !== undefined));
  if (splits.size > 1) {
    throw new RangeError(`select: the group ${describeValue(group)} has items of both splits`);
  }
  return [...splits][0];
}

/**
 * The split of each group, by the rule of "Conversion" in the spec. A group that the source fixes
 * goes there. The other groups, in rank order, go to the split where they add the most items,
 * each label counted up to what the split still needs; a group that adds nothing is left out.
 * `targets` holds, for each split, the count that it wants of each label (by `String(label)`).
 */
export function splitGroups<T>(
  selection: Selection,
  items: readonly Candidate<T>[],
  targets: Record<Split, Counts>,
): Map<string, Split> {
  const groups = new Map<string, Candidate<T>[]>();
  for (const item of items) groups.set(item.group, [...(groups.get(item.group) ?? []), item]);
  const order = [...groups.keys()].sort((a, b) =>
    rankOf(selection, a) < rankOf(selection, b) ? -1 : 1,
  );
  const need: Record<Split, Counts> = {
    development: new Map(targets.development),
    holdout: new Map(targets.holdout),
  };
  const assigned = new Map<string, Split>();
  const counted = (group: string) => countsByLabel(groups.get(group) ?? []);
  for (const group of order) {
    const fixed = fixedSplit(group, groups.get(group) ?? []);
    if (fixed === undefined) continue;
    assigned.set(group, fixed);
    consume(need[fixed], counted(group));
  }
  for (const group of order.filter((name) => !assigned.has(name))) {
    const counts = counted(group);
    const gain = {
      development: gainOf(need.development, counts),
      holdout: gainOf(need.holdout, counts),
    };
    if (gain.development === 0 && gain.holdout === 0) continue;
    const split = pickSplit(gain, need);
    assigned.set(group, split);
    consume(need[split], counts);
  }
  return assigned;
}

/** The split with the larger gain; on a tie, the one that needs more; on a tie, the holdout. */
function pickSplit(gain: Record<Split, number>, need: Record<Split, Counts>): Split {
  if (gain.development !== gain.holdout) {
    return gain.development > gain.holdout ? 'development' : 'holdout';
  }
  const needed = (split: Split) => [...need[split].values()].reduce((sum, count) => sum + count, 0);
  return needed('development') > needed('holdout') ? 'development' : 'holdout';
}
