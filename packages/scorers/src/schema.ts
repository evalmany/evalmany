import type { Scorer } from '@trialkit/core';
import { optionNames, rejectUnknownKeys } from '@trialkit/core/internal';
import { describeValue, misuseError } from '@trialkit/core/util';
import { pickOutput } from './common.js';

/**
 * The part of the Standard Schema v1 interface that trialkit uses (https://standardschema.dev).
 * Zod, Valibot and ArkType implement it, so trialkit does not import any of them.
 */
export interface StandardSchemaV1 {
  readonly '~standard': {
    validate(value: unknown): StandardResult | Promise<StandardResult>;
  };
}

type StandardResult =
  | { readonly value: unknown; readonly issues?: null | undefined }
  | { readonly issues: readonly StandardIssue[] };

interface StandardIssue {
  readonly message: string;
  readonly path?: readonly (PropertyKey | { readonly key: PropertyKey })[];
}

export interface SchemaOptions<O> {
  /** Name of the scorer. Default: `schema`. */
  name?: string | undefined;
  /** A schema from Zod, Valibot, ArkType or any other Standard Schema v1 library. */
  schema: StandardSchemaV1;
  /** Picks the value to validate. Default: the output itself. */
  output?: ((output: O) => unknown) | undefined;
}

const OPTIONS = optionNames<SchemaOptions<unknown>>({ name: true, schema: true, output: true });

const MAX_ISSUES = 5;

/**
 * Passes when the picked output satisfies the schema. The validator may be async. The scorer does
 * not catch what a validator throws: core sorts it as it does for any scorer. A plain error is a
 * score that does not pass, with the message as the reason. An error about infrastructure ends the
 * trial in `error`, and so does a result that is not a Standard Schema result (see below).
 */
export function schema<O = unknown>(options: SchemaOptions<O>): Scorer<unknown, O, unknown> {
  rejectUnknownKeys('schema', options, OPTIONS);
  const { name = 'schema', schema: target, output } = options;
  // A JavaScript caller can pass no schema: the message below names the option.
  const validator = target?.['~standard'];
  if (typeof validator?.validate !== 'function') {
    throw new TypeError(
      `${name}: schema must follow Standard Schema v1 (an object with a '~standard'.validate function)`,
    );
  }
  return {
    name,
    version: '2',
    async score({ output: raw }) {
      const result = await validator.validate(pickOutput(raw, output));
      const issues = validatorIssues(name, result);
      if (issues === undefined) {
        return { value: 1, pass: true, reason: 'expected output to match the schema; it does' };
      }
      return {
        value: 0,
        pass: false,
        reason: `expected output to match the schema; ${describeIssues(issues)}`,
      };
    },
  };
}

/**
 * The issues of a failed validation, or `undefined` for a success. Standard Schema describes a
 * result by its shape, not by its prototype: ArkType returns an array that is its own `issues`.
 * So the scorer reads properties and getters, and it does not ask for a plain object. A result
 * needs an `issues` property or a `value` property. When `issues` is not null, it is an array of
 * objects that have a string `message`. Any other result is misuse: the validator is wrong.
 */
function validatorIssues(name: string, result: unknown): readonly StandardIssue[] | undefined {
  if (typeof result === 'object' && result !== null) {
    if ('issues' in result) {
      const { issues } = result;
      if (issues == null) return undefined;
      // A copy: a subclass of `Array` gives its own constructor to `map` and `slice`.
      if (Array.isArray(issues) && issues.every(isIssue)) return Array.from(issues);
    } else if ('value' in result) {
      return undefined;
    }
  }
  throw misuseError(
    `${name}: validator returned ${describeValue(result)}; expected an object with issues or a value`,
  );
}

function isIssue(issue: unknown): issue is StandardIssue {
  if (typeof issue !== 'object' || issue === null || !('message' in issue)) return false;
  if (typeof issue.message !== 'string') return false;
  if (!('path' in issue) || issue.path == null) return true;
  return Array.isArray(issue.path) && issue.path.every(isPathSegment);
}

function isPathSegment(segment: unknown): boolean {
  const key =
    typeof segment === 'object' && segment !== null && 'key' in segment ? segment.key : segment;
  return typeof key === 'string' || typeof key === 'number' || typeof key === 'symbol';
}

function describeIssues(issues: readonly StandardIssue[]): string {
  const shown = issues.slice(0, MAX_ISSUES).map(describeIssue).join('; ');
  const count = issues.length === 1 ? '1 issue' : `${issues.length} issues`;
  const more = issues.length - MAX_ISSUES;
  return `${count}: ${shown}${more > 0 ? `; and ${more} more` : ''}`;
}

function describeIssue(issue: StandardIssue): string {
  // `Array.from`, not `map`: the path may be an array subclass, and `map` would build the result
  // with its constructor (ArkType's path fills itself from the constructor arguments).
  const path = Array.from(issue.path ?? [], (segment) =>
    String(typeof segment === 'object' ? segment.key : segment),
  );
  return path.length > 0 ? `${path.join('.')}: ${issue.message}` : issue.message;
}
