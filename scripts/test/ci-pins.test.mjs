import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const root = join(import.meta.dirname, '..', '..');
const read = (...path) => readFileSync(join(root, ...path), 'utf8');

const workflows = readdirSync(join(root, '.github', 'workflows'))
  .filter((name) => name.endsWith('.yml'))
  .map((name) => ({ name, text: read('.github', 'workflows', name) }));
const check = workflows.find(({ name }) => name === 'check.yml')?.text ?? '';

/** The values of the `key:` lines of a workflow: unquoted, and without a comment after them. */
function values(text, key) {
  const lines = text.matchAll(new RegExp(`^\\s*${key}:[ \\t]*([^#\\n]+?)[ \\t]*(?:#.*)?$`, 'gm'));
  return [...lines].map(([, value]) => value.replace(/^["']|["']$/g, ''));
}

/** The values of `key` in the flow mappings (`{ node: "22.12.0", ... }`) of the matrix. */
function matrixValues(text, key) {
  return [...text.matchAll(new RegExp(`\\{[^}]*\\b${key}: "([^"]+)"`, 'g'))].map(([, v]) => v);
}

const EXACT = /^\d+\.\d+\.\d+$/;

describe('the tools of CI', () => {
  it.each(['node-version', 'python-version', 'bun-version', 'deno-version', 'version'])(
    'have an exact version in every workflow: %s',
    (key) => {
      for (const { name, text } of workflows) {
        for (const value of values(text, key)) {
          // A value from the matrix is checked below.
          if (!value.startsWith('${{')) expect(value, `${name} ${key}`).toMatch(EXACT);
        }
      }
    },
  );

  it('are set in check.yml: the runtimes of its matrix, uv, Bun and Deno', () => {
    // A key that a rename drops would leave nothing to check above.
    expect(values(check, 'node-version')).toEqual([`\${{ matrix.runtime.node }}`]);
    expect(values(check, 'python-version')).toEqual([`\${{ matrix.runtime.python }}`]);
    for (const key of ['bun-version', 'deno-version', 'version']) {
      expect(values(check, key)).toHaveLength(1);
    }
  });

  it.each(['node', 'python'])('have an exact %s version in the matrix of check.yml', (key) => {
    const found = matrixValues(check, key);

    expect(found).toHaveLength(2);
    for (const value of found) expect(value).toMatch(EXACT);
  });

  it('run the tests of the plugin on the oldest pytest in exactly one leg of the matrix', () => {
    expect(check.match(/\blowest: true\b/g)).toHaveLength(1);
    expect(check).toMatch(/- if: matrix\.runtime\.lowest\n\s+run: uv run --with 'pytest==9\.0\.3'/);
  });

  it('tests the Python parser and OpenTelemetry SDK floors', () => {
    expect(check).toMatch(
      /- if: matrix\.runtime\.lowest\n\s+run: uv run --with 'ruamel\.yaml==0\.17\.11'/,
    );
    expect(check).toContain(
      "uv run --with 'opentelemetry-sdk==1.45.1' pytest python/core/tests/test_otel_sdk.py",
    );
    expect(check).toContain("uv run --with 'opentelemetry-sdk==1.45.1' mypy");
  });
});

/** A version as the numbers that compare: `0.13.6` is [0, 13, 6]. */
const numbers = (version) => version.split('.').map(Number);

function compare(a, b) {
  const [x, y] = [numbers(a), numbers(b)];
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const difference = (x[i] ?? 0) - (y[i] ?? 0);
    if (difference !== 0) return Math.sign(difference);
  }
  return 0;
}

/** True when `version` meets one specifier such as `>=0.12`, `<0.14` or `==0.13.6`. */
function allows(specifier, version) {
  const [, operator, bound] = /^(>=|<=|==|>|<)(\d[\d.]*)$/.exec(specifier) ?? [];
  if (operator === undefined) throw new Error(`cannot read the specifier ${specifier}`);
  const order = compare(version, bound);
  return { '>=': order >= 0, '<=': order <= 0, '==': order === 0, '>': order > 0, '<': order < 0 }[
    operator
  ];
}

describe('the version of uv in CI', () => {
  // Each member of the Python workspace builds with `uv_build`, and uv warns on every command when
  // its own version is outside the range that the member asks for.
  const files = [
    'pyproject.toml',
    ...readdirSync(join(root, 'python')).map((dir) => `python/${dir}/pyproject.toml`),
  ];
  const ranges = files.map((file) => ({
    file,
    range: /"uv[-_]build([^"]*)"/.exec(read(file))?.[1],
  }));
  const [uv] = values(check, 'version');

  it.each(ranges)('is inside the range of uv_build in $file', ({ range }) => {
    expect(range, 'a pyproject.toml without uv_build').toBeDefined();
    for (const specifier of range.split(',')) expect(allows(specifier.trim(), uv)).toBe(true);
  });

  it.each([
    ['>=0.12', '0.13.6', true],
    ['<0.13', '0.13.6', false],
    ['<0.14', '0.13.6', true],
    ['<0.14', '0.14.0', false],
    ['==0.13.6', '0.13.6', true],
    ['>0.13', '0.13.0', false],
  ])('reads the specifier %s for the version %s: %s', (specifier, version, expected) => {
    expect(allows(specifier, version)).toBe(expected);
  });
});
