// Generated source bytes cover the boundaries that parser upgrades can change: scalars, values
// that wrap over several lines (block scalars, quoted scalars, flow collections), line ends, and
// directives.
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import fc from 'fast-check';
import { readTomlCases } from '../../packages/cases/dist/esm/toml.js';
import { writeCases } from '../../packages/cases/dist/esm/write.js';
import { readYamlCases } from '../../packages/cases/dist/esm/yaml.js';
import { casesFromRows } from '../../packages/core/dist/esm/cases.js';
import { datasetHash, hashedCases } from '../../packages/core/dist/esm/hash.js';
import { canonicalJson } from '../../packages/core/dist/esm/json.js';
import { readCases } from '../../packages/core/dist/esm/node/index.js';
import { expectSame, okOf, reasonOf } from './check.mjs';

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

// Rows for the draft writers. Text is built from pieces that a YAML writer must quote or escape.
// biome-ignore format: a pool of pieces reads best in rows
const DRAFT_PIECES = [
  'a', 'Z', ' ', '  ', '\n', '\n\n', '\t', 'é', '😀', '\u0085', '\u2028', '\u2029', '\ufeff',
  '\x7f', '\x00', '\x1f', '\x9f', '\\', '"', "'", '#', ':', '- ', '? ', '{', '}', '[', ']', ',',
  '&', '*', '!', '|', '>', '%', '@', '`', '1', '0', '-', '+', '.', 'e', 'E', 'x', 'true', 'yes',
  'null', '~', 'y', 'n', '<<', '=', '2024-01-01', '12:30', '0x1f', '1e3', '0o7', '.inf', '.nan',
  '--- ', '...', 'key: v', '\r', '\r\n', '\u00a0', '\u3000', '\ud7ff', '\ue000', '\u{1f600}',
  '\ufffe', '\uffff',
];
const draftText = fc
  .array(fc.constantFrom(...DRAFT_PIECES), { maxLength: 8 })
  .map((parts) => parts.join(''));
// Plain scalars that a reader could take for another type, or that a plain scalar cannot hold.
// biome-ignore format: a pool of words reads best in rows
const AMBIGUOUS_WORDS = [
  'True', 'FALSE', 'NULL', 'Yes', 'NO', 'On', 'OFF', 'Y', 'N', '~', '<<', '=', '.5', '+.5', '-1',
  '1e3', '0o7', '0x1f', '\ufffe', '\uffff', ' leading', 'trailing ', '- x', '? x', '# c', 'a: b',
  'a #b',
];
const draftString = fc.oneof(
  { weight: 3, arbitrary: draftText },
  { weight: 1, arbitrary: fc.constantFrom(...AMBIGUOUS_WORDS) },
);
// biome-ignore format: numbers read best in rows
const draftNumber = fc.constantFrom(
  0, 1, -1, 7, 2 ** 31, 2 ** 53 - 1, 0.5, 1e21, 1e-7, 1.5e300, 5e-324, 123456789.123, 2 ** 53,
  1e22, 100, 1.7976931348623157e308,
);
const draftValue = fc.letrec((tie) => ({
  value: fc.oneof(
    { depthSize: 'small', maxDepth: 4 },
    { weight: 6, arbitrary: tie('leaf') },
    { weight: 1, arbitrary: tie('array') },
    { weight: 1, arbitrary: tie('object') },
  ),
  leaf: fc.oneof(
    { weight: 1, arbitrary: fc.constantFrom(null, true, false) },
    { weight: 2, arbitrary: draftNumber },
    { weight: 3, arbitrary: draftString },
  ),
  array: fc.array(tie('value'), { maxLength: 3 }),
  object: fc
    .array(fc.tuple(draftString, tie('value')), { maxLength: 3 })
    .map((entries) => Object.fromEntries(entries)),
})).value;
const draftRows = fc.array(
  fc.record(
    {
      input: draftValue,
      expected: draftValue,
      tags: fc.array(draftString.filter(Boolean), { maxLength: 3 }),
      metadata: fc.dictionary(draftString, fc.oneof(draftString, draftNumber, fc.boolean()), {
        maxKeys: 3,
      }),
    },
    { requiredKeys: ['input'] },
  ),
  { minLength: 1, maxLength: 3 },
);

// Rows that a writer refuses, or may refuse in one format, made from valid ones. Both writers must
// give the same answer, and the same reason when they refuse.
const DEFECTS = {
  'a lone surrogate in a value': (rows) => {
    rows[0].input = '\ud800';
  },
  'a lone surrogate in a key': (rows) => {
    rows[0].input = { '\udfff': 1 };
  },
  'a repeated id': (rows) => rows.push({ ...rows[0] }),
  'an empty id': (rows) => {
    rows[0].id = '';
  },
  'a number as id': (rows) => {
    rows[0].id = 5;
  },
  'an empty tag': (rows) => {
    rows[0].tags = [''];
  },
  'a number as tag': (rows) => {
    rows[0].tags = [1];
  },
  'a list as metadata': (rows) => {
    rows[0].metadata = [];
  },
  'an unknown field': (rows) => {
    rows[0].extra = 1;
  },
  'a number as skip': (rows) => {
    rows[0].skip = 5;
  },
  'a value 70 levels deep': (rows) => {
    rows[0].input = Array.from({ length: 70 }).reduce((inner) => [inner], 'x');
  },
  'no input': (rows) => {
    delete rows[0].input;
  },
};
const draftDefect = fc.option(fc.constantFrom(...Object.keys(DEFECTS)), {
  nil: undefined,
  freq: 2,
});

// The cases and the dataset hash that the TypeScript reader of the file's extension finds.
async function answerOf(cases) {
  return {
    ok: {
      cases: JSON.parse(JSON.stringify(hashedCases({ cases }))),
      hash: await datasetHash({ cases }),
    },
  };
}

async function nodeAnswer(path) {
  try {
    return await answerOf(
      path.endsWith('.toml')
        ? readTomlCases(path)
        : (path.endsWith('.yaml') ? readYamlCases : readCases)(path),
    );
  } catch (error) {
    return { err: `${error.name}: ${error.message}` };
  }
}

// The same for the Python reader. JSON Lines goes through the reader of core, YAML and TOML
// through the readers of the cases package.
const pythonAnswer = (oracle, path) =>
  oracle.ask({ op: path.endsWith('.jsonl') ? 'cases' : 'caseFile', path });

// An error message names the path of its own file, the writer of its own language, and the list
// type by the name of its language.
const unnamed = (answer, path) =>
  'err' in answer
    ? {
        err: answer.err
          .replaceAll(path, 'FILE')
          .replace(/\b(?:writeCases|write_cases)\b/g, 'write')
          .replace(/\ba list or tuple\b/, 'an array'),
      }
    : answer;

export function caseFileProperties(oracle, { directory }) {
  let counter = 0;
  async function compare(path) {
    expectSame(await nodeAnswer(path), await pythonAnswer(oracle, path), path);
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
      // Each writer writes the same rows, and each reader reads each file back to those rows, or a
      // writer refuses and so does the other, with the same reason.
      name: 'case-files: generated drafts written by either language read the same',
      runs: 80,
      seed: 197,
      arbitrary: fc.tuple(draftRows, draftDefect),
      async predicate([generated, defect]) {
        // The rows as Python gets them: a missing key is absent, and `-0` is `0`.
        const rows = generated.map((row, index) => ({ id: `c${index}`, ...row }));
        const sent = JSON.parse(JSON.stringify(rows));
        if (defect !== undefined) DEFECTS[defect](sent);
        for (const format of ['yaml', 'jsonl']) {
          const paths = {
            ts: join(directory, `draft-${counter++}.${format}`),
            py: join(directory, `draft-${counter++}.${format}`),
          };
          try {
            const ts = await writeCases(paths.ts, sent).then(
              () => ({ ok: 'written' }),
              (error) => ({ err: `${error.name}: ${error.message}` }),
            );
            const py = await oracle.ask({ op: 'writeDraft', path: paths.py, rows: sent });
            expectSame(
              reasonOf(unnamed(ts, paths.ts)),
              reasonOf(unnamed(py, paths.py)),
              `${format} write`,
            );
            if (!('ok' in ts)) continue;
            const wanted = canonicalJson(await answerOf(casesFromRows(sent, { source: 'rows' })));
            // The order of the keys of a case is not part of the answer; the dataset hash is.
            const readers = {
              TypeScript: nodeAnswer,
              Python: (path) => pythonAnswer(oracle, path),
            };
            for (const [writer, path] of [
              ['TypeScript', paths.ts],
              ['Python', paths.py],
            ]) {
              for (const [reader, read] of Object.entries(readers)) {
                expectSame(
                  canonicalJson(await read(path)),
                  wanted,
                  `${format}: ${reader} reads the ${writer} draft`,
                );
              }
            }
          } finally {
            rmSync(paths.ts, { force: true });
            rmSync(paths.py, { force: true });
          }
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
