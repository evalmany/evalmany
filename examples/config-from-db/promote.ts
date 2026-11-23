// Runs the eval on the production config and on a candidate config, and asks `trialkit compare`
// whether the candidate may replace production. The script (`scripts/promote.ts`) and the test use it.
import { type SpawnSyncReturns, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { type Reporter, type RunResult, runEval, type TrialCompleted } from '@trialkit/core';
import { jsonlFile } from '@trialkit/core/node';
import { clientFor, type Mode } from './openrouter.ts';
import { type Config, PRODUCTION, readConfig } from './src/db.ts';
import { runOptions, ticketsDataset, triageEval } from './triage.eval.ts';

/** The JSON Lines record of each recorded run, with the config that it ran. */
const HISTORY = fileURLToPath(new URL('./history', import.meta.url));

/**
 * The longest that `trialkit compare` may run. A safety net for a CLI that hangs, not a bound on
 * speed. It is shorter than the test limit of vitest.config.ts (60 s), so a hung CLI fails the test
 * with the reason `ETIMEDOUT` and does not leave Vitest waiting for a call that never returns.
 */
const COMPARE_TIMEOUT_MS = 30_000;

interface EvaluatedRun {
  result: RunResult;
  /** The hash of the config, as the run recorded it. */
  configHash: string;
}

export interface Promotion {
  /** The exit code of `trialkit compare`: 0 when the candidate may replace production. */
  status: number;
  /** What `trialkit compare` wrote to stdout and to stderr. */
  stdout: string;
  stderr: string;
  runs: [production: EvaluatedRun, candidate: EvaluatedRun];
}

/**
 * Runs the eval on the config of the row `production` and then on the config of the row
 * `candidate`, and asks `trialkit compare` whether the candidate regressed against production. Both
 * runs go into one history. A recording keeps its history in `history/`, with no stack of an error
 * in it (`withoutStacks`); the runs of any other mode go to a folder that this function removes.
 * `reporters` also get the events of both runs.
 */
export async function checkPromotion(
  candidate: string,
  mode: Mode,
  reporters: Reporter[] = [],
): Promise<Promotion> {
  if (candidate === PRODUCTION) {
    throw new Error(
      `The candidate must be another row than "${PRODUCTION}": it would compare it with itself.`,
    );
  }
  // Read both rows and the table before the first model call: a mistyped name then costs nothing.
  const production = readConfig(PRODUCTION);
  const proposed = readConfig(candidate);
  const dataset = await ticketsDataset();
  const client = clientFor(mode);
  const history = mode === 'record' ? HISTORY : mkdtempSync(join(tmpdir(), 'promote-'));
  const hashes = configHashes();
  const record = withoutStacks(jsonlFile({ dir: history }));
  const evaluate = async (name: string, config: Config): Promise<EvaluatedRun> => {
    const result = await runEval(triageEval(client, config, dataset), {
      concurrency: 4,
      reporters: [...reporters, record, hashes],
      ...runOptions(mode, name, config),
    });
    return { result, configHash: hashes.of(result.runId) };
  };

  try {
    const base = await evaluate(PRODUCTION, production);
    const head = await evaluate(candidate, proposed);
    return { ...compareConfigs(history, base.configHash, head.configHash), runs: [base, head] };
  } finally {
    if (mode !== 'record') rmSync(history, { recursive: true, force: true });
  }
}

/**
 * What the script tells a person: the decision, and for a candidate that passes, the update that it
 * would make. The update names the hash that passed the gate, so that a later edit of the row
 * cannot slip in. Nothing here writes to the database.
 */
export function describeDecision(candidate: string, status: number, configHash: string): string {
  if (status !== 0) {
    return `Do not promote "${candidate}": trialkit compare exited with code ${status}. "${PRODUCTION}" stays as it is.`;
  }
  const hash = `${configHash.slice(0, 'sha256:'.length + 12)}…`;
  return [
    `Promote "${candidate}": it passed the gate. The script writes nothing. The update:`,
    `  set the config of "${PRODUCTION}" to the config of "${candidate}", if that config still has the hash ${hash}`,
  ].join('\n');
}

type TrialError = NonNullable<TrialCompleted['error']>;

/** An error as the history keeps it: the name, the message and the cause, not the stack. */
function withoutStack({ name, message, cause }: TrialError): TrialError {
  return { name, message, ...(cause && { cause: withoutStack(cause) }) };
}

/**
 * Wraps the reporter of a history that goes into git. The stack of an error lists the folders of the
 * machine that ran the eval, with the name of its user, so the copy has no stack, in a cause too.
 * Core records at most three causes, so the recursion ends. The same helper is in
 * examples/compare-models/compare-models.ts: each example stays copyable on its own, so a fix goes
 * into both.
 */
export function withoutStacks(reporter: Reporter): Reporter {
  return {
    onEvent: (event) =>
      reporter.onEvent(
        event.type === 'TrialCompleted' && event.error
          ? { ...event, error: withoutStack(event.error) }
          : event,
      ),
    close: () => reporter.close?.(),
  };
}

/**
 * `trialkit compare` of the latest run of one config against the latest run of another, both in
 * one history: `--base-config` and `--head-config` pick each side by the hash of its config. `--by
 * config` pairs the two runs by eval name: the sides differ in config on purpose, and may differ in
 * `model` too.
 */
function compareConfigs(history: string, baseHash: string, headHash: string) {
  const dir = mkdtempSync(join(tmpdir(), 'trialkit-compare-'));
  const report = join(dir, 'comparison.txt');
  try {
    const child = spawnSync(
      process.execPath,
      [
        trialkitBin(),
        'compare',
        history,
        history,
        '--by',
        'config',
        '--base-config',
        baseHash,
        '--head-config',
        headHash,
        '--fail-on-regression',
        '--out',
        report,
      ],
      { encoding: 'utf8', timeout: COMPARE_TIMEOUT_MS },
    );
    return cliOutput(child, report);
  } finally {
    rmSync(dir, { recursive: true, force: true });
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
) {
  if (error)
    throw new Error(`trialkit compare did not run to the end: ${error.message}`, { cause: error });
  if (status === null) throw new Error(`trialkit compare ended on the signal ${signal}`);
  const written = report && `trialkit: wrote ${report}`;
  const lines = stderr.split('\n');
  if (status !== 0 && !(status === 1 && written && lines.includes(written))) {
    throw new Error(`trialkit compare failed (exit ${status}): ${stderr.trim()}`);
  }
  return {
    status,
    stdout: report ? readFileSync(report, 'utf8') : stdout,
    stderr: written ? lines.filter((line) => line !== written).join('\n') : stderr,
  };
}

/** A reporter that keeps the config hash that each run recorded, by run id. */
function configHashes(): Reporter & { of(runId: string): string } {
  const hashes = new Map<string, string>();
  return {
    onEvent(event) {
      if (event.type === 'RunStarted' && event.configHash)
        hashes.set(event.runId, event.configHash);
    },
    of(runId) {
      const hash = hashes.get(runId);
      if (!hash) throw new Error(`Run ${runId} recorded no config hash.`);
      return hash;
    },
  };
}

/**
 * The `trialkit` command that this app installed: the file that its `bin` names, for Node.js to run.
 * The same function is in examples/history/src/history.ts: each example stays copyable on its own.
 */
function trialkitBin(): string {
  const manifest = createRequire(import.meta.url).resolve('trialkit/package.json');
  const { bin } = JSON.parse(readFileSync(manifest, 'utf8')) as { bin: { trialkit: string } };
  return join(dirname(manifest), bin.trialkit);
}
