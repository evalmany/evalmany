// Properties: init's real workspace matchers select the same path text, without consulting the
// filesystem. The oracle calls Python's private matcher without adding a production export.
import fc from 'fast-check';
import { globSelects } from '../../packages/cli/dist/esm/commands/init/lockfile.js';
import { expectSame, okOf } from './check.mjs';

const boundaries = [
  ['', ''],
  ['', 'apps'],
  ['.', './'],
  ['/', '//./'],
  ['*', ''],
  ['**', ''],
  ['**', 'apps/pkg/src'],
  ['apps/**', 'apps'],
  ['apps/**/pkg', 'apps/pkg'],
  ['apps/**/pkg', 'apps/a/b/pkg'],
  ['**/**/pkg', 'a/pkg'],
  ['apps/*', 'apps/pkg'],
  ['apps/*', 'apps/a/pkg'],
  ['Apps/*', 'apps/pkg'],
  ['apps/*', 'Apps/pkg'],
  ['Apps/*', 'Apps/pkg'],
  ['/apps/*', 'apps/pkg'],
  ['apps/*/', '/apps/pkg/'],
  ['./apps//./*//', '//apps/./pkg//'],
  ['a/../a', 'a/../a'],
  ['a/../a', 'a'],
  ['x**', 'xyz'],
  ['x**', 'x/a'],
  ['**x', 'abx'],
  ['**x', 'a/bx'],
  ['?', 'a'],
  ['?', 'ab'],
  ['?', '😀'],
  ['??', '😀'],
  ['a?b', 'a😀b'],
  ['a??b', 'a😀b'],
  ['[a-z]', 'm'],
  ['[a-z]', 'M'],
  ['[!a-z]', 'M'],
  ['[!a-z]', 'm'],
  ['[z-a]', 'm'],
  ['[!z-a]', 'm'],
  ['[!]]', 'a'],
  ['[!]]', ']'],
  ['[!]', 'a'],
  ['[]', '[]'],
  ['[', '['],
  ['[^]', '^'],
  ['[\\]', '\\'],
  ['a.b', 'a.b'],
  ['a.b', 'axb'],
  ['a+b', 'a+b'],
  ['a+b', 'aaab'],
  ['(a|b)', '(a|b)'],
  ['(a|b)', 'a'],
  ['a{2}', 'a{2}'],
  ['a{2}', 'aa'],
  ['^a$', '^a$'],
  ['^a$', 'a'],
  ['a\\b', 'a\\b'],
  ['a\\b', 'a/b'],
  ['[😀]', '😀'],
  ['[😀][😀]', '😀'],
].map(([pattern, path]) => ({ pattern, path }));

// Literal regex punctuation must remain literal in a glob. Astral characters exercise the
// contract's UTF-16 rule for `?` and classes, rather than Python's code-point matching.
const literal = fc
  .array(
    fc.constantFrom(
      'a',
      'A',
      'z',
      'Z',
      '0',
      '-',
      '_',
      ' ',
      'é',
      '😀',
      '.',
      '+',
      '(',
      ')',
      '{',
      '}',
      '|',
      '^',
      '$',
      '\\',
      ']',
    ),
    { minLength: 1, maxLength: 6 },
  )
  .map((parts) => parts.join(''));
const pathSegment = fc.oneof(literal, fc.constantFrom('', '.', '..', 'apps', 'Apps', 'pkg'));
const patternSegment = fc.oneof(
  literal,
  fc.constantFrom(
    '',
    '.',
    '..',
    '*',
    '**',
    '***',
    '?',
    '??',
    'x**',
    '**x',
    '[a-z]',
    '[!a-z]',
    '[abc]',
    '[z-a]',
    '[!z-a]',
    '[!]]',
    '[!]',
    '[]',
    '[',
  ),
  fc
    .array(fc.constantFrom('a', 'A', '*', '?', '[a-z]', '[!a-z]', '.', '+', '$', '\\'), {
      minLength: 1,
      maxLength: 5,
    })
    .map((parts) => parts.join('')),
);
const decoration = fc.record({
  leading: fc.constantFrom('', '/', './', '//./'),
  separator: fc.constantFrom('/', '//', '/./'),
  trailing: fc.constantFrom('', '/', '//', '/.'),
});
const decorate = (parts, { leading, separator, trailing }) =>
  `${leading}${parts.join(separator)}${trailing}`;
const independent = fc
  .tuple(
    fc.array(patternSegment, { maxLength: 5 }),
    fc.array(pathSegment, { maxLength: 5 }),
    decoration,
    decoration,
  )
  .map(([patterns, paths, patternStyle, pathStyle]) => ({
    pattern: decorate(patterns, patternStyle),
    path: decorate(paths, pathStyle),
  }));

// Related pairs keep successful matches common. Independent patterns and paths above also test
// nonmatches. These are inputs, not a second implementation used as the expected answer.
const segmentPair = fc.oneof(
  literal.map((value) => [value, [value]]),
  literal.map((value) => ['*', [value]]),
  fc.array(literal, { maxLength: 3 }).map((parts) => ['**', parts]),
  fc.constantFrom(
    ['?', ['a']],
    ['??', ['😀']],
    ['[a-z]', ['m']],
    ['[!a-z]', ['Z']],
    ['x**', ['xyz']],
    ['[z-a]', ['a']],
  ),
);
const related = fc
  .tuple(fc.array(segmentPair, { maxLength: 5 }), decoration, decoration, fc.boolean())
  .map(([parts, patternStyle, pathStyle, changeCase]) => {
    const path = decorate(
      parts.flatMap(([, paths]) => paths),
      pathStyle,
    );
    return {
      pattern: decorate(
        parts.map(([pattern]) => pattern),
        patternStyle,
      ),
      path: changeCase ? path.toUpperCase() : path,
    };
  });
const pair = fc.oneof(independent, related);

export function initGlobsProperties(oracle) {
  async function compare({ pattern, path }) {
    expectSame(
      globSelects(pattern, path),
      okOf(await oracle.ask({ op: 'initGlob', pattern, path })),
      JSON.stringify({ pattern, path }),
    );
  }
  return [
    {
      name: 'init workspace globs: lexical boundaries',
      runs: 1,
      seed: 20261123,
      arbitrary: fc.constant(null),
      async predicate() {
        for (const boundary of boundaries) await compare(boundary);
      },
    },
    {
      name: 'init workspace globs: generated patterns and paths',
      runs: 4000,
      seed: 20261124,
      arbitrary: pair,
      predicate: compare,
    },
  ];
}
