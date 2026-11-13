import { problem } from './shared.js';

const INVALID = 'invalid TOML document';
const DATE_AND_TIME = 'TOML date and time values are not supported';
// TOML 1.1 lets a time leave out its seconds, alone or after a date.
const SHORT_TIME = /^(?:[0-9]{4}-[0-9]{2}-[0-9]{2}[Tt ])?[0-9]{2}:[0-9]{2}(?![:0-9])/;
// What a date or a time starts with, also when a number is out of range (`1979-02-31`).
const DATE_OR_TIME = /^(?:[0-9]{4}-[0-9]{2}-[0-9]{2}|[0-9]{2}:[0-9]{2}:[0-9]{2})/;

interface Container {
  kind: string;
  comma: boolean;
}

interface TomlSyntax {
  text: string;
  containers: Container[];
  /** True where a value may start: after `=`, and after `[` or `,` in an array. */
  value: boolean;
  invalid(at: number, reason?: string): never;
}

/**
 * Reject TOML 1.1 additions before a parser upgrade can change the case-file language. Refuse a
 * date or a time at the line where it starts: the parsers disagree on a date with a number out of
 * range (`1979-02-31`), and they give no line for a value that they accept.
 */
export function assertToml10(text: string, path: string): void {
  const syntax: TomlSyntax = {
    text,
    containers: [],
    value: false,
    invalid(at, reason = INVALID) {
      throw problem(path, text.slice(0, at).split('\n').length, reason);
    },
  };
  for (let index = 0; index < text.length; index++) {
    const character = text[index] as string;
    if (character === '"' || character === "'") {
      index = stringEnd(text, index, syntax.invalid) - 1;
      syntax.value = false;
      markToken(syntax.containers, false);
    } else if (character === '#') {
      index = commentEnd(syntax, index) - 1;
    } else {
      assertToken(syntax, index);
    }
  }
}

function commentEnd({ text, containers, invalid }: TomlSyntax, index: number): number {
  if (containers.at(-1)?.kind === '{') invalid(index);
  const newline = text.indexOf('\n', index);
  return newline < 0 ? text.length : newline;
}

function assertToken(syntax: TomlSyntax, index: number): void {
  const { text, containers, invalid } = syntax;
  const character = text[index] as string;
  if (character === '\n' && containers.at(-1)?.kind === '{') invalid(index);
  if (character === '{' || character === '[') {
    containers.push({ kind: character, comma: false });
    if (character === '{') syntax.value = false;
    return;
  }
  if (character === '}' || character === ']') {
    closeContainer(containers, character, index, invalid);
    syntax.value = false;
    return;
  }
  if (/[ \t\r\n]/.test(character)) return;
  if (syntax.value) assertValue(syntax, index);
  syntax.value = character === '=' || (character === ',' && containers.at(-1)?.kind === '[');
  markToken(containers, character === ',');
}

function assertValue({ text, invalid }: TomlSyntax, index: number): void {
  const head = text.slice(index, index + 20);
  if (SHORT_TIME.test(head)) invalid(index);
  if (DATE_OR_TIME.test(head)) invalid(index, DATE_AND_TIME);
}

function closeContainer(
  containers: Container[],
  character: string,
  index: number,
  invalid: TomlSyntax['invalid'],
): void {
  if (character === '}' && containers.at(-1)?.comma) invalid(index);
  containers.pop();
  markToken(containers, false);
}

function markToken(containers: Container[], comma: boolean): void {
  const top = containers.at(-1);
  if (top !== undefined) top.comma = comma;
}

function stringEnd(text: string, start: number, invalid: TomlSyntax['invalid']): number {
  const quote = text[start] as string;
  const multiline = text.startsWith(quote.repeat(3), start);
  let index = start + (multiline ? 3 : 1);
  while (index < text.length) {
    if (quote === '"' && text[index] === '\\') {
      const escaped = text[index + 1];
      if (escaped === 'e' || escaped === 'x') invalid(index);
      index += 2;
      continue;
    }
    const end = closingQuotes(text, index, quote, multiline);
    if (end !== undefined) return end;
    index++;
  }
  return index; // The parser reports an unterminated string.
}

function closingQuotes(
  text: string,
  index: number,
  quote: string,
  multiline: boolean,
): number | undefined {
  if (text[index] !== quote) return undefined;
  if (!multiline) return index + 1;
  let end = index + 1;
  while (text[end] === quote) end++;
  return end - index >= 3 ? end : undefined;
}
