import type { Scorer } from '@trialkit/core';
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

export type StandardResult =
  | { readonly value: unknown; readonly issues?: undefined }
  | { readonly issues: readonly StandardIssue[] };

export interface StandardIssue {
  readonly message: string;
  readonly path?: readonly (PropertyKey | { readonly key: PropertyKey })[];
}

export interface SchemaOptions<O> {
  /** Name of the scorer. Default: `schema`. */
  name?: string;
  /** A schema from Zod, Valibot, ArkType or any other Standard Schema v1 library. */
  schema: StandardSchemaV1;
  /** Picks the value to validate. Default: the output itself. */
  output?: (output: O) => unknown;
}

const MAX_ISSUES = 5;

/**
 * Passes when the picked output satisfies the schema. The validator may be async. A validator that
 * throws ends the trial in `error`.
 */
export function schema<I = unknown, O = unknown, E = unknown>(
  options: SchemaOptions<O>,
): Scorer<I, O, E> {
  const { name = 'schema', schema: target, output } = options;
  const validator = target['~standard'];
  if (typeof validator?.validate !== 'function') {
    throw new TypeError(
      `${name}: schema must follow Standard Schema v1 (an object with a '~standard'.validate function)`,
    );
  }
  return {
    name,
    version: '1',
    async score({ output: raw }) {
      const result = await validator.validate(pickOutput(raw, output));
      if (result.issues === undefined) {
        return { value: 1, pass: true, reason: 'expected output to match the schema; it does' };
      }
      return {
        value: 0,
        pass: false,
        reason: `expected output to match the schema; ${describeIssues(result.issues)}`,
      };
    },
  };
}

function describeIssues(issues: readonly StandardIssue[]): string {
  const shown = issues.slice(0, MAX_ISSUES).map(describeIssue).join('; ');
  const count = issues.length === 1 ? '1 issue' : `${issues.length} issues`;
  const more = issues.length - MAX_ISSUES;
  return `${count}: ${shown}${more > 0 ? `; and ${more} more` : ''}`;
}

function describeIssue(issue: StandardIssue): string {
  const path = (issue.path ?? []).map((segment) =>
    String(typeof segment === 'object' ? segment.key : segment),
  );
  return path.length > 0 ? `${path.join('.')}: ${issue.message}` : issue.message;
}
