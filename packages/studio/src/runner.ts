import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { type FileHandle, mkdir, mkdtemp, open, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import type { CaseCompleted, EvalCase, TrialkitEvent } from '@trialkit/core';
import { canonicalJson, isPlainObject, sha256Hex } from '@trialkit/core/util';
import type { StudioRunOptions, StudioTestDefinition } from './index.js';
import type { JsonObject, RunValue, StudioRequest } from './protocol.js';

type RunRequest = Extract<StudioRequest, { action: 'run' }>;
const MAX_LINE = 2 * 1024 * 1024;
const MAX_EVENTS = 10_000;
const MAX_EVENT_BYTES = 16 * 1024 * 1024;

/** Starts the installed runner and forwards the reporter's complete lines while it runs. */
export async function runTestFile(
  test: StudioTestDefinition<JsonObject>['test'],
  studioFile: string,
  request: RunRequest,
  cases: EvalCase<unknown, unknown>[],
  allCases: EvalCase<unknown, unknown>[],
  options: StudioRunOptions,
  signal: AbortSignal,
  emit: (event: TrialkitEvent) => Promise<void>,
): Promise<RunValue> {
  const temp = await mkdtemp(join(tmpdir(), 'trialkit-studio-'));
  const draftFile = join(temp, 'draft.json');
  const file = resolve(request.dir, `${randomUUID()}.jsonl`);
  try {
    await mkdir(dirname(file), { recursive: true });
    await writeFile(
      draftFile,
      JSON.stringify({
        config: request.config,
        cases: request.casesFromRun ? null : allCases,
        selectedIds: request.casesFromRun && cases.length === 0 ? null : cases.map(({ id }) => id),
        trials: request.trials,
        labels: options.labels,
        maxErrors: options.maxErrors,
        runTimeoutMs: options.runTimeoutMs,
        ...(options.tokenBudget !== undefined && { tokenBudget: options.tokenBudget }),
        file,
      }),
      { mode: 0o600 },
    );
    const eventList = await executeRunner(test, studioFile, draftFile, file, signal, emit);
    let started = '';
    try {
      started = await readFile(`${draftFile}.runs`, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    const runIds = started === '' ? [] : started.trimEnd().split('\n');
    if (runIds.length > 1) throw new Error('test runner recorded more than one run');
    const { runId, discovered } = await validateRun(
      eventList.events,
      eventList.code,
      request,
      cases,
    );
    if (runIds.length !== 1 || runIds[0] !== runId) {
      throw new Error('test runner did not record a run through studioDraft');
    }
    return { runId, file, ...(request.casesFromRun && { cases: discovered }) };
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}

function runnerCommand(
  test: StudioTestDefinition<JsonObject>['test'],
  studioFile: string,
): string[] {
  const file = resolve(dirname(studioFile), test.file);
  const args = test.args ?? [];
  if (test.runner === 'node-test') return [...process.execArgv, ...args, '--test', file];
  const requireFromApp = createRequire(join(process.cwd(), 'package.json'));
  const manifest = requireFromApp.resolve(`${test.runner}/package.json`);
  if (test.runner === 'vitest') {
    return [join(dirname(manifest), 'vitest.mjs'), 'run', file, ...args];
  }
  return [join(dirname(manifest), 'bin', 'jest.js'), '--runTestsByPath', file, ...args];
}

async function executeRunner(
  test: StudioTestDefinition<JsonObject>['test'],
  studioFile: string,
  draftFile: string,
  file: string,
  signal: AbortSignal,
  emit: (event: TrialkitEvent) => Promise<void>,
): Promise<{ events: TrialkitEvent[]; code: number | null }> {
  if (signal.aborted) throw new Error('test run aborted');
  // This is the one environment construction in trialkit: inherit the server's environment and
  // add the draft path only for the runner we start. The test file reads the variable, not Studio.
  const runner = spawn(process.execPath, runnerCommand(test, studioFile), {
    env: { ...process.env, TRIALKIT_STUDIO_DRAFT: draftFile },
    cwd: process.cwd(),
    detached: process.platform !== 'win32',
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  runner.stdout.pipe(process.stderr, { end: false });
  runner.stderr.pipe(process.stderr, { end: false });
  let closed = false;
  let timer: NodeJS.Timeout | undefined;
  const { promise: ended, resolve: resolveEnd } = Promise.withResolvers<{
    code: number | null;
    error?: Error;
  }>();
  runner.once('error', (error) => {
    closed = true;
    resolveEnd({ code: null, error });
  });
  runner.once('close', (code) => {
    closed = true;
    resolveEnd({ code });
  });
  const stop = () => {
    if (process.platform === 'win32') {
      // Windows cannot signal a process group; taskkill must find the tree before its root exits.
      killRunner(runner.pid);
    } else {
      try {
        if (runner.pid !== undefined) process.kill(-runner.pid, 'SIGTERM');
      } catch {
        // The group already ended.
      }
      // The supervisor's grace is one second. Kill this separate group before it can kill us.
      timer ??= setTimeout(() => killRunner(runner.pid), 500);
    }
  };
  signal.addEventListener('abort', stop, { once: true });
  if (signal.aborted) stop();
  const events: TrialkitEvent[] = [];
  let reader: FileHandle | undefined;
  let offset = 0;
  let pending = Buffer.alloc(0);
  let bytes = 0;
  try {
    const accept = async (line: Buffer) => {
      if (line.length > MAX_LINE) throw new Error('test runner event line exceeds 2 MiB');
      bytes += line.length;
      if (events.length >= MAX_EVENTS) throw new Error('test runner exceeds 10,000 events');
      if (bytes > MAX_EVENT_BYTES) throw new Error('test runner events exceed 16 MiB');
      const event: unknown = JSON.parse(line.toString('utf8'));
      if (
        !isPlainObject(event) ||
        typeof event['type'] !== 'string' ||
        typeof event['runId'] !== 'string'
      ) {
        throw new Error('test runner wrote an invalid event');
      }
      events.push(event as unknown as TrialkitEvent);
      await emit(event as unknown as TrialkitEvent);
    };
    const acceptBuffered = async () => {
      let newline = pending.indexOf(10);
      while (newline !== -1) {
        await accept(pending.subarray(0, newline));
        pending = pending.subarray(newline + 1);
        newline = pending.indexOf(10);
      }
      if (pending.length > MAX_LINE) throw new Error('test runner event line exceeds 2 MiB');
    };
    const drain = async () => {
      reader ??= await openWhenPresent(file);
      if (reader === undefined) return;
      const chunk = Buffer.allocUnsafe(64 * 1024);
      while (true) {
        const { bytesRead } = await reader.read(chunk, 0, chunk.length, offset);
        if (bytesRead === 0) return;
        offset += bytesRead;
        pending = Buffer.concat([pending, chunk.subarray(0, bytesRead)]);
        await acceptBuffered();
      }
    };
    while (!closed) {
      await drain();
      if (!closed) {
        const { promise, resolve: wake } = Promise.withResolvers<void>();
        const poll = setTimeout(wake, 40);
        await Promise.race([ended, promise]);
        clearTimeout(poll);
      }
    }
    const result = await ended;
    await drain();
    if (pending.length !== 0) throw new Error('test runner event file ended without a newline');
    if (signal.aborted) throw new Error('test run aborted');
    if (result.error) throw result.error;
    return { events, code: result.code };
  } catch (error) {
    killRunner(runner.pid);
    await ended;
    throw error;
  } finally {
    clearTimeout(timer);
    if (signal.aborted) killRunner(runner.pid);
    signal.removeEventListener('abort', stop);
    await reader?.close();
  }
}

function killRunner(pid: number | undefined): void {
  if (pid === undefined) return;
  if (process.platform === 'win32') {
    const killer = spawn('taskkill', ['/pid', String(pid), '/T', '/F'], {
      stdio: 'ignore',
      windowsHide: true,
    });
    killer.on('error', () => {});
    return;
  }
  try {
    process.kill(-pid, 'SIGKILL');
  } catch {
    // The process group already ended.
  }
}

async function openWhenPresent(file: string): Promise<FileHandle | undefined> {
  try {
    return await open(file, 'r');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

async function validateRun(
  events: TrialkitEvent[],
  code: number | null,
  request: RunRequest,
  cases: EvalCase<unknown, unknown>[],
): Promise<{ runId: string; discovered: JsonObject[] }> {
  const starts = events.filter((event) => event.type === 'RunStarted');
  const ends = events.filter((event) => event.type === 'RunCompleted');
  const start = starts[0];
  if (
    starts.length !== 1 ||
    ends.length !== 1 ||
    !start ||
    events[0] !== start ||
    events.at(-1) !== ends[0] ||
    ends[0]?.runId !== start.runId ||
    events.some((event) => event.runId !== start.runId)
  ) {
    throw new Error('test runner did not record exactly one completed run');
  }
  const outcomes = events.filter((event) => event.type === 'CaseCompleted');
  if (outcomes.length === 0) throw new Error('test runner did not record any cases');
  if (
    start.config === undefined ||
    canonicalJson(start.config) !== canonicalJson(request.config) ||
    start.labels['studio'] !== 'true' ||
    start.policy.trials !== request.trials
  ) {
    throw new Error('the test file did not use the config and options that the studio passed');
  }
  await validateSelection(cases, outcomes);
  const explained = events.some(
    (event) =>
      ((event.type === 'CaseCompleted' || event.type === 'CheckCompleted') &&
        (event.outcome === 'fail' || event.outcome === 'error' || event.outcome === 'xpass')) ||
      (event.type === 'CheckCompleted' &&
        event.outcome === 'skip' &&
        event.reason?.startsWith('partial: ') === true),
  );
  if (code !== 0 && !(code === 1 && explained)) {
    throw new Error(`test runner exited ${code} without a recorded failure`);
  }
  return { runId: start.runId, discovered: request.casesFromRun ? discoverCases(events) : [] };
}

async function validateSelection(
  cases: EvalCase<unknown, unknown>[],
  outcomes: CaseCompleted[],
): Promise<void> {
  const selected = new Map(cases.map((item) => [item.id, item]));
  const byId = new Map(outcomes.map((event) => [event.caseId, event]));
  if (byId.size !== outcomes.length) throw new Error('test runner recorded a case more than once');
  for (const [id, item] of selected) {
    const completed = byId.get(id);
    if (completed === undefined) {
      throw new Error(`test runner did not record selected case ${JSON.stringify(id)}`);
    }
    const hash = `sha256:${await sha256Hex(canonicalJson(item.input))}`;
    if (completed.inputHash !== hash) {
      throw new Error('the test file did not run the cases that the studio passed');
    }
  }
  if (
    selected.size > 0 &&
    outcomes.some((event) => !selected.has(event.caseId) && event.outcome !== 'skip')
  ) {
    throw new Error('the test file ran cases outside the selection');
  }
}

/** Test events record inputs on the first run attachment, not in the declared dataset. */
function discoverCases(events: TrialkitEvent[]): JsonObject[] {
  const discovered = new Map<string, JsonObject>();
  const gotInput = new Set<string>();
  for (const event of events) {
    if (event.type === 'CaseStarted') {
      discovered.set(event.caseId, {
        id: event.caseId,
        input: null,
        ...(event.tags.length > 0 && { tags: event.tags }),
      });
    }
    if (event.type === 'CaseCompleted' && !discovered.has(event.caseId)) {
      discovered.set(event.caseId, { id: event.caseId, input: null });
    }
    if (
      event.type === 'Attachment' &&
      event.name === 'run' &&
      isPlainObject(event.value) &&
      Object.hasOwn(event.value, 'input')
    ) {
      const row = discovered.get(event.caseId);
      if (row && !gotInput.has(event.caseId)) {
        row['input'] = event.value['input'];
        gotInput.add(event.caseId);
      }
    }
  }
  return [...discovered.values()];
}
