// Total value descriptions shared by core and its public utility module.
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
