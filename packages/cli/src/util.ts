/** What the reports write for a label or a value that is missing. */
export const MISSING = '-';

/** What the reports write between the values of a series name: `gpt-5.2 · low`. */
export const SEPARATOR = ' · ';

const ISO_DATE = /^\d{4}-\d{2}-\d{2}([T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?)?$/;

/** The date and date-time forms accepted for event times and `--since`. */
export function isIsoTime(value: unknown): value is string {
  if (typeof value !== 'string' || !ISO_DATE.test(value) || Number.isNaN(Date.parse(value)))
    return false;
  const fractionAtMidnight = /[T ]24:\d{2}:\d{2}\.(\d+)/.exec(value)?.[1];
  if (fractionAtMidnight && /[1-9]/.test(fractionAtMidnight)) return false;
  const day = value.slice(0, 10);
  return new Date(`${day}T00:00:00Z`).toISOString().slice(0, 10) === day;
}

/** Orders names by ASCII digit runs, then UTF-16 code units, without locale collation. */
export function compareNames(a: string, b: string): number {
  let left = 0;
  let right = 0;
  while (left < a.length && right < b.length) {
    const aUnit = a.charCodeAt(left);
    const bUnit = b.charCodeAt(right);
    if (!(isDigit(aUnit) && isDigit(bUnit))) {
      if (aUnit !== bUnit) return aUnit - bUnit;
      left += 1;
      right += 1;
      continue;
    }
    const aEnd = digitEnd(a, left);
    const bEnd = digitEnd(b, right);
    const order = compareDigits(a, left, aEnd, b, right, bEnd);
    if (order !== 0) return order;
    left = aEnd;
    right = bEnd;
  }
  if (left < a.length) return 1;
  if (right < b.length) return -1;
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

function isDigit(unit: number): boolean {
  return unit >= 0x30 && unit <= 0x39;
}

function digitEnd(text: string, start: number): number {
  let end = start;
  while (end < text.length && isDigit(text.charCodeAt(end))) end += 1;
  return end;
}

/** Compares integer values without converting a digit run to a number. */
function compareDigits(
  a: string,
  aStart: number,
  aEnd: number,
  b: string,
  bStart: number,
  bEnd: number,
): number {
  let left = aStart;
  let right = bStart;
  while (left < aEnd && a.charCodeAt(left) === 0x30) left += 1;
  while (right < bEnd && b.charCodeAt(right) === 0x30) right += 1;
  const lengthOrder = aEnd - left - (bEnd - right);
  if (lengthOrder !== 0) return lengthOrder;
  while (left < aEnd) {
    const order = a.charCodeAt(left) - b.charCodeAt(right);
    if (order !== 0) return order;
    left += 1;
    right += 1;
  }
  return 0;
}

/** Orders runs by start time, oldest first. Two runs that started at the same time order by id. */
export function byStartTime(
  a: { time: string; runId: string },
  b: { time: string; runId: string },
): number {
  return Date.parse(a.time) - Date.parse(b.time) || compareNames(a.runId, b.runId);
}

/** The value of a label, or undefined. Never reads inherited properties such as `constructor`. */
export function label(labels: Record<string, string>, name: string): string | undefined {
  return Object.hasOwn(labels, name) ? labels[name] : undefined;
}
