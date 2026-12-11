// A rerun of an earlier conversion ("Group and cap" in the conversion rules of spec/calibration.md):
// the name of its new rule, its counts, and, for a rerun on fresh data, the groups of the earlier
// committed manifest that the new splits leave out.
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describeValue, isPlainObject } from '@trialkit/core/util';

const MANIFESTS = fileURLToPath(new URL('../manifests/', import.meta.url));

/** The groups of an earlier manifest, which a rerun on fresh data leaves out. */
export interface Earlier {
  /** The name of the earlier manifest, recorded in `rules.earlier`. */
  readonly manifest: string;
  /** The groups of its fixture of the same recipe. */
  readonly groups: ReadonlySet<string>;
}

/** What a rerun changes: the `<name>@<version>` of its rule, its counts and, for fresh data, `earlier`. */
export interface Rerun<Counts> {
  readonly mapping: string;
  readonly perLabel: Counts;
  readonly earlier?: Earlier | undefined;
}

/** The groups of the cases of `recipe` in the committed manifest `manifest`. */
export async function readEarlier(manifest: string, recipe: string): Promise<Earlier> {
  const file: unknown = JSON.parse(await readFile(join(MANIFESTS, `${manifest}.json`), 'utf8'));
  const fixtures = isPlainObject(file) && Array.isArray(file['fixtures']) ? file['fixtures'] : [];
  const found = fixtures.find((one) => isPlainObject(one) && one['recipe'] === recipe);
  if (!(isPlainObject(found) && Array.isArray(found['cases']))) {
    throw new TypeError(`earlier: the manifest ${manifest} has no fixture of the recipe ${recipe}`);
  }
  const groups = found['cases'].map((one) => {
    const group: unknown = isPlainObject(one) ? one['group'] : undefined;
    if (typeof group !== 'string') {
      throw new TypeError(`earlier: a case of ${manifest} has the group ${describeValue(group)}`);
    }
    return group;
  });
  return { manifest, groups: new Set(groups) };
}

/** The line of `rules` for a rerun on fresh data, or nothing. */
export const earlierRule = (earlier: Earlier | undefined) =>
  earlier === undefined
    ? {}
    : { earlier: { manifest: earlier.manifest, groupsLeftOut: earlier.groups.size } };
