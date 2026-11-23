import { type SpawnSyncReturns, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { type RunResult, runEval } from '@trialkit/core';
import { jsonlFile } from '@trialkit/core/node';
import type { Revision } from './classify.ts';
import { MODEL_LABEL, triageEval } from './triage.eval.ts';

/**
 * The longest that one call of the `trialkit` CLI may run. A safety net for a CLI that hangs, not a
 * bound on speed. It is shorter than the test limit of vitest.config.ts (60 s), so a hung CLI fails
 * the test with the reason `ETIMEDOUT` and does not leave Vitest waiting for a call that never returns.
 */
const CLI_TIMEOUT_MS = 30_000;

export interface CliOutput {
  status: number;
  stdout: string;
  stderr: string;
}

export interface GeneratedHistories {
  baseDir: string;
  headDir: string;
  baseRuns: [RunResult, RunResult];
  headRun: RunResult;
}

export interface WorkflowResult extends GeneratedHistories {
  report: CliOutput;
  comparison: CliOutput;
}

async function recordRun(dir: string, revision: Revision): Promise<RunResult> {
  return runEval(triageEval(revision), {
    reporters: [jsonlFile({ dir })],
    config: { revision },
    labels: {
      model: MODEL_LABEL,
    },
  });
}

export async function generateHistories(
  rootDir: string,
  headRevision: Revision = 'first-match',
): Promise<GeneratedHistories> {
  const baseDir = join(rootDir, 'base');
  const headDir = join(rootDir, 'head');
  const firstBase = await recordRun(baseDir, 'priority');
  const secondBase = await recordRun(baseDir, 'priority');
  const headRun = await recordRun(headDir, headRevision);
  return { baseDir, headDir, baseRuns: [firstBase, secondBase], headRun };
}

/** Runs the built CLI. A comparison that blocks promotion still writes a report. */
export function invokeCli(args: readonly string[]): CliOutput {
  if (args[0] === 'compare' && args.some((arg) => arg === '--out' || arg.startsWith('--out='))) {
    throw new Error('invokeCli returns comparison output in stdout; do not supply --out');
  }
  const dir = args[0] === 'compare' ? mkdtempSync(join(tmpdir(), 'trialkit-compare-')) : undefined;
  const report = dir && join(dir, 'comparison.txt');
  try {
    const command = [trialkitBin(), ...args];
    if (report) command.push('--out', report);
    return cliOutput(
      spawnSync(process.execPath, command, {
        encoding: 'utf8',
        timeout: CLI_TIMEOUT_MS,
      }),
      report,
    );
  } finally {
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
}

/** Only a completed comparison writes the fresh report. Startup output is not a verdict. */
export function cliOutput(
  {
    error,
    signal,
    status,
    stdout,
    stderr,
  }: Pick<SpawnSyncReturns<string>, 'error' | 'signal' | 'status' | 'stdout' | 'stderr'>,
  report?: string,
): CliOutput {
  if (error) throw new Error(`trialkit did not run to the end: ${error.message}`, { cause: error });
  if (status === null) throw new Error(`trialkit ended on the signal ${signal}`);
  const written = report && `trialkit: wrote ${report}`;
  const lines = stderr.split('\n');
  if (status !== 0 && !(status === 1 && written && lines.includes(written))) {
    throw new Error(`trialkit failed (exit ${status}): ${stderr.trim()}`);
  }
  return {
    status,
    stdout: report ? readFileSync(report, 'utf8') : stdout,
    stderr: written ? lines.filter((line) => line !== written).join('\n') : stderr,
  };
}

export async function withIsolatedDir<T>(fn: (rootDir: string) => Promise<T>): Promise<T> {
  // `realpathSync.native` expands 8.3 short names. The JavaScript `realpathSync` leaves them.
  const rootDir = realpathSync.native(mkdtempSync(join(tmpdir(), 'trialkit-history-')));
  try {
    return await fn(rootDir);
  } finally {
    rmSync(rootDir, { recursive: true, force: true });
  }
}

export async function runHistoryWorkflow(
  headRevision: Revision = 'first-match',
): Promise<WorkflowResult> {
  return withIsolatedDir(async (rootDir) => {
    const generated = await generateHistories(rootDir, headRevision);
    const report = invokeCli([
      'report',
      generated.baseDir,
      generated.headDir,
      '--by',
      'model',
      '--format',
      'markdown',
    ]);
    const comparison = invokeCli([
      'compare',
      generated.baseDir,
      generated.headDir,
      '--fail-on-regression',
      '--format',
      'markdown',
    ]);
    return { ...generated, report, comparison };
  });
}

/**
 * Node runs the file named by `bin`. The same function is in examples/config-from-db/promote.ts: each
 * example stays copyable on its own.
 */
function trialkitBin(): string {
  const manifest = createRequire(import.meta.url).resolve('trialkit/package.json');
  const { bin } = JSON.parse(readFileSync(manifest, 'utf8')) as { bin: { trialkit: string } };
  return join(dirname(manifest), bin.trialkit);
}
