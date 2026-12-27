import type { BigIntStats } from 'node:fs';
import { lstat, mkdir, readlink, realpath, stat, writeFile } from 'node:fs/promises';
import { dirname, join, parse, resolve } from 'node:path';
import { errorMessage } from '@evalmany/core/util';
import { UsageError } from './args.js';

/** Where `main` writes. */
export interface Io {
  stdout(text: string): void;
  stderr(text: string): void;
  /** Available only when the launcher has interactive input and output. */
  prompt?(question: string, choices: readonly string[], defaultValue: string): Promise<string>;
  /** Package-manager user agent supplied by the launcher. */
  launcher?: string;
  /** A source-level test can supply the commit that a package build embeds. */
  actionCommit?: string;
  /** An install runner supplied by an embedding caller. */
  install?(manager: string, args: readonly string[], cwd: string): Promise<void>;
}

/** Writes a warning about the input, such as an invalid line, to stderr. */
export function warn(io: Io, warning: string): void {
  io.stderr(`evalmany: warning: ${warning}\n`);
}

/** The JSON output of a command: indented, with a newline at the end. */
export function toJson(value: unknown): string {
  return `${JSON.stringify(value, null, 2)}\n`;
}

async function present<T>(value: Promise<T>): Promise<T | undefined> {
  try {
    return await value;
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code !== 'ENOENT') throw cause;
    return undefined;
  }
}

const WINDOWS = process.platform === 'win32';
const identity = (path: string) => present(stat(path, { bigint: true }));

function rejectVerbatim(path: string, kind: 'output' | 'missing input'): void {
  if (WINDOWS && /^[\\/]{2}\?[\\/]/.test(path)) {
    throw new UsageError(
      `--out cannot use a Windows verbatim ${kind} path ${JSON.stringify(path)}; use an ordinary path or write to stdout`,
    );
  }
}

function fullPath(path: string): string {
  if (!WINDOWS) return path;
  const absolute = resolve(path);
  const { root } = parse(absolute);
  // GetFullPathName removes a single dot before a separator and trims the leaf's dots and spaces.
  const suffix = absolute.slice(root.length).replace(/([^\\.])\.(?=\\)/g, '$1');
  // If the leaf vanishes, omit its separator too. The root retains its separator.
  return root + suffix.replace(/\\?[. ]+$/, '');
}

function pathParts(path: string) {
  const { root } = parse(path);
  return {
    root,
    names: path
      .slice(root.length)
      .split(WINDOWS ? /[\\/]/ : '/')
      .reverse(),
  };
}

interface Projection {
  existing: string;
  missing: string[];
}

/** Advance one component, or give the caller a link target to walk next. */
async function followComponent(state: Projection, name: string) {
  if (name === '..') {
    if (state.missing.pop() === undefined) state.existing = dirname(state.existing);
    return undefined;
  }
  const prefix = state.missing.at(-1);
  const path = prefix === undefined ? join(state.existing, name) : undefined;
  const entry = path === undefined ? undefined : await present(lstat(path));
  if (path !== undefined && entry !== undefined) {
    if (entry.isSymbolicLink()) return readlink(path);
    state.existing = path;
  } else {
    // Resolve the existing prefix, but preserve the exact missing name or absent volume.
    const directory = prefix ?? (await present(realpath(state.existing))) ?? state.existing;
    state.missing.push(join(directory, name));
  }
  return undefined;
}

/** Walk link targets from their physical parent, even when the final target is missing. */
async function projectedPath(path: string): Promise<Projection> {
  const { root, names } = pathParts(path);
  const state: Projection = { existing: root || process.cwd(), missing: [] };
  let links = 0;
  while (names.length > 0) {
    const name = names.pop();
    if (!name || name === '.') continue;
    const link = await followComponent(state, name);
    if (link === undefined) continue;
    if (++links > 40) throw new Error(`${path}: too many symbolic links`);
    const target = pathParts(link);
    if (target.root) state.existing = target.root;
    names.push(...target.names);
  }
  // A missing link target uses the same Win32 normalization as a planned write.
  if (WINDOWS && links > 0) {
    const last = state.missing.length - 1;
    const key = state.missing[last];
    if (key !== undefined) state.missing[last] = fullPath(key);
  }
  return state;
}

async function plannedOutput(out: string, parent: string) {
  const paths = new Set<string>();
  const { existing, missing } = await projectedPath(fullPath(out));
  // Recursive mkdir retries each absent ancestor as a separate path. Its last component
  // can resolve differently from the same component in the middle of the file path.
  for (let directory = parent; !(await identity(directory)); ) {
    const key = (await projectedPath(fullPath(directory))).missing.at(-1);
    if (key !== undefined) paths.add(key);
    const ancestor = dirname(directory);
    if (ancestor === directory) break;
    directory = ancestor;
  }
  const target = missing.at(-1);
  if (target !== undefined) paths.add(target);
  return { paths, stat: target === undefined ? await identity(existing) : undefined };
}

function sameIdentity(source: BigIntStats | undefined, target: BigIntStats | undefined): boolean {
  return !!source && !!target && target.dev === source.dev && target.ino === source.ino;
}

async function projectedAlias(
  input: string,
  target: BigIntStats | undefined,
  paths?: ReadonlySet<string>,
): Promise<boolean> {
  const { existing, missing } = await projectedPath(fullPath(input));
  const key = missing.at(-1);
  return key === undefined
    ? sameIdentity(await identity(existing), target)
    : paths?.has(key) === true;
}

async function aliasesInput(out: string, parent: string, inputs: readonly string[]) {
  if (inputs.length === 0) return undefined;
  const destination = await identity(out);
  let planned: Awaited<ReturnType<typeof plannedOutput>> | undefined;
  for (const input of inputs) {
    const source = await identity(input);
    if (source?.isDirectory()) continue;
    if (source === undefined) rejectVerbatim(input, 'missing input');
    if (destination === undefined) planned ??= await plannedOutput(out, parent);
    const target = destination ?? planned?.stat;
    const alias = source
      ? sameIdentity(source, target)
      : await projectedAlias(input, target, planned?.paths);
    if (alias) return input;
  }
  return undefined;
}

/** Writes the output to stdout for `-`, else to the file, after it made the directory of the file. */
export async function writeOutput(
  out: string,
  text: string,
  io: Io,
  inputs: readonly string[] = [],
): Promise<void> {
  if (out === '-') {
    io.stdout(text);
    return;
  }
  rejectVerbatim(out, 'output');
  const parent = dirname(out);
  let source: string | undefined;
  try {
    source = await aliasesInput(out, parent, inputs);
  } catch (cause) {
    if (cause instanceof UsageError) throw cause;
    throw new Error(
      `--out ${JSON.stringify(out)}: could not verify that the output is separate from the inputs (${errorMessage(cause)}); fix the path or use --out -`,
      { cause },
    );
  }
  if (source !== undefined)
    throw new UsageError(
      `--out ${JSON.stringify(out)} conflicts with input ${JSON.stringify(source)}; choose a separate output path`,
    );
  await mkdir(parent, { recursive: true });
  await writeFile(out, text);
  io.stderr(`evalmany: wrote ${out}\n`);
}
