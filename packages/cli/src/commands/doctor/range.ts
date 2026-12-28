interface Version {
  release: [number, number, number];
  /** The identifiers after `-`, or none for a release. */
  pre: string[];
}

function parse(text: string): Version | undefined {
  const match = /^v?(\d+)(?:\.(\d+))?(?:\.(\d+))?(?:-([0-9A-Za-z.-]+))?(?:\+.*)?$/.exec(text);
  return match
    ? {
        release: [Number(match[1]), Number(match[2] ?? 0), Number(match[3] ?? 0)],
        pre: match[4]?.split('.') ?? [],
      }
    : undefined;
}

/** A number sorts before a word, and numbers sort by value, as SemVer says. */
function identifierOrder(a: string, b: string): number {
  const numbers = [a, b].map((part) => /^\d+$/.test(part));
  if (numbers[0] && numbers[1]) return Number(a) - Number(b);
  if (numbers[0] !== numbers[1]) return numbers[0] ? -1 : 1;
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

/** SemVer precedence: a prerelease sorts below its release. */
function compare(a: Version, b: Version): number {
  const release =
    a.release[0] - b.release[0] || a.release[1] - b.release[1] || a.release[2] - b.release[2];
  if (release !== 0) return release;
  if (a.pre.length === 0 || b.pre.length === 0) return b.pre.length - a.pre.length;
  for (let index = 0; index < Math.min(a.pre.length, b.pre.length); index++) {
    const order = identifierOrder(a.pre[index] ?? '', b.pre[index] ?? '');
    if (order !== 0) return order;
  }
  return a.pre.length - b.pre.length;
}

/** The first release that a caret or tilde range leaves. */
function ceiling({ release: [major, minor, patch] }: Version, caret: boolean): Version {
  const next = (): Version['release'] => {
    if (!caret) return [major, minor + 1, 0];
    if (major > 0) return [major + 1, 0, 0];
    return minor > 0 ? [0, minor + 1, 0] : [0, 0, patch + 1];
  };
  return { release: next(), pre: [] };
}

function comparator(version: Version, text: string): boolean {
  const [, operator = '', bound = ''] = /^(\^|~|>=|<=|>|<|=)?(.+)$/.exec(text) ?? [];
  const floor = parse(bound);
  if (!floor) throw new Error(`unsupported version range "${text}"`);
  const order = compare(version, floor);
  if (operator === '^' || operator === '~')
    // A prerelease of the first release that the range leaves is out too.
    return (
      order >= 0 &&
      compare({ release: version.release, pre: [] }, ceiling(floor, operator === '^')) < 0
    );
  if (operator === '>=') return order >= 0;
  if (operator === '<=') return order <= 0;
  if (operator === '>') return order > 0;
  if (operator === '<') return order < 0;
  return order === 0;
}

/** A prerelease (`5.0.3-rc.1`) sorts below its release, so a plain range check cannot judge it. */
export const isPrerelease = (version: string): boolean => /^v?\d+\.\d+\.\d+-/.test(version);

/**
 * Whether a version meets a package-metadata range: alternatives with `||`, comparators separated
 * by spaces, `^`, `~`, `>=`, `>`, `<=`, `<` and an exact version. A `workspace:` range names a linked
 * package, so it always holds. A prerelease is judged by SemVer precedence only with
 * `prereleases`, which is for the packages of this repository: their ranges name their own
 * prereleases. Throws for any other prerelease and for any other range, because a wrong answer
 * would hide a real problem.
 */
export function satisfies(version: string, range: string, prereleases = false): boolean {
  if (range.startsWith('workspace:')) return true;
  const installed = isPrerelease(version) && !prereleases ? undefined : parse(version);
  if (!installed) throw new Error(`unsupported version "${version}"`);
  return range.split('||').some((alternative) =>
    alternative
      .trim()
      .split(/\s+/)
      .every((text) => comparator(installed, text)),
  );
}
