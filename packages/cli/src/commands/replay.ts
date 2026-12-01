import { closeSync, createReadStream, openSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { errorMessage } from '@trialkit/core/util';
import { UsageError } from './args.js';
import { project, runners } from './init/detect.js';
import type { PackageManager, Runner } from './init/options.js';
import type { Io } from './output.js';
import { runManager } from './package-manager.js';

interface ReplayStatus {
  runner?: Runner;
  report?: string;
  exitCode: number;
  error?: string;
}

function captureReplay(pm: PackageManager, runner: Runner, dir: string, report: string): number {
  const argv = ['run', 'eval'];
  if (runner !== 'node-test') {
    if (pm === 'npm') argv.push('--');
    argv.push(runner === 'vitest' ? '--reporter=json' : '--json', `--outputFile=${report}`);
  }
  const fd = runner === 'node-test' ? openSync(report, 'w') : undefined;
  try {
    const result = runManager(pm, argv, dir, fd === undefined ? 'inherit' : [0, fd, fd]);
    if (result.error) throw result.error;
    if (result.signal) throw new Error(`runner terminated by ${result.signal}`);
    return result.status ?? 2;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** Run the base with the head CLI, but discover its runner in the base checkout. */
export async function replayEvals(args: readonly string[], io: Io): Promise<number> {
  const [manager, path, prefix, metadata] = args;
  if (
    args.length !== 4 ||
    !['npm', 'pnpm', 'yarn', 'bun'].includes(manager ?? '') ||
    !path ||
    !prefix ||
    !metadata
  )
    throw new UsageError(
      `_replay requires a package manager, project path, report prefix and status path; got ${JSON.stringify(args)}. Regenerate the workflow with trialkit init`,
    );
  const status: ReplayStatus = { exitCode: 2 };
  try {
    const p = project(path);
    const found = runners(p);
    const [runner] = found;
    if (!runner) throw new Error('no runner detected from package.json or runner config');
    if (found.length > 1) throw new Error(`multiple runners detected (${found.join(', ')})`);
    const report = `${resolve(prefix)}${runner === 'node-test' ? '.tap' : '.json'}`;
    status.runner = runner;
    status.report = report;
    status.exitCode = captureReplay(manager as PackageManager, runner, p.dir, report);
    if (runner === 'node-test')
      for await (const chunk of createReadStream(report, { encoding: 'utf8' })) io.stdout(chunk);
  } catch (error) {
    status.exitCode = 2;
    status.error = `Cannot replay project ${JSON.stringify(path)}: ${errorMessage(error)}. Fix the runner setup for that project and rerun the workflow.`;
    io.stderr(`trialkit: ${status.error}\n`);
  }
  await writeFile(metadata, `${JSON.stringify(status)}\n`, 'utf8');
  return status.exitCode;
}
