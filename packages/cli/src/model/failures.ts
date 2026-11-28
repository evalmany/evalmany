import type { HistoryRun } from '../read/types.js';
import { compareNames } from '../util.js';
import type { ErrorEvidence, FailureCategory, GateReasons, NotCompared } from './types.js';

export const FAILURE_CATEGORIES: readonly FailureCategory[] = [
  'quality-regression',
  'errors-infrastructure',
  'errors-misuse',
  'errors-unclassified',
  'coverage',
  'cost',
];

/** Keep recorded evidence, not an inference from an SDK name or message. */
export function errorEvidence(head: HistoryRun | undefined): ErrorEvidence[] {
  if (!head) return [];
  return [
    ...head.cases
      .filter(({ outcome }) => outcome === 'error')
      .sort((a, b) => compareNames(a.caseId, b.caseId))
      .map(
        (record): ErrorEvidence => ({
          kind: 'case',
          name: record.caseId,
          errorClass: record.error?.errorClass ?? 'unclassified',
          message: shortErrorMessage(record.error?.message ?? record.reason),
        }),
      ),
    ...head.checks
      .filter(({ outcome }) => outcome === 'error')
      .sort((a, b) => compareNames(a.name, b.name))
      .map(
        (record): ErrorEvidence => ({
          kind: 'check',
          name: record.name,
          errorClass: record.errorClass ?? 'unclassified',
          message: shortErrorMessage(record.reason),
        }),
      ),
  ];
}

/** Cut at the first separator; HTTP(S) keeps only its scheme and host. */
function shortErrorMessage(message: string | undefined): string {
  const first = (message ?? '').split(/[\r\n\u2028\u2029]/, 1)[0] ?? '';
  const cut = /(?<![A-Za-z0-9+.-])([Hh][Tt][Tt][Pp][Ss]?:\/\/)([^/\\\s;?#]+)|[\\/]/.exec(first);
  let safe = first;
  if (cut) {
    const scheme = cut[1] ?? '';
    const authority = cut[2] ?? '';
    const host = authority.slice(authority.lastIndexOf('@') + 1);
    safe = `${first.slice(0, cut.index)}${scheme}${host}[path]`;
  }
  const chars = Array.from(safe || 'message not recorded');
  return chars.length > 200 ? `${chars.slice(0, 200).join('')}…` : chars.join('');
}

export function failureCategories(
  failure: GateReasons | null,
  errors: readonly ErrorEvidence[],
): FailureCategory[] {
  const categories = new Set<FailureCategory>();
  if (failure) {
    if (failure.cases.length || failure.checks.length || failure.trialPassRate)
      categories.add('quality-regression');
    if (
      failure.removed?.length ||
      failure.missingChecks?.length ||
      failure.coverage ||
      failure.stoppedEarly ||
      failure.partial
    )
      categories.add('coverage');
    if (failure.cost) categories.add('cost');
  }
  for (const error of errors) categories.add(`errors-${error.errorClass}`);
  return FAILURE_CATEGORIES.filter((category) => categories.has(category));
}

export function unpairedCategories(series: NotCompared): FailureCategory[] {
  const categories = new Set(failureCategories(series.comparison?.failure ?? null, series.errors));
  if (
    series.head === 'incomplete' ||
    series.headStoppedBy !== undefined ||
    series.headPartial !== undefined ||
    series.noComparableCases ||
    (series.coverage.ratio !== null && series.coverage.ratio === 0 && !series.coverage.accepted) ||
    (series.base === 'completed' &&
      series.head === 'none' &&
      !series.baseNoVerdicts &&
      !series.allowedRemoval)
  )
    categories.add('coverage');
  if (series.cost) categories.add('cost');
  return FAILURE_CATEGORIES.filter((category) => categories.has(category));
}

export function totalCategories(
  series: readonly { failureCategories: FailureCategory[] }[],
): FailureCategory[] {
  const categories = new Set(series.flatMap((item) => item.failureCategories));
  return FAILURE_CATEGORIES.filter((category) => categories.has(category));
}
