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

function jsonText(value: unknown): string {
  try {
    if (typeof value === 'bigint') return `${value}n`;
    let marked = false;
    const json = JSON.stringify(value, (_key, member: unknown) => {
      if (typeof member === 'bigint') return `${member}n`;
      if (typeof member === 'number' && !Number.isFinite(member)) {
        marked = true;
        return `${NUL}${member}`;
      }
      const text = member instanceof String ? member.valueOf() : member;
      if (typeof text === 'string' && text.startsWith(NUL)) {
        marked = true;
        return `${NUL}${text}`;
      }
      return member;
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

function unmarked(token: string, at: number, json: string): string {
  if (!token.startsWith(MARKED) || json[at + token.length] === ':') return token;
  const rest = token.slice(MARKED.length);
  return rest.startsWith('\\u0000') ? `"${rest}` : rest.slice(0, -1);
}
