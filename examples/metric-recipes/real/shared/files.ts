// The bytes of the files of a conversion, and the two ways to treat them: write them, or check them
// against the committed ones.
import { existsSync } from 'node:fs';
import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { sha256 } from './hash.ts';

/** JSON as the files of this folder hold it: two spaces, LF, and one final newline. */
export const fileText = (value: unknown): string => `${JSON.stringify(value, null, 2)}\n`;

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** The path of the first difference between two JSON values, or undefined when they are equal. */
export function firstDifference(left: unknown, right: unknown, path = '$'): string | undefined {
  if (Array.isArray(left) && Array.isArray(right)) {
    const length = Math.max(left.length, right.length);
    for (let index = 0; index < length; index += 1) {
      const found = firstDifference(left[index], right[index], `${path}[${index}]`);
      if (found !== undefined) return found;
    }
    return undefined;
  }
  if (isObject(left) && isObject(right)) {
    for (const key of new Set([...Object.keys(left), ...Object.keys(right)])) {
      const found = firstDifference(left[key], right[key], `${path}.${key}`);
      if (found !== undefined) return found;
    }
    return undefined;
  }
  return Object.is(left, right) ? undefined : path;
}

async function readIfExists(file: string): Promise<string | undefined> {
  return existsSync(file) ? readFile(file, 'utf8') : undefined;
}

/** What a rebuild must reproduce: each committed file, byte for byte. Returns the first problem. */
async function comparisons(
  files: readonly { file: string; text: string }[],
  folder: string,
  committed: boolean,
): Promise<string | undefined> {
  for (const { file, text } of files) {
    const found = await readIfExists(file);
    if (found === undefined) return `${file} is missing`;
    if (found !== text)
      return `${file} differs from the rebuilt bytes (SHA-256 ${sha256(found)} and ${sha256(text)})`;
  }
  if (!committed) return undefined;
  const names = new Set(files.map(({ file }) => file));
  const stale = (await readdir(folder))
    .map((name) => join(folder, name))
    .filter((file) => !names.has(file));
  return stale.length > 0 ? `${stale[0]} is committed and the rebuild does not make it` : undefined;
}

export async function verify(
  manifest: unknown,
  manifestFile: string,
  manifestBytes: string,
  outputs: readonly { file: string; text: string }[],
  folder: string,
  committed: boolean,
): Promise<void> {
  const problem = await comparisons(
    [{ file: manifestFile, text: manifestBytes }, ...(committed ? outputs : [])],
    folder,
    committed,
  );
  if (problem === undefined) return;
  const found = await readIfExists(manifestFile);
  const where =
    found === undefined
      ? ''
      : ` (first difference: ${firstDifference(JSON.parse(found), manifest)})`;
  throw new Error(`convert --check: ${problem}${where}`);
}

export async function write(
  manifest: unknown,
  manifestFile: string,
  manifestBytes: string,
  outputs: readonly { file: string; text: string }[],
  folder: string,
  rewrite: boolean,
): Promise<void> {
  const found = await readIfExists(manifestFile);
  if (found !== undefined && found !== manifestBytes && !rewrite) {
    throw new Error(
      `convert: the manifest ${manifestFile} differs from the rebuilt one (first difference: ${firstDifference(JSON.parse(found), manifest)}); run with --rewrite-manifest to replace it`,
    );
  }
  await mkdir(dirname(manifestFile), { recursive: true });
  await mkdir(folder, { recursive: true });
  const names = new Set(outputs.map(({ file }) => file));
  for (const name of await readdir(folder)) {
    const file = join(folder, name);
    if (/\.v\d+\.json$/.test(name) && !names.has(file)) await rm(file);
  }
  await writeFile(manifestFile, manifestBytes);
  for (const { file, text } of outputs) await writeFile(file, text);
}
