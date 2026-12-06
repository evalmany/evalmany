type Version = [number, number, number];

function parse(text: string): Version | undefined {
  const match = /^v?(\d+)(?:\.(\d+))?(?:\.(\d+))?(?:[-+].*)?$/.exec(text);
  return match ? [Number(match[1]), Number(match[2] ?? 0), Number(match[3] ?? 0)] : undefined;
}

function compare(a: Version, b: Version): number {
  return a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
}

/** The first release that a caret or tilde range leaves. */
function ceiling([major, minor, patch]: Version, caret: boolean): Version {
  if (!caret) return [major, minor + 1, 0];
  if (major > 0) return [major + 1, 0, 0];
  return minor > 0 ? [0, minor + 1, 0] : [0, 0, patch + 1];
}

function comparator(version: Version, text: string): boolean {
  const [, operator = '', bound = ''] = /^(\^|~|>=|<=|>|<|=)?(.+)$/.exec(text) ?? [];
  const floor = parse(bound);
  if (!floor) throw new Error(`unsupported version range "${text}"`);
  const order = compare(version, floor);
  if (operator === '^' || operator === '~')
    return order >= 0 && compare(version, ceiling(floor, operator === '^')) < 0;
  if (operator === '>=') return order >= 0;
  if (operator === '<=') return order <= 0;
  if (operator === '>') return order > 0;
  if (operator === '<') return order < 0;
  return order === 0;
}

/** A prerelease (`5.0.3-rc.1`) sorts below its release, so a plain range check cannot judge it. */
export const isPrerelease = (version: string): boolean => /^v?\d+\.\d+\.\d+-/.test(version);

/**
 * Whether a release meets a package-metadata range: alternatives with `||`, comparators separated
 * by spaces, `^`, `~`, `>=`, `>`, `<=`, `<` and an exact version. A prerelease counts as its
 * release. A `workspace:` range names a linked package, so it always holds. Throws for a prerelease and for any other
 * range, because a wrong answer would hide a real problem.
 */
export function satisfies(version: string, range: string): boolean {
  if (range.startsWith('workspace:')) return true;
  const installed = isPrerelease(version) ? undefined : parse(version);
  if (!installed) throw new Error(`unsupported version "${version}"`);
  return range.split('||').some((alternative) =>
    alternative
      .trim()
      .split(/\s+/)
      .every((text) => comparator(installed, text)),
  );
}
