import { isInfrastructureError, type Scorer } from '@trialkit/core';
import { optionNames, rejectUnknownKeys } from '@trialkit/core/internal';
import { misuseError } from '@trialkit/core/util';
import { checkName, isArrayLength, pickOutput } from './common.js';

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
  checkName('schema', name);
  // A JavaScript caller can pass no schema: the message below names the option.
  const validator = target?.['~standard'];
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
      const summary = validatorSummary(name, result);
      if (summary === undefined) {
        return { value: 1, pass: true, reason: 'expected output to match the schema; it does' };
      }
      return {
        value: 0,
        pass: false,
        reason: `expected output to match the schema; ${summary}`,
      };
    },
  };
}

const INVALID = Symbol('invalid schema result');
const REQUIRED = {
  result: 'an object with issues or a value',
  issues: 'an array or null',
  issue: 'an object with a string message',
  path: 'an array or null',
  segment: 'a property key or an object with a key',
};

interface Location {
  field: keyof typeof REQUIRED;
  issue: number;
  segment: number;
}

/** Check all slots and retain only the reasons that will be displayed. */
function validatorSummary(name: string, result: unknown): string | undefined {
  const location: Location = { field: 'result', issue: 0, segment: 0 };
  try {
    return summarizeResult(result, location);
  } catch (error) {
    if (isInfrastructureError(error)) throw error;
    const { field, issue, segment } = location;
    const where =
      field === 'result' || field === 'issues'
        ? field
        : `issues[${issue}]${field === 'issue' ? '' : '.path'}${field === 'segment' ? `[${segment}]` : ''}`;
    const message = `${name}: validator returned invalid ${where}; expected ${REQUIRED[field]}`;
    throw misuseError(message, error === INVALID ? undefined : { cause: error });
  }
}

function summarizeResult(result: unknown, location: Location): string | undefined {
  if (typeof result !== 'object' || result === null) throw INVALID;
  if (!('issues' in result)) {
    if ('value' in result) return undefined;
    throw INVALID;
  }
  location.field = 'issues';
  const { issues } = result;
  if (issues == null) return undefined;
  if (!Array.isArray(issues)) throw INVALID;
  const count: unknown = issues.length;
  if (!isArrayLength(count)) throw INVALID;
  const shown: string[] = [];
  for (let index = 0; index < count; index++) {
    const reason = issueReason(issues, index, location);
    if (reason !== undefined) shown.push(reason);
  }
  const more = count - MAX_ISSUES;
  return `${count} ${count === 1 ? 'issue' : 'issues'}: ${shown.join('; ')}${more > 0 ? `; and ${more} more` : ''}`;
}

function issueReason(issues: unknown[], index: number, location: Location): string | undefined {
  location.field = 'issue';
  location.issue = index;
  if (!Object.hasOwn(issues, index)) throw INVALID;
  const issue = issues[index];
  if (typeof issue !== 'object' || issue === null) throw INVALID;
  const message: unknown = Reflect.get(issue, 'message');
  if (typeof message !== 'string') throw INVALID;
  const show = index < MAX_ISSUES;
  location.field = 'path';
  const path = issuePath(Reflect.get(issue, 'path'), location, show);
  if (!show) return undefined;
  return path === undefined ? message : `${path}: ${message}`;
}

function issuePath(path: unknown, location: Location, show: boolean): string | undefined {
  if (path == null) return undefined;
  if (!Array.isArray(path)) throw INVALID;
  const length: unknown = path.length;
  if (!isArrayLength(length)) throw INVALID;
  if (length === 0) return undefined;
  const keys: string[] | undefined = show ? [] : undefined;
  location.field = 'segment';
  for (let index = 0; index < length; index++) {
    location.segment = index;
    if (!Object.hasOwn(path, index)) throw INVALID;
    const segment: unknown = path[index];
    const key =
      typeof segment === 'object' && segment !== null && 'key' in segment ? segment.key : segment;
    if (typeof key !== 'string' && typeof key !== 'number' && typeof key !== 'symbol') {
      throw INVALID;
    }
    keys?.push(String(key));
  }
  return keys?.join('.');
}
