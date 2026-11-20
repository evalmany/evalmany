// Syntax only: called after the depth scanner triggers, so no parsed value is allocated.
type Expected =
  | 'value'
  | 'key'
  | 'colon'
  | 'arrayFirst'
  | 'arrayRest'
  | 'objectFirst'
  | 'objectRest'
  | 'end';

/** Checks a whole JSON text without recursing or constructing the value. */
export function validJsonSyntax(text: string): boolean {
  const pending: Expected[] = ['end', 'value'];
  let index = 0;
  while (pending.length > 0) {
    index = skipSpace(text, index);
    const expected = pending.pop() as Expected;
    if (expected === 'end') return index === text.length;
    index = consume(text, index, expected, pending);
    if (index < 0) return false;
  }
  return false;
}

function skipSpace(text: string, start: number): number {
  let index = start;
  while (index < text.length && ' \t\n\r'.includes(text.charAt(index))) index++;
  return index;
}

function consume(
  text: string,
  index: number,
  expected: Exclude<Expected, 'end'>,
  pending: Expected[],
): number {
  const character = text.charAt(index);
  switch (expected) {
    case 'value':
      return valueEnd(text, index, pending);
    case 'key':
      return character === '"' ? stringEnd(text, index) : -1;
    case 'colon':
      return character === ':' ? index + 1 : -1;
    case 'arrayFirst':
      return arrayEnd(text, index, expected, pending);
    case 'arrayRest':
      return arrayEnd(text, index, expected, pending);
    case 'objectFirst':
      return objectEnd(text, index, expected, pending);
    case 'objectRest':
      return objectEnd(text, index, expected, pending);
  }
}

function arrayEnd(
  text: string,
  index: number,
  expected: 'arrayFirst' | 'arrayRest',
  pending: Expected[],
): number {
  const character = text.charAt(index);
  if (character === ']') return index + 1;
  if (expected === 'arrayRest' && character !== ',') return -1;
  pending.push('arrayRest', 'value');
  return expected === 'arrayRest' ? index + 1 : index;
}

function objectEnd(
  text: string,
  index: number,
  expected: 'objectFirst' | 'objectRest',
  pending: Expected[],
): number {
  const character = text.charAt(index);
  if (character === '}') return index + 1;
  if (expected === 'objectRest' && character !== ',') return -1;
  pending.push('objectRest', 'value', 'colon', 'key');
  return expected === 'objectRest' ? index + 1 : index;
}

function valueEnd(text: string, index: number, pending: Expected[]): number {
  switch (text.charAt(index)) {
    case '[':
      pending.push('arrayFirst');
      return index + 1;
    case '{':
      pending.push('objectFirst');
      return index + 1;
    case '"':
      return stringEnd(text, index);
    case 't':
      return text.startsWith('true', index) ? index + 4 : -1;
    case 'f':
      return text.startsWith('false', index) ? index + 5 : -1;
    case 'n':
      return text.startsWith('null', index) ? index + 4 : -1;
    default:
      return numberEnd(text, index);
  }
}

function stringEnd(text: string, start: number): number {
  let index = start + 1;
  while (index < text.length) {
    const code = text.charCodeAt(index++);
    if (code === 34) return index;
    if (code < 32) return -1;
    if (code !== 92) continue;
    if (index >= text.length) return -1;
    const escaped = text.charAt(index++);
    if ('"\\/bfnrt'.includes(escaped)) continue;
    if (escaped !== 'u' || !/^[0-9a-fA-F]{4}$/.test(text.slice(index, index + 4))) return -1;
    index += 4;
  }
  return -1;
}

function isDigit(code: number): boolean {
  return code >= 48 && code <= 57;
}

function digitsEnd(text: string, start: number): number {
  let index = start;
  while (isDigit(text.charCodeAt(index))) index++;
  return index;
}

function numberEnd(text: string, start: number): number {
  let index = start;
  if (text.charAt(index) === '-') index++;
  const first = text.charCodeAt(index);
  if (first === 48) index++;
  else if (isDigit(first)) index = digitsEnd(text, index);
  else return -1;
  if (text.charAt(index) === '.') {
    const from = ++index;
    index = digitsEnd(text, index);
    if (index === from) return -1;
  }
  const exponent = text.charAt(index);
  if (exponent === 'e' || exponent === 'E') {
    index++;
    if (text.charAt(index) === '+' || text.charAt(index) === '-') index++;
    const from = index;
    index = digitsEnd(text, index);
    if (index === from) return -1;
  }
  return index;
}
