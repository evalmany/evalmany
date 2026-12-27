// Runs properties that the two languages must share, with fast-check and a fixed seed for each. A
// property generates a value (or a scenario, a file, a folder, a history), gives it to the built
// TypeScript packages and to the Python packages (scripts/parity/oracle.py, one process for the
// whole run), and fails when the two answer differently. The properties are: canonical JSON, the
// description of a value, the check of a value in an event, the nesting check, the text of a
// number, Wilson intervals, pass@k and the difference of two rates, the class of a thrown value,
// the dataset hash, the readers of run files and folders and of JSON Lines, CSV, YAML and TOML case
// files and their hashes, the YAML and JSON Lines drafts that each language writes and both read,
// the scorers (the shared corpus, and generated rows for text, list, JSON, loop, numeric, audio and
// voice scorers), the traces and cases that `readTraces` and `casesFromTraces` make of changed
// fixture files, Fisher tails, the text, Markdown and JSON of `evalmany compare` and `evalmany
// report`, init workspace globs, JUnit XML, OpenTelemetry spans, the transforms and expanded cases
// of `@evalmany/redteam`, and runs of scenarios (outcomes, counts, set checks, summary, and whole
// events). The comparison of an event replaces only a run id, a timestamp, a duration, the offset
// of a log line, an error stack and the package name of the core. When concurrency is above 1, it
// groups events of cases that ran together by case. A serial run keeps the event order, and events
// of one case keep their order in both modes. Each property has a fixed seed, so a failure is the
// same on every run. A failure prints the seed and the smallest case that fast-check found.
// The step needs the build (`pnpm build`) and the Python workspace (`uv sync`).
//
//   node scripts/parity.mjs [part of a property name ...]    (default: every property)
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { caseFileProperties } from './parity/case-files.mjs';
import { casesProperties } from './parity/cases.mjs';
import { cliProperties } from './parity/cli.mjs';
import { datasetProperties } from './parity/dataset.mjs';
import { errorProperties } from './parity/errors.mjs';
import { fisherProperties } from './parity/fisher.mjs';
import { initGlobsProperties } from './parity/init-globs.mjs';
import { junitProperties } from './parity/junit.mjs';
import { startOracle } from './parity/oracle.mjs';
import { otelProperties } from './parity/otel.mjs';
import { readerProperties } from './parity/reader.mjs';
import { redteamProperties } from './parity/redteam.mjs';
import { runProperties } from './parity/run.mjs';
import { scenarioProperties } from './parity/scenarios.mjs';
import { scorerProperties } from './parity/scorers.mjs';
import { traceProperties } from './parity/traces.mjs';
import { valueProperties } from './parity/values.mjs';

const parts = process.argv.slice(2);
const directory = mkdtempSync(join(tmpdir(), 'evalmany-parity-'));
const oracle = startOracle();
let passed = false;
try {
  passed = await runProperties(
    [
      ...valueProperties(oracle),
      ...errorProperties(oracle),
      ...datasetProperties(oracle),
      ...readerProperties(oracle, { directory }),
      ...casesProperties(oracle, { directory }),
      ...caseFileProperties(oracle, { directory }),
      ...scorerProperties(oracle),
      ...traceProperties(oracle, { directory }),
      ...cliProperties(oracle, { directory }),
      ...initGlobsProperties(oracle),
      ...junitProperties(oracle, { directory }),
      ...otelProperties(oracle),
      ...redteamProperties(oracle),
      ...fisherProperties(oracle),
      ...scenarioProperties(oracle),
    ],
    { parts },
  );
} catch (error) {
  console.log(`✗ parity: ${error.message}`);
} finally {
  await oracle.close();
  rmSync(directory, { recursive: true, force: true });
}
process.exitCode = passed ? 0 : 1;
