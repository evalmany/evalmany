// The reader of a ZIP archive by HTTP range: ZIP64 with members beyond 4 GiB, the plain archive, the
// checks of the size and of each member, what it says when the server fails, and the cache of the
// members that a converter reads. Made-up archives and a fake `fetch`: no download, no dataset.
import { writeFile } from 'node:fs/promises';
import { describe, expect, it } from 'vitest';
import type { Dataset } from '../../real/shared/dataset.ts';
import { openArchive, sourceUrl } from '../../real/shared/download.ts';
import { openRemoteZip } from '../../real/shared/remote-zip.ts';
import {
  inConversion,
  type SparseFile,
  sha256,
  sourceOf,
  type Zip64Entry,
  zip64Of,
  zipOf,
} from './audio-support.ts';

const ZIP_URL = 'https://archive.example/archive.zip';
const FAR = 4_400_000_000;
const TEXT = 'deflated text '.repeat(50);

/** Members at 0, beyond 4 GiB, and with the sizes in the ZIP64 field: the three forms of an entry. */
const ENTRIES: readonly Zip64Entry[] = [
  { name: 'near/stored.txt', data: 'stored text', stored: true },
  { name: 'far/deflated.txt', data: TEXT, at: FAR },
  { name: 'far/wide.txt', data: 'wide text', stored: true, at: FAR + 100_000, wide: true },
  { name: 'ünï.txt', data: 'a name in UTF-8', at: FAR + 200_000 },
];

const archive = (
  files: ReadonlyMap<string, Uint8Array | string | SparseFile>,
  log: string[] = [],
) => sourceOf(files, log);

/** The bytes that the requests of a log asked for. */
const requested = (log: readonly string[]) =>
  log.reduce((sum, line) => {
    const [, first, last] = /bytes=(\d+)-(\d+)$/.exec(line) ?? [];
    return sum + Number(last) - Number(first) + 1;
  }, 0);

describe('a ZIP64 archive', () => {
  const sparse = zip64Of(ENTRIES, { directoryAt: FAR + 300_000 });

  it('reads the members from their offsets beyond 4 GiB, stored, deflated and with a wide field', async () => {
    const log: string[] = [];
    const zip = await openRemoteZip(ZIP_URL, {
      bytes: sparse.size,
      fetch: archive(new Map([[ZIP_URL, sparse]]), log),
    });
    expect(zip.names).toEqual(ENTRIES.map(({ name }) => name));
    expect((await zip.read('near/stored.txt')).toString()).toBe('stored text');
    expect((await zip.read('far/deflated.txt')).toString()).toBe(TEXT);
    expect((await zip.read('far/wide.txt')).toString()).toBe('wide text');
    expect((await zip.read('ünï.txt')).toString()).toBe('a name in UTF-8');
  });

  it('reads the end, the ZIP64 record, the directory and one range for each member, never the archive', async () => {
    const log: string[] = [];
    const fetch = archive(new Map([[ZIP_URL, sparse]]), log);
    const zip = await openRemoteZip(ZIP_URL, { bytes: sparse.size, fetch });
    expect(log).toHaveLength(3);
    await zip.read('far/deflated.txt');
    await zip.read('near/stored.txt');
    expect(log).toHaveLength(5);
    expect(requested(log)).toBeLessThan(150_000);
    expect(sparse.size).toBeGreaterThan(FAR);
  });

  it('reads an end record that holds 0xffff and 0xffffffff where the values fit', async () => {
    const small = zip64Of(ENTRIES.slice(0, 1), { allSentinels: true });
    const zip = await openRemoteZip(ZIP_URL, {
      bytes: small.size,
      fetch: archive(new Map([[ZIP_URL, small]])),
    });
    expect((await zip.read('near/stored.txt')).toString()).toBe('stored text');
  });

  it('finds a local header with an extra field longer than the first request, by a second one', async () => {
    const long = zip64Of([{ name: 'a.txt', data: 'abc', stored: true, localExtra: 200 }]);
    const log: string[] = [];
    const zip = await openRemoteZip(ZIP_URL, {
      bytes: long.size,
      fetch: archive(new Map([[ZIP_URL, long]]), log),
    });
    const before = log.length;
    expect((await zip.read('a.txt')).toString()).toBe('abc');
    expect(log.length - before).toBe(2);
  });

  it('refuses a member whose bytes changed, by its CRC-32 and size', async () => {
    const changed: SparseFile = {
      size: sparse.size,
      parts: sparse.parts.map(({ at, bytes }) => ({
        at,
        bytes:
          at === 0
            ? Buffer.from(bytes.toString('latin1').replace('stored text', 'stored tent'), 'latin1')
            : bytes,
      })),
    };
    const zip = await openRemoteZip(ZIP_URL, {
      bytes: changed.size,
      fetch: archive(new Map([[ZIP_URL, changed]])),
    });
    await expect(zip.read('near/stored.txt')).rejects.toThrow(
      `the member near/stored.txt of ${ZIP_URL} does not match its recorded size and CRC-32`,
    );
    await expect(zip.read('far/deflated.txt')).resolves.toBeDefined();
  });

  it('refuses a member that the archive does not have', async () => {
    const zip = await openRemoteZip(ZIP_URL, {
      bytes: sparse.size,
      fetch: archive(new Map([[ZIP_URL, sparse]])),
    });
    await expect(zip.read('missing.txt')).rejects.toThrow(`${ZIP_URL} has no member "missing.txt"`);
  });
});

describe('a plain archive', () => {
  const entries = [
    { name: 'folder/', data: '', stored: true },
    { name: 'folder/stored.txt', data: 'stored text', stored: true },
    { name: 'folder/deflated.txt', data: TEXT },
  ];

  it('reads the members behind a comment of the archive', async () => {
    const bytes = zipOf(entries, 'a comment of the archive');
    const zip = await openRemoteZip(ZIP_URL, {
      bytes: bytes.length,
      fetch: archive(new Map([[ZIP_URL, bytes]])),
    });
    expect(zip.names).toEqual(entries.map(({ name }) => name));
    expect((await zip.read('folder/stored.txt')).toString()).toBe('stored text');
    expect((await zip.read('folder/deflated.txt')).toString()).toBe(TEXT);
    expect((await zip.read('folder/')).length).toBe(0);
  });

  it('refuses text that is no archive', async () => {
    const bytes = Buffer.from('not a zip archive at all');
    await expect(
      openRemoteZip(ZIP_URL, { bytes: bytes.length, fetch: archive(new Map([[ZIP_URL, bytes]])) }),
    ).rejects.toThrow('it is no ZIP archive');
  });

  it('refuses a member with a method that it cannot read', async () => {
    const bytes = zipOf([{ name: 'a.txt', data: 'abc', stored: true }]);
    // The method of an entry of the central directory is at offset 10 of the entry.
    bytes.writeUInt16LE(12, bytes.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02])) + 10);
    const zip = await openRemoteZip(ZIP_URL, {
      bytes: bytes.length,
      fetch: archive(new Map([[ZIP_URL, bytes]])),
    });
    await expect(zip.read('a.txt')).rejects.toThrow('uses the compression method 12, not 0 or 8');
  });

  it('checks bytes that it did not read itself against its central directory', async () => {
    const bytes = zipOf([{ name: 'a.txt', data: 'abc', stored: true }]);
    const zip = await openRemoteZip(ZIP_URL, {
      bytes: bytes.length,
      fetch: archive(new Map([[ZIP_URL, bytes]])),
    });
    expect(() => zip.check('a.txt', Buffer.from('abc'))).not.toThrow();
    for (const other of ['abd', 'ab', 'abcd']) {
      expect(() => zip.check('a.txt', Buffer.from(other))).toThrow(
        `the member a.txt of ${ZIP_URL} does not match its recorded size and CRC-32`,
      );
    }
    expect(() => zip.check('b.txt', Buffer.from('abc'))).toThrow(
      `${ZIP_URL} has no member "b.txt"`,
    );
  });
});

describe('a server that fails', () => {
  const bytes = zipOf([{ name: 'a.txt', data: 'abc', stored: true }]);
  const open = (fetch: typeof globalThis.fetch, size = bytes.length) =>
    openRemoteZip(ZIP_URL, { bytes: size, fetch });

  it('stops with the size that it reports when it is not the pinned size', async () => {
    const fetch = archive(new Map([[ZIP_URL, bytes]]));
    await expect(open(fetch, bytes.length + 10)).rejects.toThrow(
      `${ZIP_URL} has ${bytes.length} bytes, not the pinned ${bytes.length + 10}`,
    );
  });

  it('names the status and the ZIP_URL when the archive is gone', async () => {
    await expect(open(archive(new Map()))).rejects.toThrow(
      `remote-zip: ${ZIP_URL} answered 404 to a range request`,
    );
  });

  it('asks for a later run when the server limits the requests', async () => {
    const limited = (async () => new Response('slow down', { status: 429 })) as typeof fetch;
    await expect(open(limited)).rejects.toThrow('answered 429');
    await expect(open(limited)).rejects.toThrow('run the command again later');
  });

  it('refuses a server that sends the whole file for a range request', async () => {
    const whole = (async () => new Response(new Uint8Array(bytes))) as typeof fetch;
    await expect(open(whole)).rejects.toThrow('answered 200 to a range request');
  });

  it('names the ZIP_URL when the connection fails', async () => {
    const down = (async () => {
      throw new TypeError('fetch failed');
    }) as typeof fetch;
    await expect(open(down)).rejects.toThrow(`remote-zip: cannot read ${ZIP_URL}: fetch failed`);
  });

  it('refuses a range that the server answers with other bytes', async () => {
    const wrong = (async () =>
      new Response(new Uint8Array(bytes.subarray(0, 5)), {
        status: 206,
        headers: { 'content-range': `bytes 0-4/${bytes.length}` },
      })) as typeof fetch;
    await expect(open(wrong)).rejects.toThrow('answered bytes');
  });
});

describe('an archive with a cache', () => {
  const DATASET: Dataset = {
    id: 'made-up',
    name: 'A made-up archive',
    host: 'huggingface',
    repo: 'owner/name',
    revision: 'a'.repeat(40),
    license: 'CC-BY-4.0',
    licenseUrl: 'https://example.com/license',
    attribution: 'Made up for a test.',
  };
  const bytes = zipOf([{ name: 'folder/a.wav', data: 'hello world' }]);
  const pinned = { path: 'made-up.zip', sha256: sha256(bytes), bytes: bytes.length };
  const url = sourceUrl(DATASET, pinned.path);

  it('reads a member from the server once, and from the cache after that', async () => {
    await inConversion(async ({ cache }) => {
      const log: string[] = [];
      const opened = await openArchive(DATASET, pinned, {
        cache,
        fetch: sourceOf(new Map([[url, bytes]]), log),
      });
      const first = await opened.member('folder/a.wav');
      expect(first.path).toBe('made-up.zip!/folder/a.wav');
      expect(first.sha256).toBe(sha256('hello world'));
      const requests = log.length;
      expect(await opened.member('folder/a.wav')).toEqual(first);
      expect(log).toHaveLength(requests);
    });
  });

  it.each([
    ['a byte that changed', 'HELLO world'],
    ['a file that is cut', 'hello'],
  ])('refuses a cached member with %s, as it refuses one from the server', async (_what, text) => {
    await inConversion(async ({ cache }) => {
      const opened = await openArchive(DATASET, pinned, {
        cache,
        fetch: sourceOf(new Map([[url, bytes]])),
      });
      const { file } = await opened.member('folder/a.wav');
      await writeFile(file, text);
      await expect(opened.member('folder/a.wav')).rejects.toThrow(
        `the member folder/a.wav of ${url} does not match its recorded size and CRC-32 (delete ${file})`,
      );
    });
  });
});
