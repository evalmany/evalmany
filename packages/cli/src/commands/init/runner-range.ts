type Release = readonly [number, number, number];
type Interval = readonly [low: Release, high?: Release];

const FIRST: Release = [0, 0, 0];
const compare = (a: Release, b: Release) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2];

function next([major, minor, patch]: Release, parts: number): Release {
  if (parts === 1) return [major + 1, 0, 0];
  if (parts === 2) return [major, minor + 1, 0];
  return [major, minor, patch + 1];
}

/** The half-open interval of stable releases for a comparator we can interpret. */
function interval(text: string): Interval | undefined {
  const match =
    /^(\^|~|>=|<=|>|<|=)?v?((?:0|[1-9]\d{0,8})(?:\.(?:0|[1-9]\d{0,8})){0,2})(\.[xX*])?$/.exec(text);
  if (!match?.[2]) return undefined;
  const numbers = match[2].split('.');
  if (numbers.length === 3 && match[3]) return undefined;
  const [major = '0', minor = '0', patch = '0'] = numbers;
  const bound: Release = [Number(major), Number(minor), Number(patch)];
  return boundsOf(match[1], bound, numbers.length);
}

function boundsOf(operator: string | undefined, bound: Release, parts: number): Interval {
  switch (operator) {
    case '>=':
      return [bound];
    case '>':
      return [next(bound, parts)];
    case '<=':
      return [FIRST, next(bound, parts)];
    case '<':
      return [FIRST, bound];
    case '~':
      return [bound, next(bound, Math.min(parts, 2))];
    case '^':
      if (bound[0] > 0) return [bound, next(bound, 1)];
      if (bound[1] > 0) return [bound, next(bound, 2)];
      return [bound, next(bound, parts)];
    default:
      return [bound, next(bound, parts)];
  }
}

/** Refuse only if every alternative is known and disjoint from the supported releases. */
export function excludesSupportedReleases(range: string, floors: readonly Release[]): boolean {
  return range.split('||').every((alternative) => {
    let low = FIRST;
    let high: Release | undefined;
    for (const token of alternative.trim().split(/\s+/)) {
      const bounds = interval(token);
      if (!bounds) return false;
      if (compare(bounds[0], low) > 0) low = bounds[0];
      if (bounds[1] && (!high || compare(bounds[1], high) < 0)) high = bounds[1];
    }
    return floors.every((floor) => {
      const start = compare(floor, low) > 0 ? floor : low;
      return start[0] > floor[0] || (high !== undefined && compare(start, high) >= 0);
    });
  });
}
