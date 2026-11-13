// Your changes: how the config and the cases of the page differ from the saved ones.

import { canonicalJson } from '@trialkit/core/util';
import type { JsonObject } from '../protocol.js';
import { caseRows } from '../value-diff.js';
import { type PageState, rowId } from './state.js';

/** What the page says about a case row that differs from the saved cases. */
export type CaseMark = 'new' | 'edited';

export interface SavedChanges {
  /** The config fields that differ from the saved config. A field that only one of them has differs. */
  fields: ReadonlySet<string>;
  /** For each case row of the page: `new` when no saved case has its id, `edited` when the saved case with its id differs. */
  marks: readonly (CaseMark | undefined)[];
  /** The number of saved cases that no row of the page has. */
  removed: number;
}

function changedFields(saved: JsonObject, current: JsonObject): Set<string> {
  const keys = new Set([...Object.keys(current), ...Object.keys(saved)]);
  return new Set(
    [...keys].filter(
      (key) =>
        Object.hasOwn(saved, key) !== Object.hasOwn(current, key) ||
        canonicalJson(saved[key]) !== canonicalJson(current[key]),
    ),
  );
}

/** Rows are compared as the case validator returns them, so that an absent `expected` equals `null`. */
function changedRows(
  saved: readonly JsonObject[],
  current: readonly JsonObject[],
): Pick<SavedChanges, 'marks' | 'removed'> {
  const before = new Map(caseRows(saved).map((row) => [rowId(row), canonicalJson(row)]));
  const rows = caseRows(current);
  const ids = new Set(rows.map(rowId));
  const marks = rows.map((row): CaseMark | undefined => {
    const was = before.get(rowId(row));
    if (was === undefined) return 'new';
    return was === canonicalJson(row) ? undefined : 'edited';
  });
  return { marks, removed: [...before.keys()].filter((id) => !ids.has(id)).length };
}

/**
 * How the config and the cases differ from the saved ones, or `undefined` while the form is not
 * valid: the page then holds the text of the form, not values to compare. Cases that cannot be
 * edited never differ.
 */
export function pageChanges({ loaded, form, config, cases }: PageState): SavedChanges | undefined {
  if (!loaded || form !== undefined) return undefined;
  const rows = loaded.casesEditable
    ? changedRows(loaded.cases, cases)
    : { marks: cases.map(() => undefined), removed: 0 };
  return { fields: changedFields(loaded.config, config), ...rows };
}

/**
 * `Same as saved`, or how many config fields and cases changed from the saved ones. A case that is
 * new, edited or removed counts.
 */
export function changeSummary({ fields, marks, removed }: SavedChanges): string {
  const counts: [number, string][] = [
    [fields.size, 'config field'],
    [removed + marks.filter((mark) => mark !== undefined).length, 'case'],
  ];
  if (counts.every(([total]) => total === 0)) return 'Same as saved';
  const parts = counts.map(([total, noun]) => `${total} ${noun}${total === 1 ? '' : 's'}`);
  return `${parts.join(' and ')} changed from saved`;
}
