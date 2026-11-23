import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import type { Project } from './detect.js';
import type { PackageManager } from './options.js';

const LOCKFILES: Record<PackageManager, readonly string[]> = {
  npm: ['package-lock.json', 'npm-shrinkwrap.json'],
  pnpm: ['pnpm-lock.yaml'],
  yarn: ['yarn.lock'],
  bun: ['bun.lock', 'bun.lockb'],
};

const hasLockfile = (folder: string, pm: PackageManager): boolean =>
  LOCKFILES[pm].some((name) => existsSync(join(folder, name)));

function object(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function strings(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === 'string')
    : [];
}

const isQuote = (character: string): boolean => character === '"' || character === "'";

/** The index after the quoted scalar that starts at `start`, or -1 when it has no end. */
function quotedEnd(text: string, start: number): number {
  const quote = text.charAt(start);
  for (let index = start + 1; index < text.length; index++) {
    const character = text.charAt(index);
    if (quote === '"' && character === '\\') index++;
    else if (character === quote) {
      if (quote === "'" && text.charAt(index + 1) === "'") index++;
      else return index + 1;
    }
  }
  return -1;
}

/** A YAML line without its comment: a `#` after a space, outside quoted scalars. */
function withoutComment(line: string): string {
  let index = 0;
  while (index < line.length) {
    const character = line.charAt(index);
    const startsScalar = index === 0 || /[\s[,]/.test(line.charAt(index - 1));
    if (isQuote(character) && startsScalar) {
      const end = quotedEnd(line, index);
      if (end < 0) return line;
      index = end;
    } else if (character === '#' && (index === 0 || /\s/.test(line.charAt(index - 1)))) {
      return line.slice(0, index);
    } else index++;
  }
  return line;
}

const ESCAPES: Record<string, string> = { n: '\n', t: '\t', r: '\r', '0': '\0' };
const LAST_CODE_POINT = 0x10ffff;

/** A double-quoted scalar that YAML refuses, which makes the whole workspace file unreadable. */
class InvalidScalar extends Error {}

/**
 * One escape of a double-quoted scalar: `\xNN`, `\uNNNN` or `\UNNNNNNNN` (exactly 2, 4 or 8
 * hexadecimal digits; the case of the letter counts), or a character that stands for itself. A
 * value beyond U+10FFFF is no character, so YAML refuses the file.
 */
function decodeEscape(_match: string, code: string): string {
  if (code.length === 1) return ESCAPES[code] ?? code;
  const point = Number.parseInt(code.slice(1), 16);
  if (point > LAST_CODE_POINT) throw new InvalidScalar();
  return String.fromCodePoint(point);
}

/** A plain scalar, or a quoted one without its quotes (`''` and the escapes of `"` read). */
function scalar(text: string): string {
  const value = text.trim();
  if (!isQuote(value.charAt(0)) || quotedEnd(value, 0) !== value.length) return value;
  const body = value.slice(1, -1);
  if (value.startsWith("'")) return body.replaceAll("''", "'");
  return body.replace(/\\(x[0-9a-fA-F]{2}|u[0-9a-fA-F]{4}|U[0-9a-fA-F]{8}|[\s\S])/g, decodeEscape);
}

/**
 * The items of the flow list that starts with `[` at `text[0]`, with plain or quoted items, or
 * undefined while the closing `]` is missing.
 */
function readFlow(text: string): string[] | undefined {
  const items: string[] = [];
  let item = '';
  let index = 1;
  while (index < text.length) {
    const character = text.charAt(index);
    if (isQuote(character) && item.trim() === '') {
      const end = quotedEnd(text, index);
      if (end < 0) return undefined;
      item += text.slice(index, end);
      index = end;
    } else if (character === ',' || character === ']') {
      items.push(item);
      if (character === ']') return items.map(scalar).filter((entry) => entry !== '');
      item = '';
      index++;
    } else {
      item += character;
      index++;
    }
  }
  return undefined;
}

/** A flow list that may go on over the next lines. One that never ends has no items. */
function flowList(lines: readonly string[], start: number, first: string): string[] {
  let text = first;
  for (let next = start + 1; ; next++) {
    const items = readFlow(text);
    if (items) return items;
    const line = lines[next];
    if (line === undefined) return [];
    text += ` ${withoutComment(line).trim()}`;
  }
}

/**
 * The `packages` list of a `pnpm-workspace.yaml` in its usual forms: a block list, or a flow list
 * on one line or more, with plain or quoted items and comments. Another form, or a `packages`
 * item that YAML refuses, gives no pattern, which makes init install without the lockfile flag.
 * The rest of the file is not checked: pnpm itself refuses a workspace file that YAML refuses.
 */
export function pnpmPackages(text: string): string[] {
  try {
    return readPackages(text);
  } catch (error) {
    if (error instanceof InvalidScalar) return [];
    throw error;
  }
}

function readPackages(text: string): string[] {
  const lines = text.replace(/^\uFEFF/, '').split(/\r?\n/);
  const start = lines.findIndex((line) => /^packages\s*:/.test(line));
  if (start < 0) return [];
  const inline = withoutComment((lines[start] ?? '').replace(/^packages\s*:/, '')).trim();
  if (inline.startsWith('[')) return flowList(lines, start, inline);
  const items: string[] = [];
  for (const line of lines.slice(start + 1)) {
    const content = withoutComment(line);
    if (content.trim() === '') continue;
    const item = /^\s*-\s+(.*)$/.exec(content)?.[1];
    if (item === undefined) break;
    items.push(scalar(item));
  }
  return items;
}

function classExpression(body: string): string {
  const negated = body.startsWith('!');
  const members = (negated ? body.slice(1) : body).replace(/[\\^\]]/g, '\\$&');
  return `[${negated ? '^' : ''}${members}]`;
}

/** One path segment of a glob pattern: `*`, `?` and `[...]` (`[!...]` negates) never match a `/`. */
function segmentExpression(segment: string): RegExp {
  let source = '';
  for (let index = 0; index < segment.length; index++) {
    const character = segment.charAt(index);
    const close = character === '[' ? segment.indexOf(']', index + 2) : -1;
    if (close > 0) {
      source += classExpression(segment.slice(index + 1, close));
      index = close;
    } else if (character === '*') source += '[^/]*';
    else if (character === '?') source += '[^/]';
    else source += character.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&');
  }
  return new RegExp(`^${source}$`);
}

function matchParts(pattern: readonly string[], path: readonly string[]): boolean {
  const [head, ...rest] = pattern;
  if (head === undefined) return path.length === 0;
  if (head === '**')
    return Array.from({ length: path.length + 1 }, (_, skipped) => skipped).some((skipped) =>
      matchParts(rest, path.slice(skipped)),
    );
  const [first, ...others] = path;
  return first !== undefined && segmentExpression(head).test(first) && matchParts(rest, others);
}

/**
 * True when a workspace pattern selects a folder, given as a path with `/` from the workspace root.
 * A segment `**` stands for any number of folders, also none. A leading `./`, a trailing `/` and
 * empty segments do not count. The patterns of uv (`spec/init.md`) read the same way.
 */
export function globSelects(pattern: string, path: string): boolean {
  const parts = (value: string): string[] =>
    value.split('/').filter((part) => part !== '' && part !== '.');
  try {
    return matchParts(parts(pattern), parts(path));
  } catch (error) {
    if (error instanceof SyntaxError) return false;
    throw error;
  }
}

/** The patterns of the workspace that a folder defines for the package manager, or none. */
function workspacePatterns(folder: string, pm: PackageManager): string[] {
  try {
    if (pm === 'pnpm')
      return pnpmPackages(readFileSync(join(folder, 'pnpm-workspace.yaml'), 'utf8'));
    const manifest: unknown = JSON.parse(readFileSync(join(folder, 'package.json'), 'utf8'));
    const workspaces = object(manifest)['workspaces'];
    return strings(Array.isArray(workspaces) ? workspaces : object(workspaces)['packages']);
  } catch {
    return [];
  }
}

/** True when the workspace of `folder` lists the project: a pattern selects it, and no `!` pattern does. */
function listsProject(folder: string, p: Project, pm: PackageManager): boolean {
  if (p.packageText === undefined) return false;
  const path = relative(folder, p.dir).split(sep).join('/');
  const patterns = workspacePatterns(folder, pm);
  const excluded = patterns.filter((pattern) => pattern.startsWith('!'));
  const selected = patterns.filter((pattern) => !pattern.startsWith('!'));
  return (
    selected.some((pattern) => globSelects(pattern, path)) &&
    !excluded.some((pattern) => globSelects(pattern.slice(1), path))
  );
}

/**
 * True when `install --frozen-lockfile` (`npm ci`) finds a lockfile for the project: the lockfile
 * of the project folder, or, for pnpm, Yarn and Bun, the lockfile of a folder above it (up to the
 * Git root) whose workspace lists the project. npm looks in the project folder only.
 */
export function usesLockfile(p: Project, pm: PackageManager): boolean {
  if (hasLockfile(p.dir, pm)) return true;
  if (pm === 'npm') return false;
  let folder = p.dir;
  while (folder !== p.root && dirname(folder) !== folder) {
    folder = dirname(folder);
    if (hasLockfile(folder, pm) && listsProject(folder, p, pm)) return true;
  }
  return false;
}
