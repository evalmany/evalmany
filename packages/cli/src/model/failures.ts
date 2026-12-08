import type { CaseRecord, CheckRecord } from '../read/types.js';
import { compareNames, firstCodePoints } from '../util.js';
import type { ErrorEvidence, FailureCategory, GateReasons, NotCompared } from './types.js';

const FAILURE_CATEGORIES: readonly FailureCategory[] = [
  'quality-regression',
  'errors-infrastructure',
  'errors-misuse',
  'errors-unclassified',
  'coverage',
  'cost',
];

/** Keep recorded evidence, not an inference from an SDK name or message. */
export function errorEvidence(
  head: { cases: Iterable<CaseRecord>; checks: readonly CheckRecord[] } | undefined,
): ErrorEvidence[] {
  if (!head) return [];
  const caseErrors: ErrorEvidence[] = [];
  for (const record of head.cases) {
    if (record.outcome !== 'error') continue;
    caseErrors.push({
      kind: 'case',
      name: record.caseId,
      errorClass: record.error?.errorClass ?? 'unclassified',
      message: shortErrorMessage(record.error?.message ?? record.reason),
    });
  }
  return [
    ...caseErrors.sort((a, b) => compareNames(a.name, b.name)),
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

const HOST_WHITESPACE = [9, 10, 11, 12, 13, 28, 29, 30, 31, 32, 0x85, 0xa0, 0x1680]
  .map((value) => `\\u${value.toString(16).padStart(4, '0')}`)
  .join('');
const ERROR_PATH = new RegExp(
  String.raw`(?<![A-Za-z0-9+.-])([Hh][Tt][Tt][Pp][Ss]?:\/\/)([^/\\;?#` +
    HOST_WHITESPACE +
    String.raw`\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]+)|[\\/]`,
);

/** Cut at the first separator; HTTP(S) keeps only its scheme and host. */
function shortErrorMessage(message: string | undefined): string {
  const first = (message ?? '').split(/[\r\n\u2028\u2029]/, 1)[0] ?? '';
  const cut = ERROR_PATH.exec(first);
  let safe = first;
  if (cut) {
    const scheme = cut[1] ?? '';
    const authority = cut[2] ?? '';
    const host = authority.slice(authority.lastIndexOf('@') + 1);
    safe = `${first.slice(0, cut.index)}${scheme}${host}[path]`;
  }
  const { text, rest } = firstCodePoints(safe || 'message not recorded', 200);
  return rest === '' ? text : `${text}…`;
}

/** Copy only error-bearing flip fields; never change the input history. */
export function caseForFlip(record: CaseRecord): CaseRecord {
  const reason = record.outcome === 'error' && record.reason !== undefined;
  const message = record.error?.message;
  if (!reason && message === undefined) return record;
  return {
    ...record,
    ...(reason && { reason: shortErrorMessage(record.reason) }),
    ...(message !== undefined && {
      error: { ...record.error, message: shortErrorMessage(message) },
    }),
  };
}

export function checkForFlip(record: CheckRecord): CheckRecord {
  if (record.outcome !== 'error' || record.reason === undefined) return record;
  return { ...record, reason: shortErrorMessage(record.reason) };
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
      failure.baseStoppedBy !== undefined ||
      failure.partialTrials !== undefined ||
      failure.partial ||
      failure.basePartial
    )
      categories.add('coverage');
    if (failure.cost) categories.add('cost');
  }
  for (const error of errors) categories.add(`errors-${error.errorClass}`);
  return ordered(categories);
}

/** The categories of the set, in the order of `FAILURE_CATEGORIES`. */
function ordered(categories: ReadonlySet<FailureCategory>): FailureCategory[] {
  return FAILURE_CATEGORIES.filter((category) => categories.has(category));
}

export function unpairedCategories(series: NotCompared): FailureCategory[] {
  const categories = new Set(failureCategories(series.comparison?.failure ?? null, series.errors));
  if (
    series.base === 'incomplete' ||
    series.head === 'incomplete' ||
    series.headStoppedBy !== undefined ||
    series.baseStoppedBy !== undefined ||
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
  return ordered(categories);
}

export function totalCategories(
  series: readonly { failureCategories: FailureCategory[] }[],
): FailureCategory[] {
  const categories = new Set(series.flatMap((item) => item.failureCategories));
  return ordered(categories);
}
