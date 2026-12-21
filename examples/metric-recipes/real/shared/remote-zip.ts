// A ZIP archive that is too big to download, read by HTTP range: first its central directory, then
// each member that a converter asks for. It reads ZIP64 archives, checks that the archive has the
// size that the converter pins, and checks the size and the CRC-32 of each member that it returns
// and of each member that its caller holds (`check`).
import { describeValue, errorMessage } from '@trialkit/core/util';
import { checkMember, type Member, unpackMember } from './zip.ts';

const END_RECORD = 0x06054b50;
const ZIP64_LOCATOR = 0x07064b50;
const ZIP64_END_RECORD = 0x06064b50;
const DIRECTORY_ENTRY = 0x02014b50;
const LOCAL_ENTRY = 0x04034b50;
const ZIP64_FIELD = 0x0001;
const UNSET = 0xffffffff;
/** The end record, a ZIP64 locator before it and a comment of up to 65,535 bytes after it. */
const TAIL_BYTES = 22 + 20 + 0xffff;
/**
 * The local header of a member is 30 bytes, its name and an extra field. One request reads the
 * header and the data when the extra field is at most this long; a longer one takes a second request.
 */
const LOCAL_EXTRA_BYTES = 64;

/** An archive that stays on its server: the names of its members, and a read of one member. */
export interface RemoteZip {
  /** The names of the members, in the order of the central directory. A folder ends with `/`. */
  readonly names: readonly string[];
  /** The bytes of one member. Throws for a missing name, an unknown method or a failed check. */
  read(name: string): Promise<Buffer>;
  /**
   * Throws unless `data` has the size and the CRC-32 that the central directory records for the
   * member: the check that `read` applies to the bytes that it returns, for bytes held elsewhere.
   */
  check(name: string, data: Uint8Array): void;
}

export interface RemoteZipOptions {
  /** The size of the archive in bytes. A server that reports another size stops the run. */
  bytes: number;
  /** Replaces `fetch`, for tests. */
  fetch?: typeof fetch | undefined;
}

type Entry = Member & { readonly nameBytes: number };
type Read = (start: number, length: number) => Promise<Buffer>;

function u64(bytes: Buffer, at: number, where: string): number {
  const value = bytes.readBigUInt64LE(at);
  if (value > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new Error(`${where} has the number ${value}, which is too large`);
  }
  return Number(value);
}

/** One range request: the bytes that the server sends, the range that it names and its total size. */
async function fetchRange(url: string, start: number, end: number, fetcher: typeof fetch) {
  let response: Response;
  try {
    response = await fetcher(url, {
      headers: { range: `bytes=${start}-${end}`, 'user-agent': 'trialkit-calibration' },
    });
  } catch (error) {
    throw new Error(`remote-zip: cannot read ${url}: ${errorMessage(error)}`, { cause: error });
  }
  if (response.status !== 206) {
    const later =
      response.status === 429 ? ': the server limits requests; run the command again later' : '';
    throw new Error(`remote-zip: ${url} answered ${response.status} to a range request${later}`);
  }
  const named = response.headers.get('content-range');
  const range = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(named ?? '');
  if (range === null) {
    throw new Error(`remote-zip: ${url} sent the Content-Range ${describeValue(named)}`);
  }
  return {
    bytes: Buffer.from(await response.arrayBuffer()),
    start: Number(range[1]),
    end: Number(range[2]),
    total: Number(range[3]),
  };
}

/** Where the central directory is: from the end record and, for a ZIP64 archive, its extra record. */
async function locateDirectory(tail: Buffer, read: Read, url: string) {
  let at = tail.length - 22;
  const endsHere = (position: number) =>
    tail.readUInt32LE(position) === END_RECORD &&
    position + 22 + tail.readUInt16LE(position + 20) === tail.length;
  while (at >= 0 && !endsHere(at)) at -= 1;
  if (at < 0)
    throw new Error(`remote-zip: ${url} has no end of central directory: it is no ZIP archive`);
  const found = {
    count: tail.readUInt16LE(at + 10),
    size: tail.readUInt32LE(at + 12),
    offset: tail.readUInt32LE(at + 16),
  };
  if (found.count !== 0xffff && found.size !== UNSET && found.offset !== UNSET) return found;
  if (at < 20 || tail.readUInt32LE(at - 20) !== ZIP64_LOCATOR) {
    throw new Error(`remote-zip: ${url} is a ZIP64 archive without a ZIP64 locator`);
  }
  const where = `remote-zip: the ZIP64 end record of ${url}`;
  const record = await read(u64(tail, at - 12, where), 56);
  if (record.readUInt32LE(0) !== ZIP64_END_RECORD) {
    throw new Error(`${where} is not where its locator says`);
  }
  return {
    count: u64(record, 32, where),
    size: u64(record, 40, where),
    offset: u64(record, 48, where),
  };
}

/** The data of the ZIP64 field in the extra data of an entry. */
function zip64Field(extra: Buffer, where: string): Buffer {
  for (let at = 0; at + 4 <= extra.length; at += 4 + extra.readUInt16LE(at + 2)) {
    if (extra.readUInt16LE(at) === ZIP64_FIELD) {
      return extra.subarray(at + 4, at + 4 + extra.readUInt16LE(at + 2));
    }
  }
  throw new Error(`${where} writes a number as 0xffffffff and has no ZIP64 field`);
}

/**
 * The size, the packed size and the offset of an entry. An entry writes a number that does not fit
 * in 32 bits as 0xffffffff, and the ZIP64 field holds those numbers in that order.
 */
function entryNumbers(
  numbers: readonly [number, number, number],
  extra: Buffer,
  where: string,
): [number, number, number] {
  if (!numbers.includes(UNSET)) return [...numbers];
  const field = zip64Field(extra, where);
  let used = 0;
  const read = (value: number) => {
    if (value !== UNSET) return value;
    if (8 * (used + 1) > field.length) throw new Error(`${where} has a short ZIP64 field`);
    used += 1;
    return u64(field, 8 * (used - 1), where);
  };
  const [size, packed, offset] = numbers;
  return [read(size), read(packed), read(offset)];
}

function parseDirectory(bytes: Buffer, count: number, url: string): Map<string, Entry> {
  const entries = new Map<string, Entry>();
  let at = 0;
  for (let index = 0; index < count; index += 1) {
    if (at + 46 > bytes.length || bytes.readUInt32LE(at) !== DIRECTORY_ENTRY) {
      throw new Error(`remote-zip: ${url} has a damaged central directory at member ${index + 1}`);
    }
    const nameBytes = bytes.readUInt16LE(at + 28);
    const extraBytes = bytes.readUInt16LE(at + 30);
    const name = bytes.toString('utf8', at + 46, at + 46 + nameBytes);
    const where = `remote-zip: the member ${name} of ${url}`;
    if (entries.has(name)) throw new Error(`${where} is listed twice`);
    const [size, compressedSize, offset] = entryNumbers(
      [bytes.readUInt32LE(at + 24), bytes.readUInt32LE(at + 20), bytes.readUInt32LE(at + 42)],
      bytes.subarray(at + 46 + nameBytes, at + 46 + nameBytes + extraBytes),
      where,
    );
    entries.set(name, {
      method: bytes.readUInt16LE(at + 10),
      crc: bytes.readUInt32LE(at + 16),
      compressedSize,
      size,
      offset,
      nameBytes,
    });
    at += 46 + nameBytes + extraBytes + bytes.readUInt16LE(at + 32);
  }
  return entries;
}

/**
 * Opens the archive at `url` by reading its end and its central directory: two requests, or three
 * for a ZIP64 archive. The server must answer range requests and report the size that `bytes` pins.
 */
export async function openRemoteZip(url: string, options: RemoteZipOptions): Promise<RemoteZip> {
  const { bytes: total, fetch: fetcher = fetch } = options;
  /** `length` bytes from `start`, as far as the archive goes. */
  const read: Read = async (start, length) => {
    const end = Math.min(start + length, total) - 1;
    const found = await fetchRange(url, start, end, fetcher);
    if (found.total !== total) {
      throw new Error(`remote-zip: ${url} has ${found.total} bytes, not the pinned ${total}`);
    }
    if (found.start !== start || found.end !== end || found.bytes.length !== end - start + 1) {
      throw new Error(
        `remote-zip: ${url} answered bytes ${start}-${end} with ${found.bytes.length} bytes of ${found.start}-${found.end}`,
      );
    }
    return found.bytes;
  };
  const tailStart = Math.max(0, total - TAIL_BYTES);
  const directory = await locateDirectory(await read(tailStart, total - tailStart), read, url);
  const entries = parseDirectory(
    await read(directory.offset, directory.size),
    directory.count,
    url,
  );
  /** The entry of a member, and the start of the message of a refusal about it. */
  const find = (name: string) => {
    const entry = entries.get(name);
    if (entry === undefined) {
      throw new Error(`remote-zip: ${url} has no member ${describeValue(name)}`);
    }
    return { entry, where: `remote-zip: the member ${name} of ${url}` };
  };
  return {
    names: [...entries.keys()],
    async read(name) {
      const { entry, where } = find(name);
      let bytes = await read(
        entry.offset,
        30 + entry.nameBytes + LOCAL_EXTRA_BYTES + entry.compressedSize,
      );
      if (bytes.length < 30 || bytes.readUInt32LE(0) !== LOCAL_ENTRY) {
        throw new Error(`${where} has no local header at its offset`);
      }
      const start = 30 + bytes.readUInt16LE(26) + bytes.readUInt16LE(28);
      if (bytes.length < start + entry.compressedSize) {
        bytes = await read(entry.offset, start + entry.compressedSize);
      }
      return unpackMember(bytes.subarray(start, start + entry.compressedSize), entry, where);
    },
    check(name, data) {
      const { entry, where } = find(name);
      checkMember(data, entry, where);
    },
  };
}
