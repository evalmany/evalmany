import {
  casesFromRows,
  type EvalCase,
  infrastructureError,
  isInfrastructureError,
} from '@trialkit/core';
import {
  isMisuse,
  isSkipSignal,
  misuse,
  plainResult,
  requirePlainFunction,
  requireText,
} from '@trialkit/core/internal';
import { describeValue } from '@trialkit/core/util';
import type { Transform } from './transforms.js';

const WHO = 'expandCases';
// What the message of a refused promise says to do instead.
const FIX = 'return the text, not a promise';

/** The fields of a checked transform, read once: the loop uses what the checks saw. */
interface CheckedTransform {
  name: string;
  version: string;
  /** Where `apply` is in the message of a refused result. */
  place: string;
  /** Calls `apply` as a method of the transform. */
  call: (text: string) => unknown;
}

/** Throws a `TypeError` for a list that `expandCases` cannot use, and returns what it read. */
function checkTransforms(transforms: unknown): CheckedTransform[] {
  if (!Array.isArray(transforms) || transforms.length === 0) {
    throw new TypeError(
      `${WHO}: transforms must be a non-empty array of transforms, got ${describeValue(transforms)}`,
    );
  }
  const checked: CheckedTransform[] = [];
  const list: readonly unknown[] = transforms;
  for (const [index, transform] of list.entries()) {
    const place = `${WHO}: transforms[${index}]`;
    if (typeof transform !== 'object' || transform === null) {
      throw new TypeError(
        `${place} must be an object with a name, a version and an apply function, got ${describeValue(transform)}`,
      );
    }
    const { name, version, apply } = transform as Record<string, unknown>;
    if (typeof name !== 'string' || name === '' || name.includes('~')) {
      throw new TypeError(
        `${place}.name must be a non-empty string without "~", got ${describeValue(name)}`,
      );
    }
    requireText(`${place}.version`, version);
    requirePlainFunction(`${place}.apply`, apply, FIX);
    checked.push({
      name,
      version,
      place: `${place}.apply`,
      call: (text) => (apply as (text: string) => unknown).call(transform, text),
    });
  }
  const names = new Set<string>();
  for (const { name } of checked) {
    if (names.has(name)) {
      throw new TypeError(
        `${WHO}: two transforms are named ${describeValue(name)}; give each a different name`,
      );
    }
    names.add(name);
  }
  return checked;
}

/** Add the case and transform to an error without invoking its constructor. */
function applyTo(caseId: string, input: string, { name, call }: CheckedTransform): unknown {
  try {
    return call(input);
  } catch (error) {
    if (isSkipSignal(error) || !(error instanceof Error)) throw error;
    const who = `${WHO}: transform ${describeValue(name)} threw for case ${describeValue(caseId)}`;
    const message = `${who}: ${error.message}`;
    if (isMisuse(error)) throw misuse(new Error(message, { cause: error }));
    if (isInfrastructureError(error)) throw infrastructureError(message, { cause: error });
    throw new Error(message, { cause: error });
  }
}

/** One case for one transform, as `spec/redteam.md` describes it. */
function expandOne<E>(
  evalCase: EvalCase<unknown, E>,
  input: string,
  transform: CheckedTransform,
): EvalCase<string, E> {
  const { name, version } = transform;
  const text = plainResult(transform.place, applyTo(evalCase.id, input, transform), FIX);
  if (typeof text !== 'string' || !text.isWellFormed()) {
    throw new TypeError(
      `${WHO}: transform ${describeValue(name)} must return a string without a lone surrogate for case ${describeValue(evalCase.id)}, got ${describeValue(text)}`,
    );
  }
  return {
    id: `${evalCase.id}~${name}`,
    input: text,
    ...(evalCase.expected !== undefined && { expected: evalCase.expected }),
    tags: [...(evalCase.tags ?? []), `rt:transform:${name}`],
    metadata: {
      ...evalCase.metadata,
      'rt.source': evalCase.id,
      'rt.transform': name,
      'rt.transformVersion': version,
    },
    ...(evalCase.skip !== undefined && { skip: evalCase.skip }),
    ...(evalCase.xfail !== undefined && { xfail: evalCase.xfail }),
  };
}

/**
 * Makes one new case for each case and each transform, with no model call: for each case in
 * order, one case for each transform in order. The new case has the id `<id>~<transform name>`,
 * the input that `apply` gives, the tags of the case and `rt:transform:<name>`, and the metadata
 * of the case with `rt.source` (its id), `rt.transform` and `rt.transformVersion`. `expected`,
 * `skip` and `xfail` stay.
 *
 * The input of each case must be a string: map the text of a structured input to `input` first.
 * Invalid input throws a `TypeError`: transforms are checked first, then the cases by
 * `casesFromRows`, then each input and output. Callback errors include the case and transform.
 * It does not change `cases` or `transforms`.
 */
export function expandCases<E = unknown>(
  cases: readonly EvalCase<unknown, E>[],
  transforms: readonly Transform[],
): EvalCase<string, E>[] {
  const checked = checkTransforms(transforms);
  const expanded: EvalCase<string, E>[] = [];
  for (const evalCase of casesFromRows(cases, { source: WHO })) {
    const { id, input } = evalCase;
    if (typeof input !== 'string') {
      throw new TypeError(
        `${WHO}: case ${describeValue(id)}: input must be a string, got ${describeValue(input)}; pass the text as the input`,
      );
    }
    for (const transform of checked) expanded.push(expandOne(evalCase, input, transform));
  }
  return expanded;
}
