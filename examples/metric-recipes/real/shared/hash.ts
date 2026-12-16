import { createHash } from 'node:crypto';

/** The SHA-256 of a text or of bytes as lowercase hexadecimal. */
export const sha256 = (bytes: string | Uint8Array) =>
  createHash('sha256').update(bytes).digest('hex');

/** One SHA-256 for a set of files: the hash of the lines `<sha256>  <path>`, in the order of the paths. */
export const digestOf = (files: readonly { path: string; sha256: string }[]) =>
  sha256(
    [...files]
      .sort((a, b) => (a.path < b.path ? -1 : 1))
      .map((file) => `${file.sha256}  ${file.path}\n`)
      .join(''),
  );
