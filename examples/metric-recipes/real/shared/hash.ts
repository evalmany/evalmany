import { createHash } from 'node:crypto';

/** The SHA-256 of a text or of bytes as lowercase hexadecimal. */
export const sha256 = (bytes: string | Uint8Array) =>
  createHash('sha256').update(bytes).digest('hex');
