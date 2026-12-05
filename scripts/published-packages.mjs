// The packages that npm publishes. `verify-packages.mjs` and `api-surface.mjs` read the same list.
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * The packages under `packages/` that npm publishes: not a private package (`studio`, in
 * development), so nothing packs, installs or lists that one.
 */
export function publishedPackages(root = '.') {
  return readdirSync(join(root, 'packages'), { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort()
    .map((name) => join(root, 'packages', name))
    .map((dir) => ({ dir, pkg: JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) }))
    .filter(({ pkg }) => pkg.private !== true);
}
