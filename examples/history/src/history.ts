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

export function invokeCli(args: readonly string[]): CliOutput {
  const { status, stdout, stderr } = spawnSync(process.execPath, [trialkitBin(), ...args], {
    encoding: 'utf8',
  });
  return { status: status ?? 1, stdout, stderr };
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

/** Node runs the file named by `bin`. */
export function trialkitBin(): string {
  const manifest = createRequire(import.meta.url).resolve('trialkit/package.json');
  const { bin } = JSON.parse(readFileSync(manifest, 'utf8')) as { bin: { trialkit: string } };
  return join(dirname(manifest), bin.trialkit);
}
