import { existsSync, symlinkSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll } from 'vitest';
import { main } from '../src/cli.js';
import type { Comparison, EvalComparison, History, HistoryRun } from '../src/index.js';

/**
 * Hang guard for fixture construction and the property checks that use it. A fixture is up to 50
 * runs of `runEval` that write files one after the other, because the fake clock is global. The
 * guard matches the root test limit (three 120 s children plus 60 s) so load cannot stop that work
 * early. It does not bound speed.
 */
export const FIXTURE_LIMIT_MS = 3 * 120_000 + 60_000;

/**
 * Makes a temporary directory before the tests of a file, calls `build` with it, and removes it
 * after them. A hook that times out leaves `build` running, so the removal waits for it: a file
 * that is still being written would fail the removal with ENOTEMPTY and hide the timeout.
 */
export function useFixtures(prefix: string, build: (dir: string) => Promise<void>): void {
  let dir: string | undefined;
  let building: Promise<void> | undefined;
  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), prefix));
    building = build(dir);
    await building;
  }, FIXTURE_LIMIT_MS);
  afterAll(async () => {
    // The hook has reported a failure of `build` already.
    await building?.catch(() => undefined);
    if (dir !== undefined) await rm(dir, { recursive: true, force: true });
  }, FIXTURE_LIMIT_MS);
}

/** Makes a temporary directory, calls `use` with it, and removes it when `use` settles. */
export async function withTempDir<T>(prefix: string, use: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  try {
    return await use(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** Skip when a local host refuses symlinks. CI must exercise the link cases. */
export function symlinkForTest(
  target: string,
  link: string,
  type: 'file' | 'dir',
  skip: (note: string) => void,
): void {
  try {
    symlinkSync(target, link, type);
  } catch (error) {
    const unavailable = ['EPERM', 'EACCES', 'ENOSYS', 'ENOTSUP'];
    if (!unavailable.includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
    if (!['', '0', 'false'].includes((process.env['CI'] ?? '').toLowerCase())) throw error;
    skip(`this host cannot make a symbolic link: ${String(error)}`);
  }
}

/** Runs `main` with the arguments and keeps what it writes. */
export async function cli(
  ...argv: string[]
): Promise<{ code: number; stdout: string; stderr: string }> {
  const output = { stdout: '', stderr: '' };
  const code = await main(argv, {
    stdout: (text) => {
      output.stdout += text;
    },
    stderr: (text) => {
      output.stderr += text;
    },
  });
  return { code, ...output };
}

/** The built bin, which a test of a real process runs. It throws when `pnpm build` did not run. */
export function builtBin(): string {
  const bin = fileURLToPath(new URL('../dist/esm/bin.js', import.meta.url));
  if (!existsSync(bin)) throw new Error(`${bin} is missing: run "pnpm build" first`);
  return bin;
}

/** The run of the history with this id. */
export function runOf(history: History, runId: string): HistoryRun {
  const found = history.runs.find((run) => run.runId === runId);
  if (!found) throw new Error(`run ${runId} was not read`);
  return found;
}

/** The run of the history of this eval: the first one, when it has several. */
export function runOfEval(history: History, evalName: string): HistoryRun {
  const found = history.runs.find((run) => run.evalName === evalName);
  if (!found) throw new Error(`no run of ${evalName}`);
  return found;
}

/** The compared series of this eval in the comparison: the first one, when it has several. */
export function evalOf(name: string, comparison: Comparison): EvalComparison {
  const found = comparison.evals.find((compared) => compared.name === name);
  if (!found) throw new Error(`eval ${name} was not compared`);
  return found;
}

/** The text that a reader sees: no style, no tag, the entities decoded, the spaces collapsed. */
export function visibleText(page: string): string {
  return page
    .replace(/<style>[\s\S]*?<\/style>/g, '')
    .replace(/<[^>]*>/g, ' ')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
    .replace(/\s+/g, ' ')
    .trim();
}
