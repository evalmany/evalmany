// Runs properties that the two cores must share, with fast-check and a fixed seed for each. Each
// property generates a value (or a scenario, a file, a folder), gives it to the built
// @trialkit/core and to trialkit.core in Python (scripts/parity/oracle.py, one process for the whole
// run), and fails when the two answer differently. The properties are: canonical JSON, the
// description of a value, the check of a value in an event, the text of a number, Wilson intervals
// and the difference of two rates, the class of a thrown value, the dataset hash, the readers of
// JSON Lines files, case files and their hashes, Fisher tails, compare CLI JSON, and runs of
// scenarios (outcomes, counts, set checks, summary, and whole events). The comparison of an event
// replaces only a run id, a timestamp, a duration, the offset of a log line, an error stack and the
// package name of the core. When concurrency is above 1, it groups events of cases that ran together
// by case. A serial run keeps the event order, and events of one case keep their order in both modes.
// Each property has a fixed seed, so a failure is the same on every run, and the counts keep a run
// under 30 s. A failure prints the seed and the smallest case that fast-check found.
// The step needs the build (`pnpm build`) and the Python workspace (`uv sync`).
//
//   node scripts/parity.mjs [part of a property name ...]    (default: every property)
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import fc from 'fast-check';
import { caseFileProperties } from './parity/case-files.mjs';
import { casesProperties } from './parity/cases.mjs';
import { cliCompareProperties } from './parity/cli-compare.mjs';
import { datasetProperties } from './parity/dataset.mjs';
import { errorProperties } from './parity/errors.mjs';
import { fisherProperties } from './parity/fisher.mjs';
import { startOracle } from './parity/oracle.mjs';
import { readerProperties } from './parity/reader.mjs';
import { scenarioProperties } from './parity/scenarios.mjs';
import { scorerProperties } from './parity/scorers.mjs';
import { valueProperties } from './parity/values.mjs';
import { show } from './parity/wire.mjs';

/** Runs one property. Returns the number of cases that it ran, or `undefined` when it failed. */
async function check({ name, runs, seed, arbitrary, predicate }) {
  const started = performance.now();
  const outcome = await fc.check(fc.asyncProperty(arbitrary, predicate), { numRuns: runs, seed });
  const seconds = ((performance.now() - started) / 1000).toFixed(1);
  if (!outcome.failed) {
    console.log(`✓ ${name}: ${outcome.numRuns} cases (${seconds} s)`);
    return outcome.numRuns;
  }
  console.log(`✗ ${name}: failed at case ${outcome.numRuns} of ${runs} (seed ${seed})`);
  console.log(`  the smallest case: ${show(outcome.counterexample?.[0])}`);
  console.log(
    `  ${String(outcome.errorInstance?.message ?? outcome.error).replaceAll('\n', '\n  ')}`,
  );
  return undefined;
}

const parts = process.argv.slice(2);
const started = performance.now();
const directory = mkdtempSync(join(tmpdir(), 'trialkit-parity-'));
const oracle = startOracle();
let cases = 0;
let failed = 0;
try {
  const properties = [
    ...valueProperties(oracle),
    ...errorProperties(oracle),
    ...datasetProperties(oracle),
    ...readerProperties(oracle, { directory }),
    ...casesProperties(oracle, { directory }),
    ...caseFileProperties(oracle, { directory }),
    ...scorerProperties(oracle),
    ...cliCompareProperties(oracle, { directory }),
    ...fisherProperties(oracle),
    ...scenarioProperties(oracle),
  ].filter(({ name }) => parts.length === 0 || parts.some((part) => name.includes(part)));
  // A run that selected nothing, or never started a property, must not pass.
  if (properties.length === 0)
    throw new Error(`no property has ${JSON.stringify(parts)} in its name`);
  for (const property of properties) {
    const ran = await check(property);
    cases += ran ?? 0;
    failed += ran === undefined ? 1 : 0;
  }
  const seconds = ((performance.now() - started) / 1000).toFixed(1);
  console.log(
    failed === 0
      ? `✓ parity: ${properties.length} properties, ${cases} cases in ${seconds} s`
      : `✗ parity: ${failed} of ${properties.length} properties failed (${seconds} s)`,
  );
} catch (error) {
  console.log(`✗ parity: ${error.message}`);
  failed = 1;
} finally {
  await oracle.close();
  rmSync(directory, { recursive: true, force: true });
}
process.exitCode = failed === 0 ? 0 : 1;
