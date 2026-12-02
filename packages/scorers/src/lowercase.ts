import { CASED, EXPANDED, IGNORABLE, LOWER } from './lowercase-data.js';

const SIGMA = 0x03a3;

type Range = readonly [number, number, ...number[]];

function findRange<R extends Range>(table: readonly R[], point: number): R | undefined {
  let lo = 0;
  let hi = table.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const row = table[mid] as R;
    if (point < row[0]) hi = mid - 1;
    else if (point > row[1]) lo = mid + 1;
    else return row;
  }
  return undefined;
}

function followedByCased(text: string, start: number): boolean {
  for (let index = start; index < text.length; ) {
    const point = text.codePointAt(index) as number;
    if (findRange(IGNORABLE, point) === undefined) return findRange(CASED, point) !== undefined;
    index += point > 0xffff ? 2 : 1;
  }
  return false;
}

function replacementOf(point: number): string | undefined {
  if (point < 0x80) {
    return point >= 0x41 && point <= 0x5a ? String.fromCharCode(point + 0x20) : undefined;
  }
  const range = findRange(LOWER, point);
  if (range !== undefined && (point - range[0]) % range[2] === 0) {
    return String.fromCodePoint(point + range[3]);
  }
  return EXPANDED[point];
}

/** Unicode 17.0.0 default lowercase; the forward sigma scans cannot overlap. */
export function lowercase(text: string): string {
  const contextual = text.includes('\u03a3');
  let precedingCased = false;
  let unchanged = 0;
  let pieces: string[] | undefined;
  for (let index = 0; index < text.length; ) {
    const point = text.codePointAt(index) as number;
    const next = index + (point > 0xffff ? 2 : 1);
    const replacement =
      point === SIGMA && precedingCased && !followedByCased(text, next)
        ? '\u03c2'
        : replacementOf(point);
    if (replacement !== undefined) {
      pieces ??= [];
      pieces.push(text.slice(unchanged, index), replacement);
      unchanged = next;
    }
    if (contextual && findRange(IGNORABLE, point) === undefined) {
      precedingCased = findRange(CASED, point) !== undefined;
    }
    index = next;
  }
  if (pieces === undefined) return text;
  pieces.push(text.slice(unchanged));
  return pieces.join('');
}
