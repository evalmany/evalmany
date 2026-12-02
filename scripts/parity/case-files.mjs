// Generated source bytes cover the boundaries that parser upgrades can change: scalars, values
// that wrap over several lines (block scalars, quoted scalars, flow collections), line ends, and
// directives.
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import fc from 'fast-check';
import { readTomlCases } from '../../packages/cases/dist/esm/toml.js';
import { writeCases } from '../../packages/cases/dist/esm/write.js';
import { readYamlCases } from '../../packages/cases/dist/esm/yaml.js';
import { datasetHash, hashedCases } from '../../packages/core/dist/esm/hash.js';
import { canonicalJson } from '../../packages/core/dist/esm/json.js';
import { readCases } from '../../packages/core/dist/esm/node/index.js';
import { expectSame, okOf } from './check.mjs';

const corpus = resolve('spec/fixtures/read-case-files');
const names = Object.keys(JSON.parse(readFileSync(join(corpus, 'expected.json'), 'utf8')).files);
const text = fc
  .array(
    fc.constantFrom('a', 'Z', ' ', '😀', 'é', '\t', '\n', '\r', '\u0085', '\u2028', '\\', '"'),
    { maxLength: 20 },
  )
  .map((parts) => parts.join(''));
const yamlScalar = fc.oneof(
  text.map(JSON.stringify),
  fc.constantFrom(
    'no',
    'on',
    '010',
    '1e3',
    '2024-05-01 9:30:00',
    '2001-12-14T21:59:43+0500',
    '"\\uD83D\\uDE00"',
    '"\\N\\L\\P"',
    'x\ty',
    '"x\u0085y"',
    '"x\u2028y"',
    '9007199254740993',
  ),
);
const tomlScalar = fc.oneof(
  text.map(JSON.stringify),
  fc.constantFrom(
    '0',
    '1e3',
    '9007199254740993',
    '"\\x41"',
    '"\\e"',
    '{ a = 1, }',
    '{\na = 1\n}',
    '07:32',
    '1979-05-27T07:32Z',
    '1979-05-27T07:32:00-07:00',
    '1979-02-31',
    '1979-13-27',
    '25:61:00',
    '[1979-05-27]',
    '{ a = 07:32 }',
  ),
);

const spaces = (count) => ' '.repeat(count);
// The text after `input:` for a value of one line, and for the forms that the contract fixes
// (spec/cases.md): a block scalar whose first line holds only spaces, a quoted scalar that wraps
// to a line with too few spaces, and a flow item that starts with `?`. A flow item that YAML 1.2
// forbids, or that YAML 1.1 reads differently, is outside the contract and not generated.
const oneLine = yamlScalar.map((scalar) => ` ${scalar}`);
const blockScalar = fc
  .record({
    style: fc.constantFrom('|', '>', '|-', '>-', '|+', '>+'),
    first: fc.constantFrom(undefined, 0, 1, 3, 5),
    lines: fc.array(fc.constantFrom('a', 'b c', '', '  deeper', 'x: y', '- z'), { maxLength: 3 }),
  })
  .map(({ style, first, lines }) => {
    const content = ['a', ...lines].map((line) => (line === '' ? '' : `${spaces(6)}${line}`));
    return ` ${style}\n${first === undefined ? '' : `${spaces(first)}\n`}${content.join('\n')}`;
  });
const wrappedQuoted = fc
  .record({
    quote: fc.constantFrom('"', "'"),
    indent: fc.integer({ min: 0, max: 8 }),
    blank: fc.boolean(),
    item: fc.boolean(),
  })
  .map(({ quote, indent, blank, item }) => {
    const wrapped = `${quote}first\n${blank ? '\n' : ''}${spaces(indent)}second${quote}`;
    return item ? `\n      - ${wrapped}` : ` ${wrapped}`;
  });
const flowCollection = fc.oneof(
  fc
    .array(fc.constantFrom('?x', '?y z', '?1', 'plain', '"quoted"', "'single'", '1', 'null'), {
      minLength: 1,
      maxLength: 3,
    })
    .map((items) => ` [${items.join(', ')}]`),
  fc
    .uniqueArray(
      fc.tuple(
        fc.constantFrom('?a', 'k', '"q"', '?1', 'b c'),
        fc.constantFrom('v', '?w', '1', '"s"', 'null', '[?z]'),
      ),
      { selector: ([key]) => key, minLength: 1, maxLength: 3 },
    )
    .map((pairs) => ` {${pairs.map(([key, value]) => `${key}: ${value}`).join(', ')}}`),
);
const yamlValue = fc.oneof(
  { weight: 4, arbitrary: oneLine },
  { weight: 1, arbitrary: blockScalar },
  { weight: 1, arbitrary: wrappedQuoted },
  { weight: 1, arbitrary: flowCollection },
);
const document = fc.oneof(
  fc
    .tuple(
      yamlValue,
      fc.constantFrom('\n', '\r\n', '\r'),
      fc.constantFrom('', '%YAML 1.2\n---\n', '%YAML 1.1\n---\n', '%YAML 1.3\n---\n'),
      fc.constantFrom('', 'title: extra\n', 'title: extra\ntitle: again\n', 'cases: []\n'),
      fc.constantFrom('', '    input: 2\n'),
    )
    .map(([value, ending, prefix, suffix, repeat]) => ({
      extension: 'yaml',
      text: `${prefix}cases:\n  - id: c\n    input:${value}\n${repeat}${suffix}`.replaceAll(
        '\n',
        ending,
      ),
    })),
  fc.tuple(tomlScalar, fc.constantFrom('\n', '\r\n')).map(([scalar, ending]) => ({
    extension: 'toml',
    text: `[[cases]]\nid = "c"\ninput = ${scalar}\n`.replaceAll('\n', ending),
  })),
  fc
    .tuple(
      text.filter(
        (value) => !(value.includes('"') || value.includes('\\') || value.includes('\r')),
      ),
      fc.constantFrom('\n', '\r\n'),
    )
    .map(([value, ending]) => ({
      extension: 'toml',
      text: `[[cases]]\nid = "c"\ninput = """\n${value}\n"""\n`.replaceAll('\n', ending),
    })),
);

export function caseFileProperties(oracle, { directory }) {
  let counter = 0;
  async function compare(path) {
    let ts;
    try {
      const cases = path.endsWith('.yaml') ? readYamlCases(path) : readTomlCases(path);
      ts = {
        ok: {
          cases: JSON.parse(JSON.stringify(hashedCases({ cases }))),
          hash: await datasetHash({ cases }),
        },
      };
    } catch (error) {
      ts = { err: `${error.name}: ${error.message}` };
    }
    expectSame(ts, await oracle.ask({ op: 'caseFile', path }), path);
  }
  return [
    {
      name: 'case-files: shared YAML TOML corpus and hashes',
      runs: 1,
      seed: 93,
      arbitrary: fc.constant(null),
      async predicate() {
        for (const name of names) await compare(join(corpus, name));
      },
    },
    {
      name: 'case-files: generated YAML TOML source bytes',
      runs: 300,
      seed: 94,
      arbitrary: document,
      async predicate(row) {
        const path = join(directory, `document-${counter++}.${row.extension}`);
        writeFileSync(path, row.text);
        try {
          await compare(path);
        } finally {
          rmSync(path);
        }
      },
    },
    {
      name: 'case-files: read both TypeScript draft formats against their materialized values',
      runs: 1,
      seed: 95,
      arbitrary: fc.constant(null),
      async predicate() {
        const expected = [{ id: 'materialized', input: null, expected: { answer: [1, true] } }];
        for (const [format, read, op] of [
          ['yaml', readYamlCases, 'caseFile'],
          ['jsonl', readCases, 'cases'],
        ]) {
          const path = join(directory, `materialized.${format}`);
          await writeCases(path, [
            {
              id: 'materialized',
              input: { toJSON: () => null },
              expected: { toJSON: () => ({ answer: [1, true] }) },
            },
          ]);
          const wanted = canonicalJson(expected);
          const actual = okOf(await oracle.ask({ op, path })).cases;
          expectSame(canonicalJson(read(path)), wanted, `${format}: TypeScript draft reader`);
          expectSame(canonicalJson(actual), wanted, `${format}: Python draft reader`);
        }
      },
    },
  ];
}
