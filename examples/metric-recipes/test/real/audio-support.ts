// What the tests of the audio sets share: a ZIP archive made in memory, a fake source that answers
// `fetch`, and the folders of one conversion. No test reads a dataset or calls a model.
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { crc32, deflateRawSync } from 'node:zlib';

export const sha256 = (bytes: string | Uint8Array) =>
  createHash('sha256').update(bytes).digest('hex');

export interface ZipEntry {
  readonly name: string;
  readonly data: Buffer | string;
  /** Store the member without compression. Default: deflate it. */
  readonly stored?: boolean;
}

function words(...fields: readonly (readonly [number, 2 | 4])[]): Buffer {
  const bytes = Buffer.alloc(fields.reduce((sum, [, size]) => sum + size, 0));
  let at = 0;
  for (const [value, size] of fields) {
    if (size === 2) bytes.writeUInt16LE(value, at);
    else bytes.writeUInt32LE(value, at);
    at += size;
  }
  return bytes;
}

/** A ZIP archive with its local headers, central directory and end record. */
export function zipOf(entries: readonly ZipEntry[], comment = ''): Buffer {
  const parts: Buffer[] = [];
  const directory: Buffer[] = [];
  let offset = 0;
  for (const entry of entries) {
    const data = Buffer.from(entry.data);
    const method = entry.stored === true ? 0 : 8;
    const packed = method === 0 ? data : deflateRawSync(data);
    const name = Buffer.from(entry.name, 'utf8');
    const shared = [
      [20, 2],
      [0, 2],
      [method, 2],
      [0, 2],
      [0x21, 2],
      [crc32(data), 4],
      [packed.length, 4],
      [data.length, 4],
      [name.length, 2],
      [0, 2],
    ] as const;
    const local = Buffer.concat([words([0x04034b50, 4], ...shared), name, packed]);
    parts.push(local);
    directory.push(
      Buffer.concat([
        words([0x02014b50, 4], [20, 2], ...shared, [0, 2], [0, 2], [0, 2], [0, 4], [offset, 4]),
        name,
      ]),
    );
    offset += local.length;
  }
  const central = Buffer.concat(directory);
  const end = words(
    [0x06054b50, 4],
    [0, 2],
    [0, 2],
    [entries.length, 2],
    [entries.length, 2],
    [central.length, 4],
    [offset, 4],
    [Buffer.byteLength(comment), 2],
  );
  return Buffer.concat([...parts, central, end, Buffer.from(comment)]);
}

/** A `fetch` that answers the URLs of a map with their bytes, and any other URL with 404. */
export function sourceOf(files: ReadonlyMap<string, Uint8Array | string>): typeof fetch {
  return (async (input: string | URL | Request) => {
    const body = files.get(String(input));
    return body === undefined
      ? new Response('not found', { status: 404 })
      : new Response(Buffer.from(body));
  }) as typeof fetch;
}

export interface Folders {
  readonly cache: string;
  readonly samples: string;
  readonly manifests: string;
  readonly results: string;
}

/** Runs `use` with the four folders of one conversion, and removes them after it. */
export async function inConversion<T>(use: (folders: Folders) => Promise<T>): Promise<T> {
  const root = await mkdtemp(join(tmpdir(), 'trialkit-audio-'));
  try {
    return await use({
      cache: join(root, 'cache'),
      samples: join(root, 'samples'),
      manifests: join(root, 'manifests'),
      results: join(root, 'results'),
    });
  } finally {
    // A reader that was stopped can still hold its folder for a moment on Windows.
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
}
