// Helpers of the tests: the shared fixtures of `spec/`, a fake model and the shared mutation table.
import { readFileSync } from 'node:fs';
import {
  fromFunction,
  type ModelClient,
  type ModelReply,
  type ModelRequest,
  wilson,
} from '@evalmany/core';
import { isPlainObject } from '@evalmany/core/util';
import {
  type Recipe,
  type RecipeCase,
  type RecipeFixture,
  recipeOf,
  type Split,
} from '../recipes.ts';

export function readSpec<T>(name: string): T {
  const url = new URL(`../../../spec/fixtures/${name}`, import.meta.url);
  return JSON.parse(readFileSync(url, 'utf8')) as T;
}

/** A stored label and the verdict of the judge on one case. */
export interface Pair {
  label: boolean | string;
  verdict: boolean | string;
}

/**
 * `kappa` and its interval as the calibration report of `spec/calibration.md` defines them, from
 * the stored labels and the verdicts alone. This is Cohen's form, not the form of the code that it
 * checks: with the observed agreement p = T / n and the agreement by chance e, the sum over the
 * labels of (share of the cases that the human gave the label) × (share that the judge gave it),
 * kappa is (p - e) / (1 - e). Each end of the Wilson interval of T / n goes through the same map,
 * the lower end cut at -1. The interval is `{ low: -1, high: 1 }` where kappa is undefined.
 */
export function kappaStats(pairs: readonly Pair[]) {
  const n = pairs.length;
  const agreed = pairs.filter(({ label, verdict }) => label === verdict).length;
  const shareOf = (side: keyof Pair, text: string) =>
    pairs.filter((pair) => String(pair[side]) === text).length / n;
  const labels = new Set(pairs.map(({ label }) => String(label)));
  let chance = 0;
  for (const text of labels) chance += shareOf('label', text) * shareOf('verdict', text);
  const map = (agreement: number) => (agreement - chance) / (1 - chance);
  const kappa = map(agreed / n);
  const { low, high } = wilson(agreed, n);
  const interval = Number.isNaN(kappa)
    ? { low: -1, high: 1 }
    : { low: Math.max(-1, map(low)), high: map(high) };
  return { kappa, interval };
}

/**
 * The exact two-sided p of McNemar's test on two judges that agree with the labels on the same
 * cases: of the cases that only one of them got right, each side takes half under the null, so p
 * is twice the lower binomial tail of the smaller count, at most 1.
 */
export function mcnemar(onlyFirst: number, onlySecond: number): number {
  const n = onlyFirst + onlySecond;
  if (n === 0) return 1;
  let term = 1;
  let tail = 0;
  for (let at = 0; at <= Math.min(onlyFirst, onlySecond); at += 1) {
    if (at > 0) term = (term * (n - at + 1)) / at;
    tail += term;
  }
  return Math.min(1, (2 * tail) / 2 ** n);
}

/** Values that are no object, as the input of a case. Every recipe refuses each of them. */
export const NON_OBJECTS: unknown[] = [null, ['not', 'an', 'object'], 'text', 7];

/** A reply as a test writes it: the text alone, or some parts of a `ModelReply`. */
export type Reply = string | Partial<ModelReply>;

export interface FakeModel extends ModelClient {
  /** Every request, in call order. */
  requests: ModelRequest[];
  /** The user prompt of the first request. */
  userPrompt(): string;
}

/** A model that answers from a script: the n-th reply for the n-th call, or what a function returns. */
export function fakeModel(
  script: Reply[] | ((request: ModelRequest) => Reply | Promise<Reply>),
  id = 'fake:judge',
): FakeModel {
  const requests: ModelRequest[] = [];
  const client = fromFunction(id, async (request) => {
    requests.push(request);
    const reply = Array.isArray(script) ? script[requests.length - 1] : await script(request);
    if (reply === undefined) throw new Error('the fake model has no reply for this call');
    return typeof reply === 'string'
      ? { text: reply, model: 'fake-model-1' }
      : { text: '', model: 'fake-model-1', ...reply };
  });
  return Object.assign(client, {
    requests,
    userPrompt: () => {
      const found = requests[0]?.messages.find(({ role }) => role === 'user');
      if (!found) throw new Error('the fake model got no user message');
      return found.content;
    },
  });
}

/** The reply of a judge that the human label `label` agrees with: a pass flag or a class label. */
export function replyFor(label: boolean | string): Partial<ModelReply> {
  return {
    json:
      typeof label === 'boolean'
        ? { reason: 'Recorded evidence.', pass: label }
        : { reason: 'Recorded evidence.', label },
    usage: { inputTokens: 3, outputTokens: 2, cost: 0.25 },
  };
}

/** The replies of the pairwise judge that give each side: the baseline is response A first. */
const SIDE_REPLIES: Record<string, readonly [string, string]> = {
  candidate: ['B', 'A'],
  baseline: ['A', 'B'],
  tie: ['tie', 'tie'],
};

/** The replies, in call order, of a judge of `recipe` that agrees with the human label `label`. */
export function repliesFor(recipe: Recipe, label: boolean | string): Partial<ModelReply>[] {
  if (recipe.calls === 1) return [replyFor(label)];
  const sides = SIDE_REPLIES[String(label)];
  if (sides === undefined) throw new Error(`no replies for the side ${String(label)}`);
  return sides.map(replyFor);
}

/** The labels of a fixture as `spec/fixtures/metric-recipes/expected.json` writes them. */
export function labelDigest(fixture: RecipeFixture): string {
  const labels = recipeOf(fixture.id).labels;
  return fixture.cases
    .map(({ label }) => {
      if (typeof label === 'string') return String(labels.indexOf(label));
      return label ? 'T' : 'F';
    })
    .join('');
}

// --- The mutation table ---------------------------------------------------------------------------

type Step = string | number | Record<string, string>;

interface Edit {
  path: Step[];
  set?: unknown;
  delete?: true;
  append?: unknown;
  duplicate?: true;
}

export interface MutationRow {
  why: string;
  recipes: string[];
  split?: Split;
  index?: number;
  edits: Edit[];
  error: string | null;
  notSent?: string;
}

export const mutationRows = readSpec<{ rows: MutationRow[] }>('metric-recipes/mutations.json').rows;

/** A copy of the fixture with the edits of the row applied to the case that the row selects. */
export function mutate(fixture: RecipeFixture, row: MutationRow): RecipeFixture {
  const copy = structuredClone(fixture);
  const item = copy.cases.filter((candidate) => candidate.split === (row.split ?? 'development'))[
    row.index ?? 0
  ];
  if (item === undefined) throw new Error(`${row.why}: no such case`);
  for (const edit of row.edits) applyEdit(item, edit);
  return copy;
}

function matches(element: unknown, selector: Record<string, string>, item: RecipeCase): boolean {
  if (!isPlainObject(element)) return false;
  return Object.entries(selector).every(
    ([field, value]) =>
      element[field] === (value === '@target' ? item.evalCase.input.targetTurnId : value),
  );
}

function step(node: unknown, key: Step, item: RecipeCase): unknown {
  if (typeof key === 'string') return isPlainObject(node) ? node[key] : undefined;
  if (!Array.isArray(node)) return undefined;
  return typeof key === 'number'
    ? node.at(key)
    : node.find((element) => matches(element, key, item));
}

function indexIn(array: unknown[], key: Step, item: RecipeCase): number {
  if (typeof key === 'number') return key < 0 ? array.length + key : key;
  if (typeof key === 'string') throw new Error('an array needs an index or a selector');
  return array.findIndex((element) => matches(element, key, item));
}

/** `{ repeat, times }` anywhere in a value becomes the repeated text. */
function expand(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(expand);
  if (!isPlainObject(value)) return value;
  const { repeat, times } = value;
  if (typeof repeat === 'string' && typeof times === 'number' && Object.keys(value).length === 2) {
    return repeat.repeat(times);
  }
  return Object.fromEntries(Object.entries(value).map(([key, member]) => [key, expand(member)]));
}

function applyEdit(item: RecipeCase, edit: Edit): void {
  const last = edit.path.at(-1) as Step;
  const parent = edit.path.slice(0, -1).reduce<unknown>((node, key) => step(node, key, item), item);
  if (edit.delete) deleteAt(parent, last, item);
  else if (Array.isArray(parent)) editElement(parent, last, edit, item);
  else if (isPlainObject(parent) && typeof last === 'string') editMember(parent, last, edit);
  else throw new Error(`no place for ${JSON.stringify(edit.path)}`);
}

function deleteAt(parent: unknown, key: Step, item: RecipeCase): void {
  if (isPlainObject(parent) && typeof key === 'string') {
    delete parent[key];
  } else if (Array.isArray(parent)) {
    const index = indexIn(parent, key, item);
    if (index >= 0) parent.splice(index, 1);
  }
}

function editElement(array: unknown[], key: Step, edit: Edit, item: RecipeCase): void {
  const index = indexIn(array, key, item);
  if (index < 0) throw new Error(`no element for ${JSON.stringify(key)}`);
  if (edit.duplicate) array.push(structuredClone(array[index]));
  else array[index] = expand(edit.set);
}

function editMember(object: Record<string, unknown>, key: string, edit: Edit): void {
  if ('append' in edit) (object[key] as unknown[]).push(expand(edit.append));
  else object[key] = expand(edit.set);
}

// --- Real fixtures of invented text -----------------------------------------------------------

/** What `realFixture` builds. */
export interface RealOptions {
  /** Cases in each split. Default: 30. */
  perSplit?: number;
  /** The label of the case at `index` of a split. Default: the labels of the recipe in turn. */
  label?: (index: number) => boolean | string;
}

/** The provenance that each case of a real fixture carries. */
export const PROVENANCE = {
  dataset: 'example-set',
  revision: '0123456789abcdef0123456789abcdef01234567',
  license: 'MIT',
  attribution: 'Example Authors, MIT license',
  mapping: 'example-mapping@1',
} as const;

/**
 * A real fixture of invented text for a recipe whose evidence is a question, passages and an
 * answer: two splits of the same size, each case in a group of its own, labels in turn.
 */
export function realFixture(id: string, options: RealOptions = {}): RecipeFixture {
  const { perSplit = 30 } = options;
  const recipe = recipeOf(id);
  const labels: (boolean | string)[] =
    recipe.labels.length === 0 ? [true, false] : [...recipe.labels];
  const label =
    options.label ?? ((index: number) => labels[index % labels.length] as boolean | string);
  const cases = (['development', 'holdout'] as const).flatMap((split) =>
    Array.from(
      { length: perSplit },
      (_, index): RecipeCase => ({
        evalCase: {
          id: `${id}-${split}-${index}`,
          input: { question: `Question ${split} ${index}?` },
          metadata: { ...PROVENANCE, group: `source-${split}-${index}` },
        },
        output: { answer: `Answer ${index}.`, retrievedContexts: [`Passage ${split} ${index}.`] },
        label: label(index),
        rationale: 'Invented for a test.',
        split,
      }),
    ),
  );
  return { id, rubric: 'Judge the answer against the sources.', real: true, cases };
}
