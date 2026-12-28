/** Node-only helpers for evalmany packages using the same release of core. */
import { lstatSync, realpathSync } from 'node:fs';
import { basename, relative as lexicalRelative, resolve, sep } from 'node:path';

export { discoverJsonlFiles } from './discover.js';

/** A runner can expand a Windows 8.3 name that the working directory still uses. */
export function relative(from: string, to: string): string {
  const path = lexicalRelative(from, to);
  if (sep !== '\\' || !(path === '..' || path.startsWith('..\\'))) return path;
  return lexicalRelative(expandAlias(from), expandAlias(to));
}

function expandAlias(path: string): string {
  // A parent segment can cancel a short name, or a relative path can inherit one.
  const absolute = resolve(path);
  if (!/~\d/.test(absolute)) return absolute;
  // Expand only the component in question, not a link on the way to it.
  return absolute.replace(/[^\\]+/g, (name: string, offset: number) => {
    if (!/~\d/.test(name)) return name;
    const prefix = absolute.slice(0, offset + name.length);
    try {
      if (lstatSync(prefix).isSymbolicLink()) return name;
      const expanded = basename(realpathSync.native(prefix));
      return expanded.toLowerCase() === name.toLowerCase() ? name : expanded;
    } catch {
      // A planned file or a missing directory has no short name to expand.
      return name;
    }
  });
}
