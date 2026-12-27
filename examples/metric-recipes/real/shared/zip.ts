// The members of a ZIP archive that a converter reads: the audio sets keep their recordings and
// annotations in archives. It reads the central directory, and the stored and the deflated members
// that a standard tool writes; it checks the size and the CRC-32 of each member that it returns.
import { readFile } from 'node:fs/promises';
import { crc32, inflateRawSync } from 'node:zlib';
import { describeValue } from '@evalmany/core/util';

const END_OF_DIRECTORY = 0x06054b50;
const DIRECTORY_ENTRY = 0x02014b50;
const LOCAL_ENTRY = 0x04034b50;
/** The end record is 22 bytes and a comment of up to 65,535 bytes follows it. */
const END_RECORD_WINDOW = 22 + 0xffff;
const STORED = 0;
const DEFLATED = 8;

/** What a central directory entry says about a member. */
export interface Member {
  readonly method: number;
  readonly crc: number;
  readonly compressedSize: number;
  readonly size: number;
  readonly offset: number;
}

/** An archive in memory: the names of its members, and a read of one member. */
export interface Zip {
  /** The names of the members, in the order of the central directory. A folder ends with `/`. */
  readonly names: readonly string[];
  /** The bytes of one member. Throws for a missing name, an unknown method or a failed check. */
  read(name: string): Buffer;
}

function findEndRecord(bytes: Buffer, file: string): number {
  const lowest = Math.max(0, bytes.length - END_RECORD_WINDOW);
  for (let at = bytes.length - 22; at >= lowest; at -= 1) {
    if (bytes.readUInt32LE(at) === END_OF_DIRECTORY) return at;
  }
  throw new Error(`zip: ${file} has no end of central directory: it is no ZIP archive`);
}

function readDirectory(bytes: Buffer, file: string): Map<string, Member> {
  const end = findEndRecord(bytes, file);
  const count = bytes.readUInt16LE(end + 10);
  let at = bytes.readUInt32LE(end + 16);
  if (count === 0xffff || at === 0xffffffff) {
    throw new Error(`zip: ${file} is a ZIP64 archive, which this reader does not support`);
  }
  const members = new Map<string, Member>();
  for (let index = 0; index < count; index += 1) {
    if (bytes.readUInt32LE(at) !== DIRECTORY_ENTRY) {
      throw new Error(`zip: ${file} has a damaged central directory at member ${index + 1}`);
    }
    const nameLength = bytes.readUInt16LE(at + 28);
    const name = bytes.toString('utf8', at + 46, at + 46 + nameLength);
    if (members.has(name)) throw new Error(`zip: ${file} has the member ${name} twice`);
    members.set(name, {
      method: bytes.readUInt16LE(at + 10),
      crc: bytes.readUInt32LE(at + 16),
      compressedSize: bytes.readUInt32LE(at + 20),
      size: bytes.readUInt32LE(at + 24),
      offset: bytes.readUInt32LE(at + 42),
    });
    at += 46 + nameLength + bytes.readUInt16LE(at + 30) + bytes.readUInt16LE(at + 32);
  }
  return members;
}

/** Throws unless `data` has the size and the CRC-32 that the directory records for the member. */
export function checkMember(data: Uint8Array, member: Member, where: string): void {
  if (data.length !== member.size || crc32(data) !== member.crc) {
    throw new Error(`${where} does not match its recorded size and CRC-32`);
  }
}

/**
 * The bytes of a member from its packed bytes: a deflated member is inflated, and the size and the
 * CRC-32 of the result must be those of the directory. `where` starts the message of a refusal.
 */
export function unpackMember(packed: Buffer, member: Member, where: string): Buffer {
  if (member.method !== STORED && member.method !== DEFLATED) {
    throw new Error(`${where} uses the compression method ${member.method}, not 0 or 8`);
  }
  const data = member.method === STORED ? packed : inflateRawSync(packed);
  checkMember(data, member, where);
  return data;
}

function readMember(bytes: Buffer, file: string, name: string, member: Member): Buffer {
  const where = `zip: the member ${name} of ${file}`;
  if (bytes.readUInt32LE(member.offset) !== LOCAL_ENTRY) {
    throw new Error(`${where} has no local header at its offset`);
  }
  const start =
    member.offset +
    30 +
    bytes.readUInt16LE(member.offset + 26) +
    bytes.readUInt16LE(member.offset + 28);
  return unpackMember(bytes.subarray(start, start + member.compressedSize), member, where);
}

/** Reads an archive from a file. The whole archive stays in memory: the archives here are small. */
export async function openZip(file: string): Promise<Zip> {
  const bytes = await readFile(file);
  const members = readDirectory(bytes, file);
  return {
    names: [...members.keys()],
    read(name) {
      const member = members.get(name);
      if (member === undefined) {
        throw new Error(`zip: ${file} has no member ${describeValue(name)}`);
      }
      return readMember(bytes, file, name, member);
    },
  };
}
