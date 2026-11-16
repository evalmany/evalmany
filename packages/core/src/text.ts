// The text of values: total descriptions and messages, shared by core and `@trialkit/core/util`.
const MAX_DESCRIBED = 200;
const JSON_STRING = /"(?:[^"\\]|\\.)*"/g;
const NUL = '\u0000';
const MARKED = '"\\u0000';

/** Describes any value, clipped to 200 characters, without throwing. */
export function describeValue(value: unknown): string {
  const text = jsonText(value);
  const chars = Array.from(text);
  return chars.length > MAX_DESCRIBED ? `${chars.slice(0, MAX_DESCRIBED).join('')}…` : text;
}

/**
 * The message of a thrown value: its `message` when that is a string, else `describeValue(value)`.
 * It reads the value, not its class, so it also works for an error from another realm (a `vm`
 * context, Jest, Vitest `vmThreads`), where `instanceof Error` is `false`. Never throws.
 */
export function errorMessage(value: unknown): string {
  try {
    if (
      typeof value === 'object' &&
      value !== null &&
      'message' in value &&
      typeof value.message === 'string'
    ) {
      return value.message;
    }
  } catch {
    // A getter or a Proxy trap that throws gives no message.
  }
  return describeValue(value);
}

/** Remove ECMAScript whitespace, including U+FEFF but not U+0085 or U+001C–U+001F. */
export function trimText(value: string): string {
  return value.trim();
}

/** A fraction as a percentage with one decimal: `0.855` is `85.5%`. */
export function percent(fraction: number): string {
  return `${(fraction * 100).toFixed(1)}%`;
}

/** The count and the noun, with an `s` unless the count is 1: `1 case`, `2 cases`. */
export function plural(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? '' : 's'}`;
}

function jsonText(value: unknown): string {
  try {
    if (typeof value === 'bigint') return `${value}n`;
    let marked = false;
    const enter = containerGuard();
    const json = JSON.stringify(value, function (this: unknown, _key: string, member: unknown) {
      if (typeof member === 'bigint') return `${member}n`;
      const mark = markOf(member);
      if (mark !== undefined) {
        marked = true;
        return mark;
      }
      return typeof member === 'object' && member !== null ? enter(this, member) : member;
    });
    if (json === undefined) return String(value);
    return marked ? json.replace(JSON_STRING, unmarked) : json;
  } catch {
    try {
      return Object.prototype.toString.call(value);
    } catch {
      return '[unprintable value]';
    }
  }
}

/**
 * The marked text that stands for a member that JSON would write as another value: a number that is
 * not finite, or a string (also a `String` object) that starts with NUL, which `unmarked` would
 * read as a mark. `undefined` for any other member.
 */
function markOf(member: unknown): string | undefined {
  if (typeof member === 'number' && !Number.isFinite(member)) return `${NUL}${member}`;
  const text = member instanceof String ? member.valueOf() : member;
  return typeof text === 'string' && text.startsWith(NUL) ? `${NUL}${text}` : undefined;
}

/**
 * For the walk of `JSON.stringify`: the function that gets each container with the container that
 * holds it, and returns it, or `null` when it is too deep to show. Every level writes a character
 * before the next one, so a container at level 202 starts after the 200 characters that a message
 * keeps. The cut also keeps a value that is thousands of levels deep from overflowing the stack.
 */
function containerGuard(): (holder: unknown, container: object) => object | null {
  // The containers around the one that the walk reads, outermost first.
  const around: unknown[] = [];
  return (holder, container) => {
    // The walk goes depth first, so what follows the holder in `around` is done.
    while (around.length > 0 && around.at(-1) !== holder) around.pop();
    if (around.length > MAX_DESCRIBED) return null;
    around.push(container);
    return container;
  };
}

function unmarked(token: string, at: number, json: string): string {
  if (!token.startsWith(MARKED) || json[at + token.length] === ':') return token;
  const rest = token.slice(MARKED.length);
  return rest.startsWith('\\u0000') ? `"${rest}` : rest.slice(0, -1);
}
