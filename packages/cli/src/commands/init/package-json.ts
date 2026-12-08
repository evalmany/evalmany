import { parseJson } from './detect.js';

interface Member {
  key: string;
  start: number;
  end: number;
}
interface ObjectRange {
  start: number;
  end: number;
  members: Member[];
}

function whitespace(text: string, start: number): number {
  let position = start;
  while (position < text.length && /\s/.test(text[position] ?? '')) position++;
  return position;
}

function stringEnd(text: string, start: number): number {
  let position = start + 1;
  while (position < text.length) {
    const character = text[position++];
    if (character === '\\') position++;
    else if (character === '"') return position;
  }
  throw new Error('unterminated string in package.json');
}

function compoundEnd(text: string, start: number): number {
  const stack = [text[start] === '{' ? '}' : ']'];
  let position = start + 1;
  while (stack.length && position < text.length) {
    const character = text[position];
    if (character === '"') {
      position = stringEnd(text, position);
      continue;
    }
    if (character === '{') stack.push('}');
    else if (character === '[') stack.push(']');
    else if (character === stack.at(-1)) stack.pop();
    position++;
  }
  return position;
}

function valueEnd(text: string, start: number): number {
  const first = text[start];
  if (first === '"') return stringEnd(text, start);
  if (first === '{' || first === '[') return compoundEnd(text, start);
  let position = start;
  while (position < text.length && !/[\s,}\]]/.test(text[position] ?? '')) position++;
  return position;
}

/** JSON.parse checks syntax; this walk checks every object without recursive descent. */
function rejectDuplicateKeys(text: string): void {
  const stack: (Set<string> | null)[] = [];
  let position = 0;
  while (position < text.length) {
    const character = text[position];
    if (character === '"') {
      const end = stringEnd(text, position);
      if (text[whitespace(text, end)] === ':') checkKey(text, position, end, stack.at(-1));
      position = end;
      continue;
    }
    if (character === '{') stack.push(new Set());
    else if (character === '[') stack.push(null);
    else if (character === '}' || character === ']') stack.pop();
    position++;
  }
}

function checkKey(
  text: string,
  start: number,
  end: number,
  keys: Set<string> | null | undefined,
): void {
  if (!keys) return;
  const key: string = JSON.parse(text.slice(start, end));
  if (keys.has(key))
    throw new Error(
      `package.json contains duplicate key ${JSON.stringify(key)}; remove the duplicate`,
    );
  keys.add(key);
}

function objectRange(text: string, start: number): ObjectRange {
  const end = valueEnd(text, start);
  const members: Member[] = [];
  let position = whitespace(text, start + 1);
  while (position < end - 1) {
    const keyEnd = stringEnd(text, position);
    const key: string = JSON.parse(text.slice(position, keyEnd));
    const valueStart = whitespace(text, whitespace(text, keyEnd) + 1);
    const endValue = valueEnd(text, valueStart);
    members.push({ key, start: valueStart, end: endValue });
    position = whitespace(text, endValue);
    if (text[position] === ',') position = whitespace(text, position + 1);
  }
  return { start, end, members };
}

function indentAt(text: string, offset: number): string {
  const line = text.lastIndexOf('\n', offset - 1) + 1;
  return /^[\t ]*/.exec(text.slice(line, offset))?.[0] ?? '';
}

function addMembers(text: string, range: ObjectRange, additions: Record<string, string>): string {
  const entries = Object.entries(additions);
  if (!entries.length) return text;
  const last = range.members.at(-1);
  const multiline = text.slice(range.start, range.end).includes('\n');
  if (!multiline) {
    const content = entries.map(([key, value]) => `${JSON.stringify(key)}:${value}`).join(',');
    const at = last?.end ?? range.start + 1;
    return `${text.slice(0, at)}${last ? ',' : ''}${content}${text.slice(at)}`;
  }
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const base = indentAt(text, range.start);
  const indent = last
    ? indentAt(text, text.lastIndexOf('"', last.start - 1))
    : `${base}${detectIndent(text)}`;
  const content = entries
    .map(([key, value]) => `${indent}${JSON.stringify(key)}: ${value}`)
    .join(`,${eol}`);
  const at = last?.end ?? range.start + 1;
  return `${text.slice(0, at)}${last ? ',' : ''}${eol}${content}${text.slice(at)}`;
}

function detectIndent(text: string): string {
  const match = /(?:\r?\n)([\t ]+)"/.exec(text);
  return match?.[1] ?? '  ';
}

function addScripts(text: string, root: ObjectRange, scripts: Record<string, string>): string {
  const unit = detectIndent(text);
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const multiline = text.slice(root.start, root.end).includes('\n');
  const value = multiline
    ? `{${eol}${Object.entries(scripts)
        .map(([key, val]) => `${unit}${unit}${JSON.stringify(key)}: ${JSON.stringify(val)}`)
        .join(`,${eol}`)}${eol}${unit}}`
    : JSON.stringify(scripts);
  return addMembers(text, root, { scripts: value });
}

function editScripts(
  original: string,
  member: Member,
  existing: Record<string, unknown>,
  scripts: Record<string, string>,
  force: boolean,
): { text: string; conflicts: string[] } {
  let text = original;
  const conflicts: string[] = [];
  const replacements: { start: number; end: number; text: string }[] = [];
  const additions: Record<string, string> = {};
  const range = objectRange(text, member.start);
  for (const [key, wanted] of Object.entries(scripts)) {
    const found = range.members.find((item) => item.key === key);
    if (!found) additions[key] = JSON.stringify(wanted);
    else if (existing[key] !== wanted) {
      if (force)
        replacements.push({ start: found.start, end: found.end, text: JSON.stringify(wanted) });
      else conflicts.push(`scripts.${key} is ${JSON.stringify(existing[key])}`);
    }
  }
  if (conflicts.length) return { text, conflicts };
  for (const replacement of replacements.sort((a, b) => b.start - a.start)) {
    text = `${text.slice(0, replacement.start)}${replacement.text}${text.slice(replacement.end)}`;
  }
  const root = objectRange(text, whitespace(text, 0));
  const updated = root.members.find((item) => item.key === 'scripts');
  if (!updated) throw new Error('scripts disappeared from package.json');
  return { text: addMembers(text, objectRange(text, updated.start), additions), conflicts: [] };
}

export function packageScripts(
  original: string | undefined,
  scripts: Record<string, string>,
  force: boolean,
): { text: string; conflicts: string[] } {
  const text = original ?? '{}\n';
  const parsed: unknown = parseJson(text);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
    throw new Error('package.json must contain an object');
  rejectDuplicateKeys(text);
  const root = objectRange(text, whitespace(text, 0));
  const member = root.members.find((item) => item.key === 'scripts');
  if (!member) return { text: addScripts(text, root, scripts), conflicts: [] };
  const value: unknown = JSON.parse(text.slice(member.start, member.end));
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    if (!force) return { text, conflicts: ['scripts is not an object'] };
    return {
      text: `${text.slice(0, member.start)}${JSON.stringify(scripts)}${text.slice(member.end)}`,
      conflicts: [],
    };
  }
  return editScripts(text, member, value as Record<string, unknown>, scripts, force);
}
