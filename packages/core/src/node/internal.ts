/** Node-only helpers for evalmany packages using the same release of core. */
import { realpathSync } from 'node:fs';
import { relative as lexicalRelative, resolve, sep } from 'node:path';

export { discoverJsonlFiles } from './discover.js';

/** A runner can expand a Windows 8.3 name that the working directory still uses. */
export function relative(from: string, to: string): string {
  const path = lexicalRelative(from, to);
  if (sep !== '\\' || !(path === '..' || path.startsWith('..\\'))) return path;
  return lexicalRelative(expandAlias(from), expandAlias(to));
}

function expandAlias(path: string): string {
  if (!path.includes('~')) return path;
  const absolute = resolve(path);
  // Resolve through the last short component only. A planned file need not exist yet.
  const end = absolute.indexOf(sep, absolute.lastIndexOf('~'));
  const prefix = end < 0 ? absolute : absolute.slice(0, end);
  try {
    return realpathSync.native(prefix) + absolute.slice(prefix.length);
  } catch {
    // A literal tilde can also occur in a path that does not exist.
    return path;
  }
}
