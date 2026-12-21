// What the tests of the audio sets share: a ZIP archive made in memory (also a ZIP64 archive with
// members beyond 4 GiB), a fake source that answers `fetch` and range requests, and the folders of one
// conversion. No test reads a dataset or calls a model.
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

function words(...fields: readonly (readonly [number, 2 | 4 | 8])[]): Buffer {
  const bytes = Buffer.alloc(fields.reduce((sum, [, size]) => sum + size, 0));
  let at = 0;
  for (const [value, size] of fields) {
    if (size === 2) bytes.writeUInt16LE(value, at);
    else if (size === 4) bytes.writeUInt32LE(value, at);
    else bytes.writeBigUInt64LE(BigInt(value), at);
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

/**
 * A file of any size that a test lays out part by part: the parts exist at their offsets and the rest
 * reads as zeros. A ZIP64 archive can then keep a member beyond 4 GiB without 4 GiB of bytes.
 */
export interface SparseFile {
  readonly size: number;
  readonly parts: readonly { readonly at: number; readonly bytes: Buffer }[];
}

export interface Zip64Entry extends ZipEntry {
  /** The offset of the member. Default: right after the member before it. */
  readonly at?: number;
  /** Write the sizes and the offset in the ZIP64 field. Default: only an offset beyond 4 GiB. */
  readonly wide?: boolean;
  /** The bytes of an unknown extra field in the local header, at least 4. Default: none. */
  readonly localExtra?: number;
}

export interface Zip64Options {
  /** The offset of the central directory. Default: after the last member. */
  readonly directoryAt?: number;
  /** Write 0xffff and 0xffffffff in the end record, also for a count and a size that fit. */
  readonly allSentinels?: boolean;
  readonly comment?: string;
}

const UNSET = 0xffffffff;

/** A member as `localEntryOf` makes it. */
interface LocalEntry {
  readonly data: Buffer;
  readonly method: number;
  readonly packed: Buffer;
  readonly name: Buffer;
  /** The local header, the name, the extra field and the packed bytes. */
  readonly local: Buffer;
}

/** The member as a local header with its name, its extra field and its packed bytes. */
function localEntryOf(entry: Zip64Entry): LocalEntry {
  const data = Buffer.from(entry.data);
  const method = entry.stored === true ? 0 : 8;
  const packed = method === 0 ? data : deflateRawSync(data);
  const name = Buffer.from(entry.name, 'utf8');
  const extra =
    entry.localExtra === undefined
      ? Buffer.alloc(0)
      : Buffer.concat([
          words([0xcafe, 2], [entry.localExtra - 4, 2]),
          Buffer.alloc(entry.localExtra - 4),
        ]);
  const local = Buffer.concat([
    words(
      [0x04034b50, 4],
      [20, 2],
      [0, 2],
      [method, 2],
      [0, 2],
      [0x21, 2],
      [crc32(data), 4],
      [packed.length, 4],
      [data.length, 4],
      [name.length, 2],
      [extra.length, 2],
    ),
    name,
    extra,
    packed,
  ]);
  return { data, method, packed, name, local };
}

const orSentinel = (value: number, sentinel: number, when: boolean): number =>
  when ? sentinel : value;

/** The entry of the central directory for a member at `at`. */
function directoryEntryOf(entry: Zip64Entry, made: LocalEntry, at: number): Buffer {
  const { data, method, packed, name } = made;
  const wide = entry.wide === true;
  const far = at >= UNSET;
  let extra: Buffer = Buffer.alloc(0);
  if (wide) extra = words([1, 2], [24, 2], [data.length, 8], [packed.length, 8], [at, 8]);
  else if (far) extra = words([1, 2], [8, 2], [at, 8]);
  return Buffer.concat([
    words(
      [0x02014b50, 4],
      [45, 2],
      [45, 2],
      [0, 2],
      [method, 2],
      [0, 2],
      [0x21, 2],
      [crc32(data), 4],
      [orSentinel(packed.length, UNSET, wide), 4],
      [orSentinel(data.length, UNSET, wide), 4],
      [name.length, 2],
      [extra.length, 2],
      [0, 2],
      [0, 2],
      [0, 2],
      [0, 4],
      [orSentinel(at, UNSET, wide || far), 4],
    ),
    name,
    extra,
  ]);
}

/** The ZIP64 end record, its locator and the end record of the archive. */
function endRecordsOf(count: number, size: number, directoryAt: number, options: Zip64Options) {
  const comment = Buffer.from(options.comment ?? '');
  const all = options.allSentinels === true;
  return Buffer.concat([
    words(
      [0x06064b50, 4],
      [44, 8],
      [45, 2],
      [45, 2],
      [0, 4],
      [0, 4],
      [count, 8],
      [count, 8],
      [size, 8],
      [directoryAt, 8],
    ),
    words([0x07064b50, 4], [0, 4], [directoryAt + size, 8], [1, 4]),
    words(
      [0x06054b50, 4],
      [0, 2],
      [0, 2],
      [orSentinel(count, 0xffff, all), 2],
      [orSentinel(count, 0xffff, all), 2],
      [orSentinel(size, UNSET, all), 4],
      [orSentinel(directoryAt, UNSET, all || directoryAt >= UNSET), 4],
      [comment.length, 2],
    ),
    comment,
  ]);
}

/** A ZIP64 archive: the members at their offsets, the central directory, and the ZIP64 end records. */
export function zip64Of(entries: readonly Zip64Entry[], options: Zip64Options = {}): SparseFile {
  const parts: { at: number; bytes: Buffer }[] = [];
  const directory: Buffer[] = [];
  let next = 0;
  for (const entry of entries) {
    const made = localEntryOf(entry);
    const at = entry.at ?? next;
    parts.push({ at, bytes: made.local });
    next = at + made.local.length;
    directory.push(directoryEntryOf(entry, made, at));
  }
  const directoryAt = options.directoryAt ?? next;
  const central = Buffer.concat(directory);
  const recordAt = directoryAt + central.length;
  const tail = endRecordsOf(entries.length, central.length, directoryAt, options);
  return {
    size: recordAt + tail.length,
    parts: [...parts, { at: directoryAt, bytes: central }, { at: recordAt, bytes: tail }],
  };
}

/** The bytes `start` to `end` (inclusive) of a sparse file: zeros where no part exists. */
function sliceOf(file: SparseFile, start: number, end: number): Buffer<ArrayBuffer> {
  const slice = Buffer.alloc(end - start + 1);
  for (const { at, bytes } of file.parts) {
    const from = Math.max(start, at);
    const to = Math.min(end + 1, at + bytes.length);
    if (from < to) bytes.copy(slice, from - start, from - at, to - at);
  }
  return slice;
}

const isSparse = (body: Uint8Array | string | SparseFile): body is SparseFile =>
  typeof body === 'object' && 'parts' in body;

/** The answer to a range request for a file: the bytes of the range with the status 206. */
function rangeOf(file: SparseFile, range: string): Response {
  const [first, last] = /^bytes=(\d+)-(\d+)$/.exec(range)?.slice(1).map(Number) ?? [];
  if (first === undefined || last === undefined || first >= file.size) {
    return new Response('range not satisfiable', { status: 416 });
  }
  const end = Math.min(last, file.size - 1);
  return new Response(sliceOf(file, first, end), {
    status: 206,
    headers: { 'content-range': `bytes ${first}-${end}/${file.size}` },
  });
}

/**
 * A `fetch` that answers the URLs of a map with their bytes, and any other URL with 404. A request
 * with a `Range` header gets the bytes of that range with the status 206, and `requests` gets one
 * line for each request: the URL, and the range when there is one.
 */
export function sourceOf(
  files: ReadonlyMap<string, Uint8Array | string | SparseFile>,
  requests: string[] = [],
): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const body = files.get(url);
    const range = new Headers(init?.headers).get('range');
    requests.push(range === null ? url : `${url} ${range}`);
    if (body === undefined) return new Response('not found', { status: 404 });
    if (range === null) {
      if (isSparse(body)) throw new Error(`${url} needs a range`);
      return new Response(Buffer.from(body));
    }
    const bytes = isSparse(body) ? body : Buffer.from(body);
    return rangeOf(
      Buffer.isBuffer(bytes) ? { size: bytes.length, parts: [{ at: 0, bytes }] } : bytes,
      range,
    );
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
