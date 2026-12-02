import type { Dirent } from 'node:fs';
import { readdir, realpath, stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';

/** Discover explicit files and folder candidates before deduplicating by real path. */
export async function discoverJsonlFiles(
  paths: readonly string[],
  onEmptyDirectory?: (directory: string) => void,
): Promise<string[]> {
  const found: string[] = [];
  for (const path of paths) {
    if ((await stat(path)).isFile()) {
      found.push(path);
    } else {
      const before = found.length;
      await jsonlFilesUnder(path, found);
      if (found.length === before) onEmptyDirectory?.(path);
    }
  }
  const files = new Map<string, string>();
  for (const file of found.sort()) {
    const real = await realpath(file).catch(() => resolve(file));
    if (!files.has(real)) files.set(real, file);
  }
  return [...files.values()];
}

async function jsonlFilesUnder(directory: string, files: string[]): Promise<void> {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) await jsonlFilesUnder(path, files);
    else if (entry.name.endsWith('.jsonl') && (await isFile(entry, path))) files.push(path);
  }
}

/** Keep broken links for the reader to report; do not follow directory or pipe links. */
async function isFile(entry: Dirent, path: string): Promise<boolean> {
  if (entry.isFile()) return true;
  if (!entry.isSymbolicLink()) return false;
  const target = await stat(path).catch(() => undefined);
  return target === undefined || target.isFile();
}
