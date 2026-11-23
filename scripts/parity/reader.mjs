// Properties: `readRuns` and `read_runs` find the same runs, events, kept attachments and problems
// in any file, and in any folder: odd bytes, line ends, byte order marks, depth, big numbers, odd
// file names and links, with and without the options `attachments` and `runIds`. Each case writes
// its files to a folder of its own and reads them in both languages.
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import fc from 'fast-check';
import { readRuns } from '../../packages/core/dist/esm/node/index.js';
import { inCi } from '../smoke-runtimes.mjs';
import { expectSame, firstDifference, okOf } from './check.mjs';
import { numberWire, text } from './wire.mjs';

const REQUIRED = {
  RunStarted: ['time', 'evalName', 'dataset', 'library', 'policy', 'labels'],
  CaseStarted: ['time', 'caseId', 'tags'],
  TrialStarted: ['time', 'caseId', 'trial'],
  TrialCompleted: ['time', 'caseId', 'trial', 'outcome', 'scores', 'durationMs'],
  CaseCompleted: ['time', 'caseId', 'outcome', 'passes', 'failures', 'errors'],
  CheckCompleted: ['time', 'name', 'outcome'],
  RunCompleted: ['time', 'summary'],
};
const TYPES = [...Object.keys(REQUIRED), 'AttachmentAdded'];

const rarely = (arbitrary, rarity) =>
  fc.oneof({ weight: rarity, arbitrary: fc.constant(undefined) }, { weight: 1, arbitrary });
const runId = fc.constantFrom(
  'r1',
  'r2',
  'r3',
  '',
  '__proto__',
  'constructor',
  'r\u2028',
  'r\ud800',
);
// The text after `"schemaVersion":`. Integers of 400 and 4301 digits (the member `big` of an event
// has 400, 4300 or 4301): `JSON.parse` reads each as `Infinity`, and the `int` of Python refuses
// the longest.
const schemaVersion = fc.oneof(
  { weight: 8, arbitrary: fc.constant('1') },
  {
    weight: 1,
    arbitrary: fc.constantFrom(
      '1.0',
      '1e0',
      '"1"',
      '2',
      'true',
      'null',
      '0.1e1',
      '1.0000000000000001',
      '-0',
      '10e-1',
      'NaN',
      'MISSING',
      '[1]',
      '{"b":1}',
      '1e400',
      '1'.padEnd(400, '0'),
      '1'.padEnd(4301, '0'),
    ),
  },
);

/** One line of an event, as text. */
const eventLine = fc
  .record({
    type: fc.oneof(
      { weight: 9, arbitrary: fc.constantFrom(...TYPES) },
      { weight: 1, arbitrary: fc.constantFrom('Other', '__proto__', 'hasOwnProperty', '') },
    ),
    runId,
    schemaVersion,
    drop: rarely(fc.integer({ min: 0, max: 5 }), 8),
    nullify: rarely(fc.integer({ min: 0, max: 5 }), 8),
    name: fc.constantFrom('run', 'reply', 1, null),
    extra: rarely(text, 2),
    bigNumber: rarely(fc.constantFrom(400, 4300, 4301), 12),
    pad: fc.constantFrom('', ' ', '\t', ' \t '),
  })
  .map((line) => {
    const fields = Object.hasOwn(REQUIRED, line.type) ? REQUIRED[line.type] : [];
    const members = [`"type":${JSON.stringify(line.type)}`];
    if (line.schemaVersion !== 'MISSING') members.push(`"schemaVersion":${line.schemaVersion}`);
    members.push(`"runId":${JSON.stringify(line.runId)}`);
    fields.forEach((field, index) => {
      if (index !== line.drop) {
        members.push(`${JSON.stringify(field)}:${index === line.nullify ? 'null' : '1'}`);
      }
    });
    if (line.type === 'AttachmentAdded') {
      members.push(`"name":${JSON.stringify(line.name)}`, '"caseId":"c","trial":1,"value":null');
    }
    if (line.extra !== undefined) members.push(`"extra":${JSON.stringify(line.extra)}`);
    if (line.bigNumber !== undefined) members.push(`"big":${'9'.repeat(line.bigNumber)}`);
    return `${line.pad}{${members.join(',')}}${line.pad}`;
  });

/** A line nested near the limit of 500 levels. The event itself is one level. */
const deepLine = fc
  .tuple(
    fc.integer({ min: 495, max: 505 }),
    fc.constantFrom('arrays', 'objects', 'brackets in a string'),
    runId,
  )
  .map(([levels, of, id]) => {
    const head = `{"type":"AttachmentAdded","schemaVersion":1,"runId":${JSON.stringify(id)},"name":"run","v":`;
    if (of === 'brackets in a string') return `${head}"${'['.repeat(levels)}"}`;
    const inner = of === 'arrays' ? '[]' : '{}';
    const [open, close] = of === 'arrays' ? ['[', ']'] : ['{"k":', '}'];
    return `${head}${open.repeat(levels - 2)}${inner}${close.repeat(levels - 2)}}`;
  });

const garbageLine = fc.oneof(
  fc.constantFrom(
    '',
    ' ',
    '\t',
    '\u00a0',
    '\ufeff',
    '\u3000',
    '\u0085',
    '\u2028',
    'NaN',
    '[1,2]',
    '"text"',
    '42',
    'null',
    '{"type":1}',
    '{"type":"RunStarted","schemaVersion":NaN,"runId":"r1"}',
    '{"a":Infinity}',
    '{',
    '}',
    '{"type":"x"',
    '\u0000',
    '{"type":"RunStarted"}\u0000',
  ),
  text,
);

/** A line as bytes: UTF-8 text, or text with bytes that are not UTF-8 inside a string. */
const lineBytes = fc.oneof(
  { weight: 6, arbitrary: eventLine.map((line) => Buffer.from(line, 'utf8')) },
  { weight: 2, arbitrary: garbageLine.map((line) => Buffer.from(line, 'utf8')) },
  { weight: 1, arbitrary: deepLine.map((line) => Buffer.from(line, 'utf8')) },
  {
    weight: 1,
    arbitrary: fc
      .tuple(eventLine, fc.uint8Array({ minLength: 1, maxLength: 4 }), fc.nat())
      .map(([line, bytes, at]) => {
        // Bytes inside the string that follows `"runId":`, or anywhere.
        const raw = Buffer.from(line, 'utf8');
        const quote = raw.indexOf(0x22, raw.indexOf(0x72));
        const position = quote > 0 ? quote + 1 : at % (raw.length + 1);
        return Buffer.concat([
          raw.subarray(0, position),
          Buffer.from(bytes),
          raw.subarray(position),
        ]);
      }),
  },
  { weight: 1, arbitrary: fc.uint8Array({ maxLength: 12 }).map((bytes) => Buffer.from(bytes)) },
);

const lineEnd = fc.constantFrom('\n', '\n', '\n', '\r\n', '\r', '\u2028', '\u0085');

/** The lines of a whole run in order, so that grouping, completion and duplicates get tested. */
const wholeRun = fc
  .tuple(runId, fc.integer({ min: 0, max: 4 }), fc.boolean(), fc.constantFrom('run', 'reply'))
  .map(([id, cases, complete, name]) => {
    const head = (type) => `{"type":"${type}","schemaVersion":1,"runId":${JSON.stringify(id)}`;
    const lines = [
      `${head('RunStarted')},"time":1,"evalName":1,"dataset":1,"library":1,"policy":1,"labels":1}`,
    ];
    for (let c = 0; c < cases; c++) {
      lines.push(`${head('CaseStarted')},"time":1,"caseId":"c${c}","tags":[]}`);
      lines.push(
        `${head('AttachmentAdded')},"name":"${name}","caseId":"c${c}","trial":1,"value":{"input":${c}}}`,
      );
      lines.push(
        `${head('CaseCompleted')},"time":1,"caseId":"c${c}","outcome":"pass","passes":1,"failures":0,"errors":0}`,
      );
    }
    if (complete) lines.push(`${head('RunCompleted')},"time":1,"summary":{"ok":true}}`);
    return lines;
  });

/** The bytes of a file: a byte order mark, lines of events and of garbage, and line ends. */
const fileBytes = fc
  .record({
    bom: fc.constantFrom('', '', '', '\ufeff', '\ufeff\ufeff', '\ufeff\n'),
    lines: fc
      .array(
        fc.oneof(
          { weight: 3, arbitrary: fc.tuple(lineBytes, lineEnd).map((pair) => [pair]) },
          {
            weight: 1,
            arbitrary: fc
              .tuple(wholeRun, lineEnd)
              .map(([lines, end]) => lines.map((line) => [Buffer.from(line, 'utf8'), end])),
          },
        ),
        { maxLength: 8 },
      )
      .map((groups) => groups.flat()),
    lastEnd: fc.boolean(),
  })
  .map(({ bom, lines, lastEnd }) => {
    const parts = [Buffer.from(bom, 'utf8')];
    lines.forEach(([line, end], index) => {
      parts.push(line);
      if (index < lines.length - 1 || lastEnd) parts.push(Buffer.from(end, 'utf8'));
    });
    return Buffer.concat(parts);
  });

// Names that sort differently by UTF-16 code units and by code points (U+FF01, U+1F600, U+E000),
// and by code units and by case (`B` before `a`), and folders. No two names differ in case only:
// a file system that ignores case makes one file of them, and the folder of the case would differ
// from one machine to the next.
const fileNames = fc.uniqueArray(
  fc.constantFrom(
    'a.jsonl',
    'B.jsonl',
    '\uff01.jsonl',
    '\u{1f600}.jsonl',
    '\ue000.jsonl',
    'sub/c.jsonl',
    'sub-c.jsonl',
    'é.jsonl',
    'z.jsonl',
  ),
  { minLength: 2, maxLength: 3 },
);

/** How a file of a folder is made: its own bytes, or a link to a file outside or in the folder. */
const fileKind = fc.constantFrom(
  'file',
  'file',
  'link to a file outside',
  'link to the first file',
);

const attachments = fc.constantFrom(undefined, ['run'], ['run', 'reply']);

// The run ids that a case may select: those that the generator makes (not the empty one), and one
// that it does not make. Most cases select none.
const selectedRunIds = fc.option(
  fc.subarray(['r1', 'r2', 'r3', '__proto__', 'constructor', 'r\u2028', 'r\ud800', 'absent']),
  { nil: undefined, freq: 2 },
);

/** The value, with a number that JSON cannot write (`Infinity`) in the tagged form of the oracle. */
function tagged(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : numberWire(value);
  if (Array.isArray(value)) return value.map(tagged);
  if (value === null || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).map(([name, member]) => [name, tagged(member)]));
}

/** The options of a read: the names of the attachments to keep, and the ids of the runs to read. */
function optionsOf({ names, runIds }) {
  return { ...(names && { attachments: names }), ...(runIds && { runIds }) };
}

/** What a reader finds, in the form of the oracle's answer, with `base` cut off the paths. */
async function found(path, chosen, base) {
  const files = [];
  for await (const file of readRuns([path], optionsOf(chosen))) {
    files.push({
      file: relative(base, file.file).replaceAll('\\', '/'),
      runs: file.runs.map((run) => ({
        runId: run.runId,
        complete: run.complete,
        events: run.events.map(tagged),
        attachments: run.attachments.map(tagged),
      })),
      problems: file.problems.map(({ reason, line }) => ({
        reason: reason.replaceAll(base, 'DIR').replaceAll('\\', '/'),
        ...(line !== undefined && { line }),
      })),
    });
  }
  return files;
}

/** The answer of the oracle in the same form. */
async function pythonFound(oracle, path, { names, runIds }, base) {
  const reply = await oracle.ask({
    op: 'read',
    path,
    attachments: names ?? null,
    runIds: runIds ?? null,
  });
  return okOf(reply).map((file) => ({
    file: relative(base, file.file).replaceAll('\\', '/'),
    runs: file.runs,
    problems: file.problems.map((problem) => ({
      ...problem,
      reason: problem.reason.replaceAll(base, 'DIR').replaceAll('\\', '/'),
    })),
  }));
}

/** Compares what the two readers found in `path`, and names the first difference. */
async function expectSameRuns(oracle, path, chosen, base, what) {
  const ts = await found(path, chosen, base);
  const py = await pythonFound(oracle, path, chosen, base);
  const difference = firstDifference(JSON.stringify(ts), JSON.stringify(py));
  expectSame(ts, py, `${what}, options ${JSON.stringify(optionsOf(chosen))}\n    ${difference}`);
}

/**
 * A function that makes a symbolic link. A machine that cannot link (Windows lets administrators
 * and developers do it) has the target copied and one notice. In CI the call throws: a property
 * that copies does not test links, and must not pass as if it did.
 */
export function linker({ symlink = symlinkSync, env = process.env, log = console.log } = {}) {
  let told = false;
  return function link(target, path, bytes) {
    try {
      symlink(target, path, 'file');
      return;
    } catch (error) {
      if (inCi(env)) {
        throw new Error(
          `cannot make a symbolic link, and the folder property tests links: ${error.message}`,
          {
            cause: error,
          },
        );
      }
      if (!told) {
        told = true;
        log(
          `! no symbolic links here (${error.message}): the folders of the next cases copy the files, and do not test links`,
        );
      }
    }
    writeFileSync(path, bytes);
  };
}

export function readerProperties(oracle, { directory, link = linker() }) {
  const root = mkdtempSync(join(directory, 'reader-'));
  let counter = 0;

  /** Writes the files of a folder: the first one as a file, the others as their kinds say. */
  function writeFolder(folder, names, kinds, contents) {
    for (const [index, name] of names.entries()) {
      const path = join(folder, name);
      mkdirSync(dirname(path), { recursive: true });
      if (index === 0 || kinds[index] === 'file') {
        writeFileSync(path, contents[index]);
      } else if (kinds[index] === 'link to the first file') {
        link(join(folder, names[0]), path, contents[0]);
      } else {
        const outside = join(root, `outside-${counter++}.jsonl`);
        writeFileSync(outside, contents[index]);
        link(outside, path, contents[index]);
      }
    }
  }

  return [
    {
      name: 'reading a file: the same runs, events, attachments and problems',
      runs: 200,
      seed: 5,
      arbitrary: fc.record({ bytes: fileBytes, names: attachments, runIds: selectedRunIds }),
      async predicate({ bytes, ...chosen }) {
        const path = join(root, `file-${counter++}.jsonl`);
        writeFileSync(path, bytes);
        try {
          await expectSameRuns(oracle, path, chosen, root, `bytes ${bytes.toString('hex')}`);
        } finally {
          rmSync(path, { force: true });
        }
      },
    },
    {
      name: 'reading a folder: the same runs and problems, from the same files',
      runs: 60,
      seed: 6,
      arbitrary: fc.record({
        contents: fc.array(fileBytes, { minLength: 3, maxLength: 3 }),
        fileNames,
        kinds: fc.array(fileKind, { minLength: 3, maxLength: 3 }),
        names: attachments,
        runIds: selectedRunIds,
      }),
      async predicate({ contents, fileNames: files, kinds, ...chosen }) {
        const folder = join(root, `folder-${counter++}`);
        try {
          writeFolder(folder, files, kinds, contents);
          const what = `names ${JSON.stringify(files)} kinds ${JSON.stringify(kinds)}`;
          await expectSameRuns(oracle, folder, chosen, folder, what);
        } finally {
          rmSync(folder, { recursive: true, force: true });
        }
      },
    },
  ];
}
