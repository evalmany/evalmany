// Pinned downloads: a file of a dataset at its revision, in a cache outside the repository.
import { existsSync } from 'node:fs';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { describeValue, errorMessage } from '@trialkit/core/util';
import { checkDataset, type Dataset } from './dataset.ts';
import { sha256 } from './hash.ts';
import { openRemoteZip } from './remote-zip.ts';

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

/** What the manifest records about a file that a converter read: its path, SHA-256 and size. */
export type SourceFile = Pick<Downloaded, 'path' | 'sha256' | 'bytes'>;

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

/** The file of a path of a dataset in the cache: below its host, repository and revision. */
export function cacheFile(cache: string, dataset: Dataset, path: string): string {
  const folder = join(cache, dataset.host, dataset.repo.replace('/', '__'), dataset.revision);
  return join(folder, ...path.split('/'));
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
  const file = cacheFile(cache, dataset, path);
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

/** A ZIP archive of a dataset that a converter reads by range and never downloads whole. */
export interface Archive {
  /** The path of the archive in the source repository. */
  readonly path: string;
  /** The SHA-256 of the archive, for the manifest. Nothing reads the whole archive to check it. */
  readonly sha256: string;
  /** The size of the archive: a server that reports another size stops the run. */
  readonly bytes: number;
}

/** An open archive: the names of its members, and a read of one member into the cache. */
export interface OpenedArchive {
  readonly names: readonly string[];
  /**
   * Finds a member in the cache, or reads it from the server into the cache. The cache path is
   * `<archive path>!/<member>`. The bytes pass one check either way: their size and CRC-32 must be
   * those of the central directory of the archive. A cached file that fails it stays in the cache,
   * and the message names it for deletion.
   */
  member(name: string): Promise<Downloaded>;
}

/**
 * Opens a ZIP archive of a dataset at its revision by its central directory, without downloading
 * the archive. A server that is gone or answers with another size stops the run with that message.
 */
export async function openArchive(
  dataset: Dataset,
  archive: Archive,
  options: Pick<DownloadOptions, 'cache' | 'fetch'>,
): Promise<OpenedArchive> {
  checkDataset(dataset);
  checkRelativePath(archive.path);
  if (!HEX_64.test(archive.sha256)) {
    throw new TypeError(
      `download: sha256 must be 64 lowercase hexadecimal characters, got ${describeValue(archive.sha256)}`,
    );
  }
  const zip = await openRemoteZip(sourceUrl(dataset, archive.path), {
    bytes: archive.bytes,
    fetch: options.fetch,
  });
  return {
    names: zip.names,
    async member(name) {
      checkRelativePath(name);
      const path = `${archive.path}!/${name}`;
      const file = cacheFile(options.cache, dataset, path);
      const cached = existsSync(file);
      const bytes = cached ? await readFile(file) : await zip.read(name);
      if (cached) {
        // `zip.read` has checked what it returned: a cached file gets the same check.
        try {
          zip.check(name, bytes);
        } catch (error) {
          throw new Error(`${errorMessage(error)} (delete ${file})`, { cause: error });
        }
      } else {
        await mkdir(dirname(file), { recursive: true });
        await writeFile(`${file}.part`, bytes);
        await rename(`${file}.part`, file);
      }
      return { path, file, sha256: sha256(bytes), bytes: bytes.length };
    },
  };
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
