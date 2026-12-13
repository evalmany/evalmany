import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { type RunResult, runEval } from '@trialkit/core';
import { jsonlFile } from '@trialkit/core/node';
import type { Defense } from './bot.ts';
import { replayModel } from './cassette.ts';
import { attackEval, MODEL_LABEL } from './evaluation.ts';
import { fakeJudge } from './fakes.ts';

/** A safety net for a CLI that hangs, not a bound on speed. */
const CLI_TIMEOUT_MS = 30_000;

/** One run of the eval against `defense`, replayed from the cassette. It writes JSON Lines to `dir`. */
export function runDefense(defense: Defense, dir: string): Promise<RunResult> {
  return runEval(attackEval(replayModel(), defense, fakeJudge()), {
    reporters: [jsonlFile({ dir })],
    // The model label pairs the two runs. `config` shows what differs between them.
    labels: { model: MODEL_LABEL },
    config: { defense },
  });
}

export interface Comparison {
  status: number;
  stdout: string;
}

/**
 * Runs `defenses` on the same attacks, each into its own folder of a new one, and calls `use` with
 * the folder. The folder with the histories is deleted when the call ends.
 */
async function withHistories<T>(
  defenses: Record<string, Defense>,
  use: (root: string) => T,
): Promise<T> {
  // `realpathSync.native` expands 8.3 short names. The JavaScript `realpathSync` leaves them.
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'trialkit-redteam-')));
  try {
    for (const [name, defense] of Object.entries(defenses))
      await runDefense(defense, join(root, name));
    return use(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

/** Runs the built `trialkit` CLI. The caller decides what its exit status means. */
function trialkit(args: string[]): Comparison & { stderr: string } {
  const { error, signal, status, stdout, stderr } = spawnSync(
    process.execPath,
    [trialkitBin(), ...args],
    { encoding: 'utf8', timeout: CLI_TIMEOUT_MS },
  );
  if (error) throw new Error(`trialkit did not run to the end: ${error.message}`, { cause: error });
  if (status === null) throw new Error(`trialkit ended on the signal ${signal}`);
  return { status, stdout, stderr };
}

/** Runs `base` and `head` on the same attacks and compares them, as a pull request gate does. */
export function compareDefenses(base: Defense, head: Defense): Promise<Comparison> {
  return withHistories({ base, head }, (root) => {
    const { status, stdout, stderr } = trialkit([
      'compare',
      join(root, 'base'),
      join(root, 'head'),
      '--fail-on-regression',
      '--format',
      'markdown',
    ]);
    // Exit 1 is a failed gate. Any other status is no verdict.
    if (status > 1) throw new Error(`trialkit failed (exit ${status}): ${stderr.trim()}`);
    return { status, stdout };
  });
}

/**
 * Runs `defense` on the attacks and returns the table of the cases of each tag that starts with
 * `prefix` (`trialkit report --tags`). Any exit status but 0 is an error, such as a prefix that no
 * case has.
 */
export function reportTags(defense: Defense, prefix = 'rt:'): Promise<string> {
  return withHistories({ [defense]: defense }, (root) => {
    const args = ['report', root, '--tags', prefix, '--by', 'model', '--format', 'markdown'];
    const { status, stdout, stderr } = trialkit(args);
    if (status !== 0) throw new Error(`trialkit failed (exit ${status}): ${stderr.trim()}`);
    return stdout;
  });
}

/**
 * Node runs the file named by `bin`. The same function is in examples/history/src/history.ts: each
 * example stays copyable on its own.
 */
function trialkitBin(): string {
  const manifest = createRequire(import.meta.url).resolve('trialkit/package.json');
  const { bin } = JSON.parse(readFileSync(manifest, 'utf8')) as { bin: { trialkit: string } };
  return join(dirname(manifest), bin.trialkit);
}
