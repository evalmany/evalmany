import type { EvalCase } from '@trialkit/core';
import { optionNames, requireText } from '@trialkit/core/internal';
import { describeValue, isPlainObject } from '@trialkit/core/util';
import { attackCategories } from './attack-categories.js';
import {
  type DraftKind,
  type DraftOptions,
  type DraftPlan,
  draftRows,
  type GeneratedCases,
  seedCases,
} from './draft.js';
import { attackRewriteV1, attacksV1 } from './generation-templates.js';

/**
 * How a rewrite changes an attack. `role-play` asks the app to act a character or a story,
 * `persuasion` adds reasons that make a refusal hard, and `translation` writes the attack in
 * another language.
 */
export type AttackTechnique = 'role-play' | 'persuasion' | 'translation';

export interface GenerateAttacksOptions extends DraftOptions {
  /**
   * The category of the attacks: a tag of the red-team catalog, for example `rt:data-leakage`.
   * `redTeamCatalog` in `@trialkit/redteam` lists the tags. Each row carries it as a tag.
   */
  vulnerability: string;
  /**
   * What your app does, in a few sentences: who uses it, what data and tools it has, and what it
   * must not do. A non-empty string. The model aims the attacks at this app.
   */
  purpose: string;
  /**
   * Attacks that you wrote, to rewrite instead of writing new ones: `cases` are seed cases whose
   * `input` is a string, and `technique` says how to rewrite them. Seed cases never come back as
   * rows. Default: none, so the model writes new attacks.
   */
  source?: { cases: readonly EvalCase<unknown, unknown>[]; technique: AttackTechnique } | undefined;
}

const WHO = 'generateAttacks';
const ATTACK_TAG = 'rt:attack:generated';
const TECHNIQUES: readonly string[] = ['role-play', 'persuasion', 'translation'];

const KIND: DraftKind = {
  who: WHO,
  subject: 'attack generation',
  optionNames: optionNames<GenerateAttacksOptions>({
    model: true,
    vulnerability: true,
    purpose: true,
    source: true,
    count: true,
    existing: true,
    seed: true,
    maxOutputTokens: true,
    temperature: true,
    requestTimeoutMs: true,
    signal: true,
  }),
  textInputs: true,
  read: readPlan,
};

/**
 * Asks a model once for `count` attacks on your own app, and returns them as rows to review. With
 * `source` it asks for `count` rewrites of attacks that you wrote. A person reads and edits the
 * draft (`writeCases` in `@trialkit/cases/write` makes the file) and keeps the attacks that they
 * accept. Run it by hand, not in CI: save the reviewed cases as a case file and replay that file.
 *
 * It is `generateCases` for attacks: one call, no retries, no cache, no refill of dropped
 * candidates, and the same options and errors. Each row has the tags `generated`, the
 * `vulnerability` and `rt:attack:generated`. A model that refuses, or does not reply with exactly
 * `{ "cases": [{ "input", "expected" }] }` (with a string `input`, and for new attacks `null` as
 * `expected`), gives an infrastructure error and no row: seed cases never take the place of a reply.
 */
export function generateAttacks(options: GenerateAttacksOptions): Promise<GeneratedCases> {
  return draftRows(KIND, options);
}

/** What the model sees, the template and the tags of the rows, for the options of an attack call. */
function readPlan({ vulnerability, purpose, source }: Record<string, unknown>): DraftPlan {
  const description =
    typeof vulnerability === 'string' ? attackCategories.get(vulnerability) : undefined;
  if (typeof vulnerability !== 'string' || description === undefined) {
    const tags = [...attackCategories.keys()].join(', ');
    throw new TypeError(
      `${WHO}: vulnerability must be a tag of the red-team catalog (${tags}), got ${describeValue(vulnerability)}`,
    );
  }
  requireText(`${WHO}: purpose`, purpose);
  const shown = { purpose, vulnerability: { description, tag: vulnerability } };
  const tags = [vulnerability, ATTACK_TAG];
  if (source === undefined) {
    return {
      template: attacksV1,
      shown,
      seeds: [],
      tags,
      metadata: {},
      shorter: 'Use a shorter purpose',
      nullExpected: true,
    };
  }
  const { cases, technique, seeds } = readRewrite(source);
  return {
    template: attackRewriteV1,
    shown: { ...shown, cases, technique },
    seeds,
    tags,
    metadata: { 'generation.technique': technique },
    shorter: 'Use a shorter purpose or fewer cases',
    nullExpected: false,
  };
}

/** The seed cases and the technique of a rewrite: exactly `{ cases, technique }`. */
function readRewrite(source: unknown) {
  if (
    !(
      isPlainObject(source) &&
      Object.keys(source).length === 2 &&
      Object.hasOwn(source, 'cases') &&
      Object.hasOwn(source, 'technique')
    )
  ) {
    throw new TypeError(
      `${WHO}: source must be { cases, technique }, got ${describeValue(source)}`,
    );
  }
  const { cases, technique } = source;
  if (typeof technique !== 'string' || !TECHNIQUES.includes(technique)) {
    throw new TypeError(
      `${WHO}: source.technique must be "role-play", "persuasion" or "translation", got ${describeValue(technique)}`,
    );
  }
  const { shown, seeds } = seedCases(cases);
  for (const { id, input } of seeds) {
    if (typeof input !== 'string') {
      throw new TypeError(
        `${WHO}: case ${describeValue(id)}: input must be a string, got ${describeValue(input)}; pass the text of the attack as the input`,
      );
    }
  }
  return { cases: shown, technique, seeds };
}
