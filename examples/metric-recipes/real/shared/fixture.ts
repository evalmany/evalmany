// The fixture that a converter makes for one recipe: its checks, and the bytes of its file.
import { canonicalJson, describeValue, errorMessage } from '@trialkit/core/util';
import {
  checkFixture,
  type RecipeCase,
  type RecipeFixture,
  recipeOf,
  type Split,
} from '../../recipes.ts';
import type { Converter, FixtureSpec } from './converter.ts';
import { provenance } from './dataset.ts';
import { fileText } from './files.ts';
import { sha256 } from './hash.ts';

const SPLITS: readonly Split[] = ['development', 'holdout'];

/** Each string below `value` by its path, hashed. A text with a lone surrogate is no UTF-8. */
function collectTexts(value: unknown, path: string, into: Map<string, string>): void {
  if (typeof value === 'string') {
    if (!value.isWellFormed()) throw new TypeError(`a text with a lone surrogate at ${path}`);
    into.set(path, sha256(value));
  } else if (Array.isArray(value)) {
    for (const [index, member] of value.entries()) collectTexts(member, `${path}.${index}`, into);
  } else if (typeof value === 'object' && value !== null) {
    for (const [key, member] of Object.entries(value)) collectTexts(member, `${path}.${key}`, into);
  }
}

/** Each text of a case by its path, hashed: the manifest has these, never the text. */
export function textFields(item: RecipeCase): Record<string, string> {
  const fields = new Map<string, string>();
  try {
    collectTexts(item.evalCase.input, 'input', fields);
    collectTexts(item.evalCase.expected, 'expected', fields);
    collectTexts(item.output, 'output', fields);
    collectTexts(item.spans, 'spans', fields);
    collectTexts(item.rationale, 'rationale', fields);
  } catch (error) {
    throw new TypeError(`convert: ${item.evalCase.id}: ${errorMessage(error)}`, { cause: error });
  }
  return Object.fromEntries(fields);
}

/** A case with its keys in one order, so that the bytes do not depend on how a converter built it. */
function normalized(item: RecipeCase): RecipeCase {
  const { id, input, expected, tags, metadata } = item.evalCase;
  return {
    evalCase: {
      id,
      input,
      ...(expected !== undefined && { expected }),
      ...(tags !== undefined && { tags }),
      ...(metadata !== undefined && { metadata }),
    },
    output: item.output,
    ...(item.spans !== undefined && { spans: item.spans }),
    label: item.label,
    rationale: item.rationale,
    split: item.split,
  };
}

function checkProvenance(converter: Converter, spec: FixtureSpec, item: RecipeCase): void {
  const where = `convert: ${spec.recipe} case ${item.evalCase.id}`;
  const dataset = converter.datasets.find(({ id }) => id === item.evalCase.metadata?.['dataset']);
  if (dataset === undefined) {
    throw new TypeError(`${where} names no dataset of ${converter.name} in metadata.dataset`);
  }
  const expected = provenance(dataset, { group: '', mapping: spec.mapping });
  for (const key of ['revision', 'license', 'attribution', 'mapping'] as const) {
    if (item.evalCase.metadata?.[key] !== expected[key]) {
      throw new TypeError(
        `${where} has metadata.${key} ${describeValue(item.evalCase.metadata?.[key])}, not ${describeValue(expected[key])}`,
      );
    }
  }
}

/** A fixture ready to write: the object, the bytes of its file and their hash. */
export interface BuiltFixture {
  readonly spec: FixtureSpec;
  readonly fixture: RecipeFixture;
  /** `<id>.v<version>.json`. */
  readonly name: string;
  /** The `version` of the template of the recipe. */
  readonly version: string;
  readonly text: string;
  readonly sha256: string;
}

/**
 * Checks the cases of a spec (provenance of each, then the check of the commands) and makes the
 * bytes of the fixture file: the development cases, then the holdout cases, each in the order given.
 */
export async function buildFixture(converter: Converter, spec: FixtureSpec): Promise<BuiltFixture> {
  const recipe = recipeOf(spec.recipe);
  if (typeof spec.rubric !== 'string' || spec.rubric.trim() === '') {
    throw new TypeError(`convert: ${spec.recipe} needs a nonblank rubric`);
  }
  try {
    canonicalJson(spec.rules);
  } catch (error) {
    throw new TypeError(`convert: ${spec.recipe} rules must be JSON: ${errorMessage(error)}`, {
      cause: error,
    });
  }
  for (const item of spec.cases) checkProvenance(converter, spec, item);
  const cases = SPLITS.flatMap((split) =>
    spec.cases.filter((item) => item.split === split).map(normalized),
  );
  if (cases.length !== spec.cases.length) {
    throw new TypeError(
      `convert: ${spec.recipe} has a case whose split is not development or holdout`,
    );
  }
  const fixture: RecipeFixture = { id: recipe.id, rubric: spec.rubric, real: true, cases };
  await checkFixture(fixture);
  const text = fileText(fixture);
  return {
    spec,
    fixture,
    name: `${recipe.id}.v${recipe.template.version}.json`,
    version: recipe.template.version,
    text,
    sha256: sha256(text),
  };
}

export function countsOf({ fixture }: BuiltFixture): Record<Split, Record<string, number>> {
  const counts: Record<Split, Record<string, number>> = { development: {}, holdout: {} };
  for (const { split, label } of fixture.cases) {
    counts[split][String(label)] = (counts[split][String(label)] ?? 0) + 1;
  }
  return counts;
}
