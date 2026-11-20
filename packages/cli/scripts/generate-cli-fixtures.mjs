import { readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { main } from '../dist/esm/cli.js';
import { toJson } from '../dist/esm/commands/output.js';
import { renderComparison } from '../dist/esm/render/comparison.js';
import { runReport } from './report-histories.mjs';

const fixtureRoot = new URL('../../../spec/fixtures/cli/', import.meta.url);
const args = process.argv.slice(2);
if (args.length > 1 || (args.length === 1 && args[0] !== '--check')) {
  throw new Error('usage: node packages/cli/scripts/generate-cli-fixtures.mjs [--check]');
}
const check = args[0] === '--check';
const cases = JSON.parse(await readFile(new URL('cases.json', fixtureRoot), 'utf8'));
const comparisons = JSON.parse(
  await readFile(new URL('comparison-cases.json', fixtureRoot), 'utf8'),
);
const reports = JSON.parse(await readFile(new URL('report-cases.json', fixtureRoot), 'utf8'));
const outputs = new Map();

/** Keeps the output of a case. Cases that share a file must write the same text. */
function record(name, path, text) {
  const output = text.toWellFormed();
  const previous = outputs.get(path);
  if (previous !== undefined && previous !== output) {
    throw new Error(`${name}: another case has different output in ${path}`);
  }
  outputs.set(path, output);
}

process.chdir(fileURLToPath(fixtureRoot));
for (const row of cases) {
  let stdout = '';
  let stderr = '';
  const code = await main(row.args, {
    stdout: (text) => {
      stdout += text;
    },
    stderr: (text) => {
      stderr += text;
    },
  });
  const expectedStderr = row.stderr.map((line) => `${line}\n`).join('');
  if (code !== row.exitCode || stderr.toWellFormed() !== expectedStderr) {
    throw new Error(
      `${row.name}: expected exit ${row.exitCode} and stderr ${JSON.stringify(expectedStderr)}; got exit ${code} and stderr ${JSON.stringify(stderr)}`,
    );
  }
  record(row.name, row.expected, stdout);
}

// The `compare` renderer, from models. The JSON format is the model, as `toJson` writes it.
for (const { name, format, model, expected } of comparisons.renders) {
  record(name, expected, format === 'json' ? toJson(model) : renderComparison(model, format));
}

// The `report` cases write their histories into a new folder each (`report-histories.mjs`).
for (const row of reports) {
  const { code, stdout, stderr } = await runReport(row, main);
  const expectedStderr = row.stderr.map((line) => `${line}\n`).join('');
  if (code !== 0 || stderr !== expectedStderr) {
    throw new Error(
      `${row.name}: expected exit 0 and stderr ${JSON.stringify(expectedStderr)}; got exit ${code} and stderr ${JSON.stringify(stderr)}`,
    );
  }
  record(row.name, row.expected, stdout);
}

let stale = false;
for (const [path, text] of outputs) {
  const url = new URL(path, fixtureRoot);
  if (check) {
    const actual = await readFile(url, 'utf8').catch((error) => {
      if (error.code === 'ENOENT') return undefined;
      throw error;
    });
    if (actual !== text) {
      process.stderr.write(`stale CLI fixture: ${path}\n`);
      stale = true;
    }
  } else {
    await writeFile(url, text, 'utf8');
  }
}
if (stale) process.exitCode = 1;
else process.stdout.write(`${check ? 'Checked' : 'Wrote'} ${outputs.size} CLI fixture outputs.\n`);
