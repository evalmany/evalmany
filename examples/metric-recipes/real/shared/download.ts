// Pinned downloads: a file of a dataset at its revision, in a cache outside the repository.
import { existsSync } from 'node:fs';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { describeValue } from '@trialkit/core/util';
import { checkDataset, type Dataset } from './dataset.ts';
import { sha256 } from './hash.ts';

const HEX_64 = /^[0-9a-f]{64}$/;

/** A file of a pinned source, in the cache. */
export interface Downloaded {
  /** The path in the source repository. */
  readonly path: string;
  /** The file in the cache. It never goes into a committed file. */
  readonly file: string;
  readonly sha256: string;
  readonly bytes: number;
}

export interface DownloadOptions {
  /** The folder of the cache, outside the repository. */
  cache: string;
  /** The SHA-256 that the converter pins for the file: a different file stops the run. */
  sha256?: string | undefined;
  /** Replaces `fetch`, for tests. */
  fetch?: typeof fetch | undefined;
}

/** The URL of a file at the pinned revision: the same bytes whenever it is read. */
export function sourceUrl({ host, repo, revision }: Dataset, path: string): string {
  const encoded = path.split('/').map(encodeURIComponent).join('/');
  if (host === 'web') return `https://${repo}/${encoded}`;
  return host === 'huggingface'
    ? `https://huggingface.co/datasets/${repo}/resolve/${revision}/${encoded}`
    : `https://raw.githubusercontent.com/${repo}/${revision}/${encoded}`;
}

/** True for a path below a root: no empty, `.` or `..` segment, no backslash. */
export function isRelativeFilePath(path: string): boolean {
  const segments = path.split('/');
  return (
    path !== '' &&
    !path.includes('\\') &&
    segments.every((segment) => segment !== '' && segment !== '.' && segment !== '..')
  );
}

function checkRelativePath(path: string): void {
  if (!isRelativeFilePath(path)) {
    throw new TypeError(`download: path must be a relative file path, got ${describeValue(path)}`);
  }
}

/**
 * Finds a file of a pinned source in the cache, or downloads it there. The cache holds the files by
 * host, repository and revision, so a file never changes under its name. Throws when the SHA-256 is
 * not the pinned one, and keeps a downloaded file out of the cache in that case.
 */
export async function download(
  dataset: Dataset,
  path: string,
  options: DownloadOptions,
): Promise<Downloaded> {
  checkDataset(dataset);
  checkRelativePath(path);
  const { cache, sha256: pinned } = options;
  if (pinned !== undefined && !HEX_64.test(pinned)) {
    throw new TypeError(
      `download: sha256 must be 64 lowercase hexadecimal characters, got ${describeValue(pinned)}`,
    );
  }
  const folder = join(cache, dataset.host, dataset.repo.replace('/', '__'), dataset.revision);
  const file = join(folder, ...path.split('/'));
  const cached = existsSync(file);
  const bytes = cached ? await readFile(file) : await fetchBytes(dataset, path, options.fetch);
  const digest = sha256(bytes);
  if (pinned !== undefined && digest !== pinned) {
    throw new Error(
      `download: ${path} of ${dataset.repo} at ${dataset.revision} has SHA-256 ${digest}, not the pinned ${pinned}${cached ? ` (delete ${file})` : ''}`,
    );
  }
  if (!cached) {
    await mkdir(dirname(file), { recursive: true });
    await writeFile(`${file}.part`, bytes);
    await rename(`${file}.part`, file);
  }
  return { path, file, sha256: digest, bytes: bytes.length };
}

async function fetchBytes(
  dataset: Dataset,
  path: string,
  fetcher: typeof fetch = fetch,
): Promise<Uint8Array> {
  const url = sourceUrl(dataset, path);
  const response = await fetcher(url, { headers: { 'user-agent': 'trialkit-calibration' } });
  if (!response.ok) throw new Error(`download: ${url} answered ${response.status}`);
  return new Uint8Array(await response.arrayBuffer());
}
