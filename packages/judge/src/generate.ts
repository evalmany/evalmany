import type { EvalCase } from '@evalmany/core';
import { optionNames, requireText } from '@evalmany/core/internal';
import { describeValue, isPlainObject } from '@evalmany/core/util';
import {
  type DraftKind,
  type DraftOptions,
  draftRows,
  type GeneratedCases,
  type Row,
  seedCases,
} from './draft.js';
import { casesV1 } from './generation-templates.js';
import { fieldsProblem } from './reply.js';

// The generators take and return these types of core, which is a peer. The re-export lets an app
// that does not list core name them, for example in the declaration of a function that returns the
// rows (otherwise TS2883).
export type { EvalCase, Metadata, TokenUsage } from '@evalmany/core';
export { type AttackTechnique, type GenerateAttacksOptions, generateAttacks } from './attacks.js';
export type { GeneratedCases } from './draft.js';
export {
  type GeneratedLabels,
  type GenerateLabelsOptions,
  generateLabels,
  type LabelSuggestion,
} from './labels-generation.js';

/** A text that the model bases cases on. */
export interface SourceDocument {
  /** A non-empty string, unique in the source. The model sees it. */
  id: string;
  /** A non-empty string. */
  text: string;
}

/**
 * What the model bases the cases on: exactly one of these. The model sees only the `input` and the
 * `expected` value of each seed case, the id and the text of each document, or the description.
 */
export type CaseSource =
  | { cases: readonly EvalCase<unknown, unknown>[]; documents?: never; description?: never }
  | { documents: readonly SourceDocument[]; cases?: never; description?: never }
  | { description: string; cases?: never; documents?: never };

export interface GenerateCasesOptions extends DraftOptions {
  /**
   * `{ cases }` (seed cases to imitate), `{ documents }` (texts that the cases are about) or
   * `{ description }` (what the cases look like, also the form of `input` and `expected`). Each is
   * non-empty. Seed cases never come back as rows.
   */
  source: CaseSource;
}

const WHO = 'generateCases';

const KIND: DraftKind = {
  who: WHO,
  subject: 'case generation',
  optionNames: optionNames<GenerateCasesOptions>({
    model: true,
    source: true,
    count: true,
    existing: true,
    seed: true,
    maxOutputTokens: true,
    temperature: true,
    requestTimeoutMs: true,
    signal: true,
  }),
  textInputs: false,
  read: ({ source }) => ({
    template: casesV1,
    ...readSource(source),
    tags: [],
    metadata: {},
    shorter: 'Use a shorter source',
    nullExpected: false,
  }),
};

/**
 * Asks a model once for `count` new cases, and returns them as rows to review. A person reads and
 * edits the draft (`writeCases` in `@evalmany/cases/write` makes the file), then copies the cases
 * that they approve into the dataset. The references that the model writes are not ground truth.
 *
 * It calls `model.generate` once: no retries, no cache, no refill of dropped candidates. Options
 * that are not valid throw a `TypeError` or a `RangeError` before the call. A call that fails, a
 * reply that is not exactly `{ "cases": [{ "input", "expected" }] }` with `count` valid cases, and a
 * reply without a new case throw an infrastructure error (see `infrastructureError`), and no case
 * is returned. Failed calls can still cost money; `maxOutputTokens` and `requestTimeoutMs` are not
 * a hard limit on cost.
 */
export function generateCases(options: GenerateCasesOptions): Promise<GeneratedCases> {
  return draftRows(KIND, options);
}

/** The exactly one of `cases`, `documents` and `description`, as the model sees it. */
function readSource(source: unknown): { shown: Record<string, unknown>; seeds: Row[] } {
  if (isPlainObject(source) && Object.keys(source).length === 1) {
    const { cases, documents, description } = source;
    if (Object.hasOwn(source, 'cases')) {
      const { shown, seeds } = seedCases(cases);
      return { shown: { cases: shown }, seeds };
    }
    if (Object.hasOwn(source, 'documents')) {
      return { shown: { documents: readDocuments(documents) }, seeds: [] };
    }
    if (Object.hasOwn(source, 'description')) {
      requireText(`${WHO}: source.description`, description);
      return { shown: { description }, seeds: [] };
    }
  }
  throw new TypeError(
    `${WHO}: source must have exactly one of "cases", "documents" or "description", got ${describeValue(source)}`,
  );
}

function readDocuments(documents: unknown): SourceDocument[] {
  if (!(Array.isArray(documents) && documents.length > 0)) {
    throw new TypeError(
      `${WHO}: source.documents must be a non-empty array of { id, text }, got ${describeValue(documents)}`,
    );
  }
  const ids = new Set<string>();
  return documents.map((document: unknown, index) => {
    const path = `source.documents[${index}]`;
    if (!isPlainObject(document)) {
      throw new TypeError(`${WHO}: ${path} must be an object, got ${describeValue(document)}`);
    }
    const problem = fieldsProblem(document, ['id', 'text']);
    if (problem !== undefined) throw new TypeError(`${WHO}: ${path}: ${problem}`);
    const { id, text } = document;
    requireText(`${WHO}: ${path}.id`, id);
    requireText(`${WHO}: ${path}.text`, text);
    if (ids.has(id)) throw new TypeError(`${WHO}: two documents have the id ${describeValue(id)}`);
    ids.add(id);
    return { id, text };
  });
}
