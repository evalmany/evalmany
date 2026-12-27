import { isPlainObject } from '@evalmany/core/util';
import { fieldsProblem } from './reply.js';

export interface TextPart {
  readonly type: 'text';
  readonly text: string;
}

export interface ImagePart {
  readonly type: 'image';
  readonly mediaType: 'image/png' | 'image/jpeg';
  readonly bytes: Uint8Array;
}

export type VisionPart = TextPart | ImagePart;

function pngHeader(bytes: Uint8Array): boolean {
  if (bytes.length < 33) return false;
  const header = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return (
    header.getUint32(0) === 0x89504e47 &&
    header.getUint32(4) === 0x0d0a1a0a &&
    header.getUint32(8) === 13 &&
    header.getUint32(12) === 0x49484452 &&
    header.getUint32(16) !== 0 &&
    header.getUint32(20) !== 0
  );
}

// SOF markers have a two-byte height and width; C4, C8 and CC are not frame headers.
function jpegFrame(marker: number): boolean {
  return marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
}

function jpegDimensions(header: DataView, offset: number, size: number): boolean {
  return size >= 8 && header.getUint16(offset + 3) !== 0 && header.getUint16(offset + 5) !== 0;
}

function jpegHeader(bytes: Uint8Array): boolean {
  if (bytes[0] !== 0xff || bytes[1] !== 0xd8) return false;
  const header = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let offset = 2;
  while (offset + 3 < bytes.length && bytes[offset++] === 0xff) {
    while (bytes[offset] === 0xff) offset++;
    const marker = bytes[offset++] ?? 0;
    if (marker === 0 || marker === 0xda || marker === 0xd9 || offset + 2 > bytes.length) break;
    const size = header.getUint16(offset);
    if (size < 2 || offset + size > bytes.length) break;
    if (jpegFrame(marker)) return jpegDimensions(header, offset, size);
    offset += size;
  }
  return false;
}

export type InvalidPart = (place: string, rule: string) => never;

export function imagePart(
  raw: unknown,
  place: string,
  invalid: InvalidPart,
  copyBytes: boolean,
): ImagePart {
  if (
    !isPlainObject(raw) ||
    raw['type'] !== 'image' ||
    fieldsProblem(raw, ['type', 'mediaType', 'bytes'])
  )
    return invalid(place, 'an image part with type, mediaType and bytes');
  const mediaType = raw['mediaType'];
  if (mediaType !== 'image/png' && mediaType !== 'image/jpeg')
    return invalid(`${place}.mediaType`, 'image/png or image/jpeg');
  const bytes = raw['bytes'];
  if (!ArrayBuffer.isView(bytes) || Object.prototype.toString.call(bytes) !== '[object Uint8Array]')
    return invalid(`${place}.bytes`, 'a Uint8Array');
  const view = bytes as Uint8Array;
  if (!(mediaType === 'image/png' ? pngHeader(view) : jpegHeader(view)))
    return invalid(`${place}.bytes`, `a matching ${mediaType} header with positive dimensions`);
  return { type: 'image', mediaType, bytes: copyBytes ? new Uint8Array(view) : view };
}

export function visionPart(
  raw: unknown,
  place: string,
  invalid: InvalidPart,
  copyBytes: boolean,
): VisionPart {
  if (isPlainObject(raw) && raw['type'] === 'text') {
    const text = raw['text'];
    if (typeof text !== 'string' || !text.isWellFormed() || fieldsProblem(raw, ['type', 'text']))
      return invalid(place, 'a text part with type and Unicode text');
    return { type: 'text', text };
  }
  return imagePart(raw, place, invalid, copyBytes);
}
