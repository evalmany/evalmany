// Generates baseline and pull-request histories in an isolated temporary directory, prints the
// Markdown trend report (`trialkit report`) and the pull-request gate (`trialkit compare
// --fail-on-regression`), and exits with the gate's exit code (1 on regression, 0 with --pass).
import { parseArgs } from 'node:util';
import type { Revision } from '../src/classify.ts';
import { runHistoryWorkflow } from '../src/history.ts';

const USAGE = 'usage: node scripts/history.ts [--pass]';

function readRevision(): Revision {
  try {
    const parsed = parseArgs({ options: { pass: { type: 'boolean', default: false } } });
    return parsed.values.pass ? 'priority' : 'first-match';
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    console.error(USAGE);
    process.exit(2);
  }
}

const revision = readRevision();
const { report, comparison } = await runHistoryWorkflow(revision);

if (report.status !== 0) {
  process.stderr.write(report.stderr);
  process.exit(report.status);
}

process.stdout.write(report.stdout);
process.stdout.write('\n');
process.stdout.write(comparison.stdout);
process.stderr.write(comparison.stderr);
process.exitCode = comparison.status;
