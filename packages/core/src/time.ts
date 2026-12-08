const TIME =
  /^(\d{4})-(\d{2})-(\d{2})[Tt](\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?(?:[Zz]|([+-])(\d{2}):(\d{2}))$/;
const MS_PER_MINUTE = 60_000;
const MS_PER_DAY = 86_400_000;
// 0000-01-01T00:00:00Z and 9999-12-31T23:59:59.999Z: the instants that a four-digit year writes.
const MIN_MS = -62_167_219_200_000;
const MAX_MS = 253_402_300_799_999;

/**
 * The instant of an event `time` in milliseconds since the epoch, or `undefined` when the text is
 * not one. The grammar is in `spec/run-files.md#event-times`. It does not use `Date`, whose parser
 * accepts more and differs from Python's.
 */
export function parseTime(text: string): number | undefined {
  const match = TIME.exec(text);
  if (match === null) return undefined;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  const millisecond = Number(`${match[7] ?? ''}000`.slice(0, 3));
  const zoneHour = Number(match[9] ?? 0);
  const zoneMinute = Number(match[10] ?? 0);
  if (
    month < 1 ||
    month > 12 ||
    day < 1 ||
    day > daysInMonth(year, month) ||
    hour > 23 ||
    minute > 59 ||
    second > 59 ||
    zoneHour > 23 ||
    zoneMinute > 59
  )
    return undefined;
  const zone = (zoneHour * 60 + zoneMinute) * MS_PER_MINUTE * (match[8] === '-' ? -1 : 1);
  const clock = ((hour * 60 + minute) * 60 + second) * 1000 + millisecond;
  const instant = daysFromCivil(year, month, day) * MS_PER_DAY + clock - zone;
  return instant >= MIN_MS && instant <= MAX_MS ? instant : undefined;
}

/** The instant of a time that a reader has already accepted. Other text is a bug in the caller. */
export function requireTime(text: string): number {
  const instant = parseTime(text);
  if (instant === undefined) throw new RangeError(`${JSON.stringify(text)} is not an event time`);
  return instant;
}

function daysInMonth(year: number, month: number): number {
  if (month === 2) return year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0) ? 29 : 28;
  return month === 4 || month === 6 || month === 9 || month === 11 ? 30 : 31;
}

/** The days from 1970-01-01 to the date, in the proleptic Gregorian calendar. */
function daysFromCivil(year: number, month: number, day: number): number {
  const shifted = month <= 2 ? year - 1 : year;
  const era = Math.floor(shifted / 400);
  const yearOfEra = shifted - era * 400;
  const dayOfYear = Math.floor((153 * (month > 2 ? month - 3 : month + 9) + 2) / 5) + day - 1;
  const dayOfEra =
    yearOfEra * 365 + Math.floor(yearOfEra / 4) - Math.floor(yearOfEra / 100) + dayOfYear;
  return era * 146_097 + dayOfEra - 719_468;
}
