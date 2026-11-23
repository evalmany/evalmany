// `--pass` keeps the priority rule. The process exits with the compare status: 1 is a regression. A
// CLI that cannot run has no verdict, so the exit code is 2.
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
const { report, comparison } = await runHistoryWorkflow(revision).catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(2);
});

if (report.status !== 0) {
  process.stderr.write(report.stderr);
  process.exit(report.status);
}

process.stdout.write(report.stdout);
process.stdout.write('\n');
process.stdout.write(comparison.stdout);
process.stderr.write(comparison.stderr);
process.exitCode = comparison.status;
