// Each trace file of `spec/fixtures/traces`, as it is and then changed at random, reads to the
// same traces and problems in both languages, and gives the same cases for every option set. A
// change is a structural edit of the parsed JSON (a value set, a key dropped, doubled or renamed),
// then a replacement of one scalar by a token that parsers read in different ways.
import { readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import fc from 'fast-check';
import { casesFromTraces, readTraces } from '../../packages/cases/dist/esm/traces.js';
import { expectSame } from './check.mjs';

const root = resolve('spec/fixtures/traces');
// Files that are not trace files to edit, and why. Any other file that does not parse is an error.
const NOT_EDITED = new Map([
  ['expected.json', 'the answers of the shared fixture'],
  ['problems.json', 'the problem texts of the shared fixture'],
  ['deep-arrays.jsonl', 'nests 500 levels, which only makes the run slow'],
  ['embedded-depth.jsonl', 'nests 500 levels, which only makes the run slow'],
  ['invalid.jsonl', 'holds lines that are not JSON, so there is no value to edit'],
  ['bom-twice.jsonl', 'a second byte order mark is not JSON, so there is no value to edit'],
]);

// Each file as its parsed documents: one for JSON, one for each line of JSON Lines.
function documentsOf(folder, name) {
  const text = readFileSync(join(folder, name), 'utf8');
  const lines = name.endsWith('.jsonl') ? text.split('\n').filter((line) => line.trim()) : [text];
  const documents = lines.map((line) => JSON.parse(line.replace(/^\ufeff/, '')));
  return { name, jsonl: name.endsWith('.jsonl'), documents };
}

// In name order: the same seed picks the same file on every machine.
const corpus = [root, join(root, 'json-only')].flatMap((folder) =>
  readdirSync(folder)
    .sort()
    .filter((name) => /\.jsonl?$/.test(name) && !NOT_EDITED.has(name))
    .map((name) => documentsOf(folder, name)),
);

// biome-ignore format: a pool of values reads best in rows
const POOL = [
  null, true, false, 0, 1, 2, -1, 3, 1.5, 1e3, '2', '', 'x', '0', 'abc', 2 ** 53, [], {}, [null],
  { stringValue: 's' }, { intValue: '5' }, { intValue: 5 }, { doubleValue: 1.5 }, { boolValue: true },
  '0000000000000000', '0123456789abcdef', '0123456789ABCDEF0123456789ABCDEF',
  '00000000000000000000000000000000', 'application/json', '{"a":1}', '[1,2', '1700000000000000000',
  '1700000000000000000.5', '1e18', '2024-01-01T00:00:00Z', '2024-01-01T00:00:00.123456789Z',
  '2024-01-01T00:00:00+01:00', 'ERROR', 'error', 'ok',
];
// biome-ignore format: a pool of tokens reads best in rows
const TOKENS = [
  'NaN', 'Infinity', '-Infinity', '1e999', '-1e999', '01', '1.', '.5', '-0', '"\\ud800"',
  '"\\udc00x"', '"\\u0000"', '"a\tb"', '"\\ud83d\\ude00"', 'tru', "'x'", '[,]', '1e-999',
  '123456789012345678901234567890', '-9223372036854775809', '"\u2028"', '"\x85"', '1E+2', '0x10',
  '+1', '"\\x41"', '{"a":1,"a":2}', '[1,]', '1e3', '2.50e2', '"0123456789abcdef0123456789abcdef"',
  '9223372036854775807', '9223372036854775808', '9007199254740993',
];

const structuralEdit = fc.record({
  document: fc.nat(),
  at: fc.nat(),
  // Weighted by repetition: a set is the likeliest edit.
  action: fc.constantFrom('set', 'set', 'set', 'drop', 'drop', 'double', 'rename', 'encode'),
  value: fc.constantFrom(...POOL),
});
const tokenEdit = fc.record({ at: fc.nat(), token: fc.constantFrom(...TOKENS) });
// A third of the files stay as the fixture has them: they reach the cases, and the others reach
// the problems.
const traceFile = fc.record({
  source: fc.nat(),
  edits: fc.oneof(fc.constant([]), fc.array(structuralEdit, { maxLength: 2 })),
  tokens: fc.oneof(fc.constant([]), fc.array(tokenEdit, { maxLength: 1 })),
  framing: fc.constantFrom('lf', 'lf', 'lf', 'lf', 'bom', 'crlf', 'cr'),
});

// Every place in a value, outside the root, as the list of keys and indexes that lead to it.
function placesOf(value, path = []) {
  if (value === null || typeof value !== 'object') return [];
  return Object.entries(value).flatMap(([key, item]) => {
    const here = [...path, Array.isArray(value) ? Number(key) : key];
    return [here, ...placesOf(item, here)];
  });
}

const flipCase = (key) =>
  /[A-Z]/.test(key)
    ? key.replace(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`)
    : key.replace(/_([a-z])/g, (_, letter) => letter.toUpperCase());

function applyEdit(documents, { document, at, action, value }) {
  const target = documents[document % documents.length];
  const places = placesOf(target);
  if (places.length === 0) return;
  const path = places[at % places.length];
  const key = path.at(-1);
  const holder = path.slice(0, -1).reduce((node, step) => node[step], target);
  const item = holder[key];
  if (action === 'set') holder[key] = structuredClone(value);
  else if (action === 'encode') holder[key] = JSON.stringify(item);
  else if (action === 'drop' && Array.isArray(holder)) holder.splice(key, 1);
  else if (action === 'drop') delete holder[key];
  else if (action === 'double' && Array.isArray(holder))
    holder.splice(key, 0, structuredClone(item));
  else if (action === 'double') holder[`${key}_dup`] = structuredClone(item);
  else if (!Array.isArray(holder)) {
    delete holder[key];
    holder[flipCase(key)] = item;
  }
}

// The scalars of a JSON text: after `:`, `[` or `,`, a string, a number, or a literal.
const SCALAR = /(?<=[:[,])\s*(?:"(?:[^"\\]|\\.)*"|-?\d[\d.eE+-]*|true|false|null)/g;

function applyToken(text, { at, token }) {
  const scalars = [...text.matchAll(SCALAR)];
  if (scalars.length === 0) return text;
  const { index, 0: found } = scalars[at % scalars.length];
  return text.slice(0, index) + token + text.slice(index + found.length);
}

function sourceText({ source, edits, tokens, framing }) {
  const { jsonl, documents, name } = corpus[source % corpus.length];
  const changed = structuredClone(documents);
  for (const edit of edits) applyEdit(changed, edit);
  const lines = changed.map((document) => JSON.stringify(document));
  let text = tokens.reduce((current, token) => applyToken(current, token), lines.join('\n'));
  if (jsonl) text += '\n';
  if (framing === 'bom') text = `\ufeff${text}`;
  if (framing === 'crlf') text = text.replaceAll('\n', '\r\n');
  if (framing === 'cr') text = text.replaceAll('\n', '\r');
  return { name, text, extension: jsonl ? 'jsonl' : 'json' };
}

// What each option set asks. A function option has a name here, and each language builds it.
const OPTION_SETS = [
  {},
  { where: { error: true } },
  { where: { error: false } },
  { where: { scoreBelow: { quality: 0.5 } } },
  { where: { error: true, scoreBelow: { quality: 0.5 } } },
  { where: { attributes: { 'input.value': 'root input' } } },
  { input: 'output.value', output: 'input.value', limit: 1 },
  { redact: 'upper' },
  { pick: true },
  { limit: 1, existing: [{ id: 'e', input: 'from an array' }] },
  { limit: 2 },
  { existing: [{ id: 'e', input: 'root input' }] },
];

function nodeOptions(options) {
  const { redact, pick, ...rest } = options;
  return {
    redact:
      redact === 'upper'
        ? (content) => ({
            ...content,
            input: typeof content.input === 'string' ? content.input.toUpperCase() : content.input,
          })
        : null,
    ...(pick && {
      input: (trace) => trace.spans[0].attributes['input.value'],
      output: (trace) => trace.spans.at(-1).attributes['output.value'],
    }),
    ...rest,
  };
}

const basename = (file) => file.replaceAll('\\', '/').split('/').pop();

// The messages of core's span checks name the fields of each language's own API
// (`context.span_id`, `spanContext().spanId`). Python's are rewritten in the spelling of
// TypeScript's by this table, and the rest of each message is compared.
const SPAN_SPELLINGS = [
  [/^spans_of: /, 'spansOf: '],
  [/readable_spans\[(\d+)\]\.status\.status_code\.value/g, 'readableSpans[$1].status.code'],
  [/readable_spans\[(\d+)\]\.context\b/g, 'readableSpans[$1].spanContext()'],
  [/readable_spans\[(\d+)\]\.(start|end)_time/g, 'readableSpans[$1].$2Time'],
  [/readable_spans\[(\d+)\]/g, 'readableSpans[$1]'],
  [/(?<![.\w])context\./g, 'spanContext().'],
  [/\.span_id\b/g, '.spanId'],
  [/\.trace_id\b/g, '.traceId'],
  [/precede start_time/g, 'precede startTime'],
];
const inTypeScriptSpelling = (text) =>
  SPAN_SPELLINGS.reduce((spelled, [from, to]) => spelled.replace(from, to), text);

// Key order is not part of the answer. `spell` rewrites each text.
function plain(value, spell = (text) => text) {
  if (Array.isArray(value)) return value.map((item) => plain(item, spell));
  if (typeof value === 'string') return spell(value);
  if (value === null || typeof value !== 'object') return value;
  return Object.fromEntries(
    Object.keys(value)
      .sort()
      .map((key) => [key, plain(value[key], spell)]),
  );
}
const clean = (message, path) => String(message).replaceAll(path, 'FILE');

async function nodeFile(path) {
  const { traces, problems } = await readTraces([path]);
  const cases = [];
  for (const options of OPTION_SETS) {
    try {
      cases.push({ ok: await casesFromTraces(traces, nodeOptions(options)) });
    } catch (error) {
      cases.push({ err: error.message });
    }
  }
  return {
    traces: traces.map((trace) => ({ ...trace, file: basename(trace.file) })),
    problems: problems.map((problem) => ({ ...problem, file: basename(problem.file) })),
    cases,
  };
}

async function nodeAnswer(path) {
  try {
    return { ok: plain(JSON.parse(JSON.stringify(await nodeFile(path)))) };
  } catch (error) {
    return { err: clean(error.message, path) };
  }
}

function pythonAnswer(reply, path) {
  if ('ok' in reply) return { ok: plain(reply.ok, inTypeScriptSpelling) };
  return { err: clean(inTypeScriptSpelling(reply.err.replace(/^\w+: /, '')), path) };
}

// Compares the parts of an answer one by one, so that a failure shows the part that differs.
function expectSameFile(ts, py, what) {
  if (!(ts.ok && py.ok)) return expectSame(ts, py, what);
  expectSame(ts.ok.problems, py.ok.problems, `${what}: problems`);
  expectSame(ts.ok.traces, py.ok.traces, `${what}: traces`);
  for (const [index, options] of OPTION_SETS.entries()) {
    expectSame(
      ts.ok.cases[index],
      py.ok.cases[index],
      `${what}: cases for ${JSON.stringify(options)}`,
    );
  }
}

// The changed files that the property makes after the fixtures as they are.
const CHANGED_FILES = 90;

// What the option sets reached in the whole run, from the TypeScript answers: files that had a
// trace, traces that a set matched, cases that it made, and the paths that need data to be taken.
function reachOf(answers) {
  const total = (test) => answers.filter(test).length;
  return {
    withCases: total(({ cases }) => cases.some(({ ok }) => ok?.cases.length > 0)),
    discarded: total(({ cases }) => cases.some(({ ok }) => ok?.discarded > 0)),
    limited: total(({ cases }) => cases.some(({ ok }) => ok?.stoppedBy === 'limit')),
    perSet: OPTION_SETS.map((options, index) => ({
      options,
      matched: total(({ cases }) => cases[index].ok?.matched > 0),
      made: total(({ cases }) => cases[index].ok?.cases.length > 0),
    })),
  };
}

// A run that reaches no cases compares empty answers: the guard fails it.
function checkReach(answers) {
  const reach = reachOf(answers);
  const gaps = [
    ...(reach.withCases < 20 ? [`only ${reach.withCases} files made cases; need 20`] : []),
    ...(reach.discarded < 1 ? ['no set discarded a duplicate'] : []),
    ...(reach.limited < 1 ? ['no set stopped at its limit'] : []),
    ...reach.perSet.flatMap(({ options, matched, made }) => [
      ...(matched < 1 ? [`${JSON.stringify(options)} matched a trace in ${matched} files`] : []),
      ...(made < 1 ? [`${JSON.stringify(options)} made no case`] : []),
    ]),
  ];
  if (gaps.length > 0)
    throw new Error(`the trace files do not reach the options:\n${gaps.join('\n')}`);
}

export function traceProperties(oracle, { directory }) {
  return [
    {
      name: 'traces: fixture and changed trace files give the same traces, problems and cases',
      runs: 1,
      seed: 196,
      arbitrary: fc.constant(null),
      async predicate() {
        const fixtures = corpus.map((_, source) => ({
          source,
          edits: [],
          tokens: [],
          framing: 'lf',
        }));
        const changed = fc.sample(traceFile, { numRuns: CHANGED_FILES, seed: 196 });
        const answers = [];
        for (const [index, generated] of [...fixtures, ...changed].entries()) {
          const { name, text, extension } = sourceText(generated);
          const path = join(directory, `trace-${index}.${extension}`);
          writeFileSync(path, text);
          try {
            const ts = await nodeAnswer(path);
            expectSameFile(
              ts,
              pythonAnswer(
                await oracle.ask({ op: 'traceFile', path, optionSets: OPTION_SETS }),
                path,
              ),
              `${name} ${JSON.stringify({ ...generated, source: undefined })}`,
            );
            if ('ok' in ts) answers.push(ts.ok);
          } finally {
            rmSync(path);
          }
        }
        checkReach(answers);
      },
    },
  ];
}
