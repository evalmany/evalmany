import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { type RunResult, runEval } from '@trialkit/core';
import { jsonlFile } from '@trialkit/core/node';
import type { Revision } from './classify.ts';
import { MODEL_LABEL, triageEval } from './triage.eval.ts';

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

/**
 * Generates two completed baseline runs in `<rootDir>/base` and one pull-request run in
 * `<rootDir>/head` using `@trialkit/core` and `jsonlFile`.
 */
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

/** Runs the `trialkit` CLI in a child process and returns its exit code, stdout, and stderr. */
export function invokeCli(args: readonly string[]): CliOutput {
  const { status, stdout, stderr } = spawnSync(process.execPath, [trialkitBin(), ...args], {
    encoding: 'utf8',
  });
  return { status: status ?? 1, stdout, stderr };
}

/** Runs `fn` with an isolated temporary directory that is always removed afterward. */
export async function withIsolatedDir<T>(fn: (rootDir: string) => Promise<T>): Promise<T> {
  const rootDir = realpathSync.native(mkdtempSync(join(tmpdir(), 'trialkit-history-')));
  try {
    return await fn(rootDir);
  } finally {
    rmSync(rootDir, { recursive: true, force: true });
  }
}

/**
 * Generates baseline and head histories in an isolated temporary directory, runs `trialkit report`
 * and `trialkit compare --fail-on-regression`, and removes the temporary directory.
 */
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

/** The `trialkit` command binary for Node.js to execute. */
export function trialkitBin(): string {
  const manifest = createRequire(import.meta.url).resolve('trialkit/package.json');
  const { bin } = JSON.parse(readFileSync(manifest, 'utf8')) as { bin: { trialkit: string } };
  return join(dirname(manifest), bin.trialkit);
}
