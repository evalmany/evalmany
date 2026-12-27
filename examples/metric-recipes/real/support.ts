// What the converters of RAGTruth, HAGRID, AttributionBench, SummEval and FRANK share beyond
// shared/: a selection with strata and a joint cap per group ("Conversion" in
// spec/calibration.md), JSON Lines rows with checked fields, and the rubric of a shipped fixture.
import { describeValue, errorMessage, isPlainObject } from '@evalmany/core/util';
import { readFixtures, type Split } from '../recipes.ts';
import {
  type Candidate,
  checkSelection,
  rankOf,
  type Selection,
  splitGroups,
} from './shared/selection.ts';

const SPLITS: readonly Split[] = ['development', 'holdout'];
const byText = (a: string, b: string) => (a < b ? -1 : 1);
const total = (numbers: readonly number[]) => numbers.reduce((sum, number) => sum + number, 0);

// --- Selection with strata and a joint cap -----------------------------------------------------

/** A candidate with its stratum: a task, a domain or a source model. */
export interface Stratified<T = unknown> extends Candidate<T> {
  /** The labels of a split get the same mix of strata, so that a stratum never carries a label. */
  readonly stratum: string;
}

export interface BalanceRules {
  /** The items of each label in each split, by the text of the label. */
  readonly perLabel: Readonly<Record<Split, Readonly<Record<string, number>>>>;
  /** At most this many items of one group over all labels. Default: no limit. */
  readonly capPerGroup?: number | undefined;
  /** At most this many items of one group and label. Default: `capPerGroup`. */
  readonly capPerGroupAndLabel?: number | undefined;
}

function checkRules({ perLabel, capPerGroup, capPerGroupAndLabel }: BalanceRules): void {
  for (const split of SPLITS) {
    const counts = Object.entries(perLabel[split]);
    for (const [label, count] of counts) {
      if (!(Number.isInteger(count) && count >= 0)) {
        throw new RangeError(
          `rules.perLabel.${split} must give an integer of at least 0 for ${describeValue(label)}, got ${describeValue(count)}`,
        );
      }
    }
    if (counts.every(([, count]) => count === 0)) {
      throw new RangeError(`rules.perLabel.${split} asks for no item`);
    }
  }
  for (const [name, cap] of Object.entries({ capPerGroup, capPerGroupAndLabel })) {
    if (cap !== undefined && !(Number.isInteger(cap) && cap >= 1)) {
      throw new RangeError(
        `rules.${name} must be an integer of at least 1, got ${describeValue(cap)}`,
      );
    }
  }
}

/** The stratum with the largest weight / (2 × share + 1) among those below their limit, or -1. */
function nextStratum(
  weights: readonly number[],
  limits: readonly number[],
  shares: readonly number[],
): number {
  let best = -1;
  for (const [index, weight] of weights.entries()) {
    const share = shares[index] ?? 0;
    if (weight <= 0 || share >= (limits[index] ?? 0)) continue;
    const ahead =
      best < 0 || weight * (2 * (shares[best] ?? 0) + 1) > (weights[best] ?? 0) * (2 * share + 1);
    if (ahead) best = index;
  }
  return best;
}

/**
 * Shares `total` items among strata in proportion to `weights`, never above `limits`. One item at
 * a time goes to the stratum with the largest weight / (2 × share + 1), the Sainte-Laguë rule, in
 * integers: equal weights give equal shares, a full stratum passes its share on, and a tie goes to
 * the first stratum. Throws when the limits cannot hold `total`.
 */
export function apportion(
  count: number,
  weights: readonly number[],
  limits: readonly number[],
): number[] {
  const shares = weights.map(() => 0);
  for (let given = 0; given < count; given += 1) {
    const next = nextStratum(weights, limits, shares);
    if (next < 0) {
      throw new RangeError(`apportion: ${count} items do not fit under the limits ${limits}`);
    }
    shares[next] = (shares[next] ?? 0) + 1;
  }
  return shares;
}

/** The candidates with a wanted label, smallest rank first, and the rank of each. */
function ranking<T>(
  selection: Selection,
  candidates: readonly Stratified<T>[],
  labels: ReadonlySet<string>,
): { items: Stratified<T>[]; rank: Map<string, string> } {
  const rank = new Map<string, string>();
  for (const { id, group, stratum } of candidates) {
    const bad = (what: string, value: unknown) =>
      new TypeError(`select: ${what} must be a nonblank string, got ${describeValue(value)}`);
    if (typeof id !== 'string' || id === '') throw bad('id', id);
    if (typeof group !== 'string' || group === '') throw bad(`the group of ${id}`, group);
    if (typeof stratum !== 'string' || stratum === '') throw bad(`the stratum of ${id}`, stratum);
    if (rank.has(id)) throw new TypeError(`select: the id ${describeValue(id)} is used twice`);
    rank.set(id, rankOf(selection, id));
  }
  const items = candidates
    .filter(({ label }) => labels.has(String(label)))
    .sort((a, b) => byText(rank.get(a.id) ?? '', rank.get(b.id) ?? ''));
  return { items, rank };
}

/** At most `cap` items of each group and label, the first by rank. */
function capped<T>(items: readonly Stratified<T>[], cap: number | undefined): Stratified<T>[] {
  if (cap === undefined) return [...items];
  const kept = new Map<string, number>();
  return items.filter(({ group, label }) => {
    const key = `${group}\u0000${String(label)}`;
    const count = kept.get(key) ?? 0;
    kept.set(key, count + 1);
    return count < cap;
  });
}

/** The items that `items` can give: each group counts up to `cap` of them. */
function capacity(items: readonly Stratified[], cap: number): number {
  const counts = new Map<string, number>();
  for (const { group } of items) counts.set(group, (counts.get(group) ?? 0) + 1);
  return total([...counts.values()].map((count) => Math.min(count, cap)));
}

/** What a pool can give under the caps, by stratum and label. */
interface Capacity {
  readonly strata: string[];
  /** The items of each label that each stratum can give. */
  readonly byLabel: Map<string, number[]>;
  /** The items that each stratum can give in all, with the cap per group over all labels. */
  readonly joint: number[];
}

function capacityOf(
  pool: readonly Stratified[],
  labels: readonly string[],
  rules: BalanceRules,
): Capacity {
  const strata = [...new Set(pool.map(({ stratum }) => stratum))].sort(byText);
  const groupCap = rules.capPerGroup ?? Number.POSITIVE_INFINITY;
  const labelCap = rules.capPerGroupAndLabel ?? groupCap;
  const inStratum = (stratum: string) => pool.filter((item) => item.stratum === stratum);
  const ofLabel = (stratum: string, label: string) =>
    inStratum(stratum).filter((item) => String(item.label) === label);
  return {
    strata,
    byLabel: new Map(
      labels.map((label) => [
        label,
        strata.map((stratum) => capacity(ofLabel(stratum, label), labelCap)),
      ]),
    ),
    joint: strata.map((stratum) => capacity(inStratum(stratum), groupCap)),
  };
}

/**
 * What each stratum can hold of the whole set: the least of what its groups can give under the cap
 * and of what each label can give there, scaled from the count of the label to the whole set.
 */
function roomOf(have: Capacity, wanted: ReadonlyMap<string, number>): number[] {
  const whole = total([...wanted.values()]);
  return have.strata.map((_, index) => {
    const fits = [...wanted].map(([label, count]) =>
      Math.floor(((have.byLabel.get(label)?.[index] ?? 0) * whole) / count),
    );
    return Math.min(have.joint[index] ?? 0, ...fits);
  });
}

/** The labels, the scarcest first: the fewest items that the strata give for each item wanted. */
function scarcestFirst(wanted: ReadonlyMap<string, number>, have: Capacity): string[] {
  const given = (label: string) => total(have.byLabel.get(label) ?? []);
  return [...wanted.keys()].sort(
    (a, b) => given(a) * (wanted.get(b) ?? 1) - given(b) * (wanted.get(a) ?? 1),
  );
}

interface Quotas {
  /** The labels, the scarcest first. */
  readonly order: string[];
  readonly strata: string[];
  /** The items to take of each label from each stratum, by the order of `strata`. */
  readonly take: Map<string, number[]>;
}

/**
 * The items of each label in each stratum. The scarcest label takes its items in proportion to
 * the room of the strata, and each other label copies that mix, so that no stratum separates one
 * label from another. A label takes no more than its stratum can give, and the labels together take
 * no more than the groups of the stratum can give.
 */
function quotas(
  pool: readonly Stratified[],
  wanted: ReadonlyMap<string, number>,
  rules: BalanceRules,
  where: string,
): Quotas {
  const have = capacityOf(pool, [...wanted.keys()], rules);
  const order = scarcestFirst(wanted, have);
  const take = new Map<string, number[]>();
  const used = have.strata.map(() => 0);
  let weights = roomOf(have, wanted);
  for (const label of order) {
    const count = wanted.get(label) ?? 0;
    const limits = have.strata.map((_, index) =>
      Math.min(
        have.byLabel.get(label)?.[index] ?? 0,
        (have.joint[index] ?? 0) - (used[index] ?? 0),
      ),
    );
    let shares: number[];
    try {
      shares = apportion(count, weights, limits);
    } catch (error) {
      throw new RangeError(
        `select: ${where} cannot take ${count} ${describeValue(label)} items: ${errorMessage(error)}`,
        { cause: error },
      );
    }
    take.set(label, shares);
    for (const [index, share] of shares.entries()) used[index] = (used[index] ?? 0) + share;
    if (take.size === 1) weights = shares;
  }
  return { order, strata: have.strata, take };
}

interface Kinds {
  /** Groups with an item of the first label and of another label. */
  readonly both: number;
  /** Groups with items of other labels only. */
  readonly onlyOthers: number;
  /** Groups with items of the first label only, the smallest rank first. */
  readonly onlyFirst: string[];
}

function kindsOf(
  pool: readonly Stratified[],
  stratum: string,
  first: string,
  rank: ReadonlyMap<string, string>,
): Kinds {
  const seen = new Map<string, { labels: Set<string>; best: string }>();
  for (const item of pool) {
    if (item.stratum !== stratum) continue;
    const entry = seen.get(item.group) ?? { labels: new Set<string>(), best: '\uffff' };
    entry.labels.add(String(item.label));
    const itemRank = rank.get(item.id) ?? '';
    if (String(item.label) === first && itemRank < entry.best) entry.best = itemRank;
    seen.set(item.group, entry);
  }
  let both = 0;
  let onlyOthers = 0;
  const firstOnly: { group: string; best: string }[] = [];
  for (const [group, { labels, best }] of seen) {
    const servesFirst = labels.has(first);
    if (servesFirst && labels.size > 1) both += 1;
    else if (servesFirst) firstOnly.push({ group, best });
    else onlyOthers += 1;
  }
  firstOnly.sort((a, b) => byText(a.best, b.best));
  return { both, onlyOthers, onlyFirst: firstOnly.map(({ group }) => group) };
}

/**
 * With a cap of one item for each group, the groups that the first label must take so that the other
 * labels can fill their counts. A group with items of the first label only is no use to another
 * label. The first label may take only the groups that the others can spare: the groups that serve
 * it and another label, less what the others still need after the groups that only they can use.
 * It takes the rest from the groups that only it can use, the smallest rank first, and the other
 * groups of its stratum by rank as usual: when the counts leave room, no group is forced.
 */
function urgentGroups(
  pool: readonly Stratified[],
  plan: Quotas,
  rank: ReadonlyMap<string, string>,
): Set<string> {
  const urgent = new Set<string>();
  const [first, ...others] = plan.order;
  if (first === undefined) return urgent;
  for (const [index, stratum] of plan.strata.entries()) {
    const { both, onlyOthers, onlyFirst } = kindsOf(pool, stratum, first, rank);
    const wantedByOthers = total(others.map((label) => plan.take.get(label)?.[index] ?? 0));
    const spare = both - Math.max(0, wantedByOthers - onlyOthers);
    const needed = Math.max(0, (plan.take.get(first)?.[index] ?? 0) - spare);
    for (const group of onlyFirst.slice(0, needed)) urgent.add(group);
  }
  return urgent;
}

/** The items taken so far, by group and by group and label. */
interface Usage {
  readonly byGroup: Map<string, number>;
  readonly byGroupAndLabel: Map<string, number>;
}

interface Caps {
  readonly group: number;
  readonly label: number;
}

/** The first `wanted` items by rank that the caps allow, the items of the `forced` groups first. */
function takeItems<T>(
  candidates: readonly Stratified<T>[],
  wanted: number,
  forced: ReadonlySet<string>,
  usage: Usage,
  caps: Caps,
  rank: ReadonlyMap<string, string>,
): Stratified<T>[] {
  const ordered = [...candidates].sort((a, b) => {
    if (forced.has(a.group) !== forced.has(b.group)) return forced.has(a.group) ? -1 : 1;
    return byText(rank.get(a.id) ?? '', rank.get(b.id) ?? '');
  });
  const taken: Stratified<T>[] = [];
  for (const item of ordered) {
    if (taken.length === wanted) break;
    const { group } = item;
    const key = `${group}\u0000${String(item.label)}`;
    const room =
      (usage.byGroup.get(group) ?? 0) < caps.group &&
      (usage.byGroupAndLabel.get(key) ?? 0) < caps.label;
    if (!room) continue;
    usage.byGroup.set(group, (usage.byGroup.get(group) ?? 0) + 1);
    usage.byGroupAndLabel.set(key, (usage.byGroupAndLabel.get(key) ?? 0) + 1);
    taken.push(item);
  }
  return taken;
}

const NO_GROUPS: ReadonlySet<string> = new Set();

function pickItems<T>(
  pool: readonly Stratified<T>[],
  plan: Quotas,
  rules: BalanceRules,
  rank: ReadonlyMap<string, string>,
  where: string,
): Stratified<T>[] {
  const group = rules.capPerGroup ?? Number.POSITIVE_INFINITY;
  const caps = { group, label: rules.capPerGroupAndLabel ?? group };
  const urgent = rules.capPerGroup === 1 ? urgentGroups(pool, plan, rank) : NO_GROUPS;
  const usage: Usage = { byGroup: new Map(), byGroupAndLabel: new Map() };
  const picked: Stratified<T>[] = [];
  for (const [position, label] of plan.order.entries()) {
    for (const [index, stratum] of plan.strata.entries()) {
      const wanted = plan.take.get(label)?.[index] ?? 0;
      const candidates = pool.filter(
        (item) => String(item.label) === label && item.stratum === stratum,
      );
      // The first label takes the groups that it must take before the others.
      const forced = position === 0 ? urgent : NO_GROUPS;
      const taken = takeItems(candidates, wanted, forced, usage, caps, rank);
      if (taken.length < wanted) {
        throw new RangeError(
          `select: ${where} needs ${wanted} ${describeValue(label)} items of the stratum ${describeValue(stratum)} and has ${taken.length}`,
        );
      }
      picked.push(...taken);
    }
  }
  return picked.sort((a, b) => byText(rank.get(a.id) ?? '', rank.get(b.id) ?? ''));
}

/**
 * Selects the cases of one recipe by the rules of "Conversion": it ranks the candidates, caps them
 * by group, gives each group to a split and takes the first items of each label by rank. The labels
 * of a split take the same mix of strata, and a cap per group over all labels (`capPerGroup`) fills
 * the scarcest label first. The result does not depend on the order of `candidates`. Throws when a
 * split cannot fill a count.
 */
export function selectBalanced<T>(
  selection: Selection,
  candidates: readonly Stratified<T>[],
  rules: BalanceRules,
): Record<Split, Stratified<T>[]> {
  checkSelection(selection);
  checkRules(rules);
  const wanted = (split: Split) =>
    new Map(Object.entries(rules.perLabel[split]).filter(([, count]) => count > 0));
  const labels = new Set([...wanted('development').keys(), ...wanted('holdout').keys()]);
  const { items, rank } = ranking(selection, candidates, labels);
  const kept = capped(items, rules.capPerGroupAndLabel ?? rules.capPerGroup);
  const assigned = splitGroups(selection, kept, {
    development: new Map(wanted('development')),
    holdout: new Map(wanted('holdout')),
  });
  const result: Record<Split, Stratified<T>[]> = { development: [], holdout: [] };
  for (const split of SPLITS) {
    const counts = wanted(split);
    if (counts.size === 0) continue;
    const pool = kept.filter(
      ({ group, label }) => assigned.get(group) === split && counts.has(String(label)),
    );
    const where = `${split} of ${selection.recipe}`;
    result[split] = pickItems(pool, quotas(pool, counts, rules, where), rules, rank, where);
  }
  return result;
}

// --- Rows --------------------------------------------------------------------------------------

/** The JSON of each nonblank line of a JSON Lines text. Only `\n`, `\r\n` and `\r` end a line. */
export function jsonLines(text: string, where: string): unknown[] {
  const rows: unknown[] = [];
  for (const [index, line] of text.split(/\r\n|\r|\n/).entries()) {
    if (/^[ \t]*$/.test(line)) continue;
    try {
      rows.push(JSON.parse(line));
    } catch (error) {
      throw new SyntaxError(`${where}: line ${index + 1} is no JSON`, { cause: error });
    }
  }
  return rows;
}

/** A row that is an object, or a message that names `where`. */
export function recordOf(value: unknown, where: string): Record<string, unknown> {
  if (!isPlainObject(value)) {
    throw new TypeError(`${where} must be an object, got ${describeValue(value)}`);
  }
  return value;
}

/** A field that is a string. */
export function stringAt(row: Record<string, unknown>, key: string, where: string): string {
  const value = row[key];
  if (typeof value !== 'string') {
    throw new TypeError(`${where}.${key} must be a string, got ${describeValue(value)}`);
  }
  return value;
}

/** A field that is a finite number. */
export function numberAt(row: Record<string, unknown>, key: string, where: string): number {
  const value = row[key];
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new TypeError(`${where}.${key} must be a finite number, got ${describeValue(value)}`);
  }
  return value;
}

/** A field that is an array. */
export function arrayAt(row: Record<string, unknown>, key: string, where: string): unknown[] {
  const value = row[key];
  if (!Array.isArray(value)) {
    throw new TypeError(`${where}.${key} must be an array, got ${describeValue(value)}`);
  }
  return value;
}

// --- Rubrics and text --------------------------------------------------------------------------

/** The rubric of the shipped fixture of a recipe, which the real fixtures test as it is. */
export async function shippedRubric(recipe: string): Promise<string> {
  const found = (await readFixtures()).find(({ fixture }) => fixture.id === recipe);
  if (found === undefined) throw new TypeError(`No shipped fixture for the recipe ${recipe}`);
  return found.fixture.rubric;
}

/** The text on one line, cut to `limit` characters with an ellipsis. */
export function clip(text: string, limit: number): string {
  const line = text.replace(/\s+/g, ' ').trim();
  return line.length <= limit ? line : `${line.slice(0, limit - 1).trimEnd()}…`;
}

/** The text as a repeat compares it: lowercase, with one space between words. */
export const textKey = (text: string): string => text.replace(/\s+/g, ' ').trim().toLowerCase();

/** The count of the items for each text that `key` gives them, in the order of those texts. */
export const countBy = <T>(items: readonly T[], key: (item: T) => string): Record<string, number> =>
  Object.fromEntries(
    [...new Set(items.map(key))]
      .sort()
      .map((name) => [name, items.filter((item) => key(item) === name).length]),
  );
