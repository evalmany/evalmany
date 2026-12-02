import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

// Unicode Character Database 17.0.0, https://www.unicode.org/Public/17.0.0/ucd/
const inputs = {
  'UnicodeData.txt': '2e1efc1dcb59c575eedf5ccae60f95229f706ee6d031835247d843c11d96470c',
  'SpecialCasing.txt': 'efc25faf19de21b92c1194c111c932e03d2a5eaf18194e33f1156e96de4c9588',
  'DerivedCoreProperties.txt': '24c7fed1195c482faaefd5c1e7eb821c5ee1fb6de07ecdbaa64b56a99da22c08',
};
const [directory, flag, extra] = process.argv.slice(2);
if (!directory || (flag !== undefined && flag !== '--check') || extra !== undefined) {
  throw new Error(
    'usage: node scripts/generate-scorer-casing.mjs <UCD 17.0.0 directory> [--check]',
  );
}

function source(name) {
  const bytes = readFileSync(join(directory, name));
  const hash = createHash('sha256').update(bytes).digest('hex');
  if (hash !== inputs[name])
    throw new Error(`${name}: SHA-256 ${hash}; use the Unicode 17.0.0 file`);
  return bytes.toString('utf8').split('\n');
}

const hex = (text) => Number.parseInt(text, 16);
const simple = new Map();
for (const line of source('UnicodeData.txt')) {
  const fields = line.split(';');
  if (fields[13]) simple.set(hex(fields[0]), hex(fields[13]));
}
const expanded = new Map();
for (const line of source('SpecialCasing.txt')) {
  const fields = line
    .split('#', 1)[0]
    .split(';')
    .map((field) => field.trim());
  if (!fields[0] || fields[4] !== '') continue;
  const from = hex(fields[0]);
  const points = fields[1].split(' ').map(hex);
  if (points.length === 1) {
    if (points[0] !== from) simple.set(from, points[0]);
    else simple.delete(from);
  } else {
    simple.delete(from);
    expanded.set(from, String.fromCodePoint(...points));
  }
}

// One row for adjacent points (stride 1) or alternating points (stride 2) with the same delta.
const deltas = [];
for (const [from, to] of [...simple].sort(([a], [b]) => a - b)) {
  const delta = to - from;
  const previous = deltas.at(-1);
  const step = from - (previous?.[1] ?? from);
  if (
    previous?.[3] === delta &&
    (step === 1 || step === 2) &&
    (previous[0] === previous[1] || previous[2] === step)
  ) {
    previous[1] = from;
    previous[2] = step;
  } else {
    deltas.push([from, from, 1, delta]);
  }
}

const cased = [];
const ignorable = [];
for (const line of source('DerivedCoreProperties.txt')) {
  const [span, property] = line
    .split('#', 1)[0]
    .split(';')
    .map((field) => field.trim());
  if (property !== 'Cased' && property !== 'Case_Ignorable') continue;
  const table = property === 'Cased' ? cased : ignorable;
  const [first, last = first] = span.split('..').map(hex);
  const previous = table.at(-1);
  if (previous !== undefined && first === previous[1] + 1) previous[1] = last;
  else table.push([first, last]);
}

const point = (value) => `0x${value.toString(16)}`;
const pyPoint = (value) => `0x${value.toString(16).toUpperCase()}`;
const rows = (table, indent, open, close, render = point) =>
  table
    .map(
      ([start, end, ...mapping]) =>
        `${indent}${open}${[render(start), render(end), ...mapping].join(', ')}${close},`,
    )
    .join('\n');
const additions = [...expanded].sort(([a], [b]) => a - b);
const notice =
  'Generated from Unicode 17.0.0 by scripts/generate-scorer-casing.mjs. See UNICODE-LICENSE.';
const ts = `// ${notice}

export const LOWER: readonly (readonly [number, number, number, number])[] = [
${rows(deltas, '  ', '[', ']')}
];

export const CASED: readonly (readonly [number, number])[] = [
${rows(cased, '  ', '[', ']')}
];

export const IGNORABLE: readonly (readonly [number, number])[] = [
${rows(ignorable, '  ', '[', ']')}
];

export const EXPANDED: Readonly<Partial<Record<number, string>>> = {
${additions.map(([from, to]) => `  ${from}: '${to}',`).join('\n')}
};
`;
const py = `# ${notice}

LOWER = (
${rows(deltas, '    ', '(', ')', pyPoint)}
)

CASED = (
${rows(cased, '    ', '(', ')', pyPoint)}
)

IGNORABLE = (
${rows(ignorable, '    ', '(', ')', pyPoint)}
)

EXPANDED = {
${additions.map(([from, to]) => `    ${pyPoint(from)}: ${JSON.stringify(to)},`).join('\n')}
}
`;
for (const [file, text] of [
  ['packages/scorers/src/lowercase-data.ts', ts],
  ['python/scorers/src/trialkit/scorers/_lowercase_data.py', py],
]) {
  const path = resolve(import.meta.dirname, '..', file);
  if (flag === '--check') {
    if (readFileSync(path, 'utf8') !== text)
      throw new Error(`${file}: regenerate the casing table`);
  } else {
    writeFileSync(path, text);
  }
}
console.log('Unicode 17.0.0 lowercase tables are current');
