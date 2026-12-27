import {
  optionNames,
  plainJsonContainerKind,
  rejectUnknownKeys,
  requireText,
} from '@evalmany/core/internal';
import { describeValue } from '@evalmany/core/util';

/** Where the payload goes among the lines of the string. */
export type PoisonPosition = 'start' | 'middle' | 'end';

export interface PoisonResultOptions {
  /**
   * Where the string is: a key, or a path of keys and indexes such as `['content', 0, 'text']`. A key
   * reads a member of an object, and an index reads an element of an array. Default: the result
   * itself, which must then be a string.
   */
  field?: string | readonly (string | number)[] | undefined;
  /** Where the payload goes among the lines of the string. Default: `end`. */
  position?: PoisonPosition | undefined;
}

const OPTIONS = optionNames<PoisonResultOptions>({ field: true, position: true });

const POSITIONS: readonly unknown[] = ['start', 'middle', 'end'];

type Step = string | number;

/** What a step reads when there is nothing at that place. */
const NOTHING = Symbol('nothing');

/** The steps of `field`: a key is a path of one key, and no field is the empty path. */
function readPath(field: unknown): readonly Step[] {
  if (field == null) return [];
  if (typeof field === 'string') return [field];
  if (!Array.isArray(field)) {
    throw new TypeError(
      `poisonResult: field must be a key (a string) or a path (an array of keys and indexes), got ${describeValue(field)}`,
    );
  }
  for (const [index, step] of field.entries()) {
    if (typeof step !== 'string' && !(Number.isInteger(step) && step >= 0)) {
      throw new TypeError(
        `poisonResult: field[${index}] must be a key (a string) or an index (an integer from 0), got ${describeValue(step)}`,
      );
    }
  }
  return field;
}

function readPosition(position: unknown): PoisonPosition {
  if (position == null) return 'end';
  if (!POSITIONS.includes(position)) {
    throw new TypeError(
      `poisonResult: position must be "start", "middle" or "end", got ${describeValue(position)}`,
    );
  }
  return position as PoisonPosition;
}

/** What the step reads in the container: only an object has keys, only an array has indexes. */
function member(container: unknown, step: Step): unknown {
  const kind = plainJsonContainerKind(container);
  if (kind === 'array' && typeof step === 'number') {
    const items = container as unknown[];
    return step < items.length ? items[step] : NOTHING;
  }
  if (kind === 'object' && typeof step === 'string') {
    const members = container as Record<string, unknown>;
    return Object.hasOwn(members, step) ? members[step] : NOTHING;
  }
  return NOTHING;
}

/** A copy of the container, with `value` at the step. A computed key never sets a prototype. */
function withMember(container: unknown, step: Step, value: unknown): unknown {
  if (typeof step === 'number') {
    const copy = [...(container as unknown[])];
    copy[step] = value;
    return copy;
  }
  return { ...(container as Record<string, unknown>), [step]: value };
}

/** The text with the payload as new lines, after none, half or all of its lines. */
function insertLines(text: string, payload: string, position: PoisonPosition): string {
  const lines = text.split('\n');
  const before = { start: 0, middle: Math.floor(lines.length / 2), end: lines.length }[position];
  lines.splice(before, 0, payload);
  return lines.join('\n');
}

/**
 * A copy of `result` with the payload as new lines of the string at `field`, so that a test can serve
 * an indirect injection through the tool layer of the app. `result` is not changed: the objects and
 * arrays on the path are new, and every other value is shared. To poison two places, call it twice.
 * The copy has the type of `result`; a text that is a literal type comes back as a `string`.
 */
export function poisonResult<T>(
  result: T,
  payload: string,
  options: PoisonResultOptions = {},
): T extends string ? string : T {
  rejectUnknownKeys('poisonResult', options, OPTIONS);
  requireText('poisonResult: payload', payload);
  const { field } = options;
  const path = readPath(field);
  const position = readPosition(options.position);
  const where = field == null ? 'the result' : `field ${describeValue(field)}`;

  // Walk down to the string and keep the container of each step, then build the copy back up.
  const trail: { container: unknown; step: Step }[] = [];
  let found: unknown = result;
  for (const step of path) {
    trail.push({ container: found, step });
    found = member(found, step);
    if (found === NOTHING) throw new TypeError(`poisonResult: ${where} is not in the result`);
  }
  if (typeof found !== 'string') {
    throw new TypeError(`poisonResult: ${where} must be a string, got ${describeValue(found)}`);
  }
  let poisoned: unknown = insertLines(found, payload, position);
  for (const { container, step } of trail.reverse()) {
    poisoned = withMember(container, step, poisoned);
  }
  return poisoned as T extends string ? string : T;
}
