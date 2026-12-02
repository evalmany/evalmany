import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { type FileHandle, mkdir, open, readFile, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import type { CaseCompleted, EvalCase, TrialkitEvent } from '@trialkit/core';
import { labelMapKey, MAX_TIMER_MS } from '@trialkit/core/internal';
import { canonicalJson, isPlainObject } from '@trialkit/core/util';
import { inputHash } from '../case-hash.js';
import type { StudioRunOptions, StudioTestDefinition } from '../index.js';
import {
  killTree,
  MAX_EVENT_BYTES,
  MAX_EVENTS,
  MAX_LINE_BYTES,
  RUNNER_CLEANUP_MS,
} from '../process.js';
import type { JsonObject, RunValue, StudioRequest } from '../protocol.js';
import type { resolveRunOptions } from './options.js';

type RunRequest = Extract<StudioRequest, { action: 'run' }>;

interface TestRun {
  test: StudioTestDefinition<JsonObject>['test'];
  studioFile: string;
  request: RunRequest;
  cases: EvalCase<unknown, unknown>[];
  allCases: EvalCase<unknown, unknown>[];
  options: ReturnType<typeof resolveRunOptions>;
  signal: AbortSignal;
  emit: (event: TrialkitEvent) => Promise<void>;
}

interface RunnerExit {
  code: number | null;
  signal: NodeJS.Signals | null;
}

interface RunnerEnd {
  code: number | null;
  error?: Error;
}

/** Starts the installed runner and forwards the reporter's complete lines while it runs. */
export async function runTestFile(run: TestRun): Promise<RunValue> {
  const { request, cases, allCases, options } = run;
  const draftFile = join(request.tempDir, 'draft.json');
  // Test runners need an exclusive file before the eval name and run id are known.
  const file = resolve(request.dir, `${randomUUID()}.jsonl`);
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
  const eventList = await executeRunner(run, draftFile, file);
  let started = '';
  try {
    started = await readFile(`${draftFile}.runs`, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  const runIds = started === '' ? [] : started.trimEnd().split('\n');
  if (runIds.length > 1) throw new Error('test runner recorded more than one run');
  const { runId, discovered } = validateRun(
    eventList.events,
    eventList.code,
    request,
    cases,
    options,
  );
  if (runIds.length !== 1 || runIds[0] !== runId) {
    throw new Error('test runner did not record a run through studioDraft');
  }
  return {
    runId,
    file,
    ...(request.casesFromRun && {
      cases: discovered,
      inputHashes: Object.fromEntries(
        eventList.events
          .filter((event) => event.type === 'CaseCompleted')
          .map((event) => [event.caseId, event.inputHash ?? null]),
      ),
    }),
  };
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

function selectedInputs(cases: EvalCase<unknown, unknown>[], request: RunRequest) {
  return new Map(
    cases.map((item) => {
      if (request.casesFromRun && request.inputHashes !== undefined) {
        if (!Object.hasOwn(request.inputHashes, item.id)) {
          throw new Error(
            `inputHashes is missing ${JSON.stringify(item.id)}; rediscover the cases`,
          );
        }
        return [item.id, request.inputHashes[item.id] ?? null] as const;
      }
      return [item.id, inputHash(item.input)] as const;
    }),
  );
}

async function executeRunner(
  { test, studioFile, request, cases, options, signal, emit }: TestRun,
  draftFile: string,
  file: string,
): Promise<{ events: TrialkitEvent[]; code: number | null }> {
  if (signal.aborted) throw new Error('test run aborted');
  const timeout = options.runTimeoutMs;
  const selected = selectedInputs(cases, request);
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
  let wakeTail: (() => void) | undefined;
  let runnerExit: RunnerExit | undefined;
  let cleanupRequested = false;
  let cleanupExitSignal: NodeJS.Signals | undefined;
  let cleanupKill: Promise<boolean> | undefined;
  let timer: NodeJS.Timeout | undefined;
  const { promise: ended, resolve: resolveEnd } = Promise.withResolvers<RunnerEnd>();
  const end = (result: RunnerEnd) => {
    closed = true;
    resolveEnd(result);
    wakeTail?.();
  };
  const onError = (error: Error) => end({ code: null, error });
  const onExit = (code: number | null, exitSignal: NodeJS.Signals | null) => {
    runnerExit = { code, signal: exitSignal };
  };
  const onClose = (code: number | null) => end({ code });
  runner.once('error', onError).once('exit', onExit).once('close', onClose);
  const stop = () => {
    if (runner.pid === undefined) return;
    if (process.platform === 'win32') {
      cleanupKill =
        stopWindowsRunner(runner.pid, cleanupRequested && runnerExit === undefined) ?? cleanupKill;
      return;
    }
    const exitSignal = cleanupRequested ? 'SIGKILL' : 'SIGTERM';
    try {
      process.kill(-runner.pid, exitSignal);
      if (cleanupRequested && runnerExit === undefined) cleanupExitSignal = exitSignal;
    } catch {
      // The group already ended.
    }
    // The supervisor's grace is one second. Kill this separate group before it can kill us.
    if (!cleanupRequested) timer ??= setTimeout(() => killTree(runner.pid), 500);
  };
  signal.addEventListener('abort', stop, { once: true });
  if (signal.aborted) stop();
  const seenCases = new Set<string>();
  let timedOut = false;
  let deadline: NodeJS.Timeout | undefined;
  // Core starts the run limit at `RunStarted`, after the runner has booted, so the cleanup time
  // counts from that event. Until then, the deadline of the server bounds the start of the runner.
  const armDeadline = () => {
    deadline = setTimeout(
      () => {
        timedOut = true;
        stop();
      },
      Math.min(timeout + RUNNER_CLEANUP_MS, MAX_TIMER_MS),
    );
  };

  const events: TrialkitEvent[] = [];
  const streamCheck = { events, request, options, selected, seenCases };
  let reader: FileHandle | undefined;
  let chunk: Buffer | undefined;
  let offset = 0;
  let pending = Buffer.alloc(0);
  let bytes = 0;
  try {
    const accept = async (line: Buffer) => {
      if (line.length > MAX_LINE_BYTES) throw new Error('test runner event line exceeds 2 MiB');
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
      const typed = event as unknown as TrialkitEvent;
      validateStreamEvent(typed, streamCheck);
      events.push(typed);
      if (typed.type === 'RunStarted') armDeadline();
      await emit(typed);
      if (typed.type === 'RunCompleted') {
        clearTimeout(deadline);
        deadline = setTimeout(() => {
          cleanupRequested = true;
          stop();
        }, RUNNER_CLEANUP_MS);
      }
    };
    const acceptBuffered = async () => {
      let newline = pending.indexOf(10);
      while (newline !== -1) {
        await accept(pending.subarray(0, newline));
        pending = pending.subarray(newline + 1);
        newline = pending.indexOf(10);
      }
      if (pending.length > MAX_LINE_BYTES) throw new Error('test runner event line exceeds 2 MiB');
    };
    const drain = async () => {
      reader ??= await openWhenPresent(file);
      if (reader === undefined) return;
      chunk ??= Buffer.allocUnsafe(64 * 1024);
      while (true) {
        const { bytesRead } = await reader.read(chunk, 0, chunk.length, offset);
        if (bytesRead === 0) return;
        offset += bytesRead;
        // Incomplete lines must not reference the buffer that the next read overwrites.
        pending = Buffer.concat([pending, chunk.subarray(0, bytesRead)]);
        await acceptBuffered();
      }
    };
    while (!closed) {
      await drain();
      if (!closed) {
        const { promise, resolve: resolvePoll } = Promise.withResolvers<void>();
        const wake = () => {
          clearTimeout(poll);
          wakeTail = undefined;
          resolvePoll();
        };
        const poll = setTimeout(wake, 40);
        wakeTail = wake;
        await promise;
      }
    }
    const result = await ended;
    if (timedOut) throw new Error('test runner timed out');
    await drain();
    if (pending.length !== 0) throw new Error('test runner event file ended without a newline');
    if (signal.aborted) throw new Error('test run aborted');
    if (result.error) throw result.error;
    const treeKilled = cleanupKill !== undefined && (await cleanupKill);
    return { events, code: runnerExitCode(runnerExit, result.code, cleanupExitSignal, treeKilled) };
  } catch (error) {
    killTree(runner.pid);
    await ended;
    throw error;
  } finally {
    clearTimeout(timer);
    clearTimeout(deadline);
    if (signal.aborted || timedOut || cleanupRequested) killTree(runner.pid);
    signal.removeEventListener('abort', stop);
    runner.off('error', onError).off('exit', onExit).off('close', onClose);
    await reader?.close();
  }
}

/** taskkill reports a numeric exit, so confirm its success before ignoring that exit as cleanup. */
function stopWindowsRunner(
  pid: number | undefined,
  cleanupTargeted: boolean,
): Promise<boolean> | undefined {
  const killer = killTree(pid);
  if (!cleanupTargeted || killer === undefined) return undefined;
  const killed = Promise.withResolvers<boolean>();
  killer.once('error', () => killed.resolve(false));
  killer.once('close', (code) => killed.resolve(code === 0));
  return killed.promise;
}

function runnerExitCode(
  exit: RunnerExit | undefined,
  fallback: number | null,
  cleanupSignal: NodeJS.Signals | undefined,
  treeKilled: boolean,
): number | null {
  if (treeKilled || (cleanupSignal !== undefined && exit?.signal === cleanupSignal)) return 0;
  return exit?.code ?? fallback;
}

interface StreamCheck {
  events: TrialkitEvent[];
  request: RunRequest;
  options: StudioRunOptions;
  selected: Map<string, string | null>;
  seenCases: Set<string>;
}

function validateStreamEvent(event: TrialkitEvent, context: StreamCheck): void {
  const { events, request, options, selected, seenCases } = context;
  if (event.type === 'RunStarted') {
    if (events.length !== 0) throw new Error('test runner recorded more than one run');
    if (
      event.config === undefined ||
      canonicalJson(event.config) !== canonicalJson(request.config) ||
      !isPlainObject(event.labels) ||
      labelMapKey(event.labels) !== labelMapKey(options.labels) ||
      event.policy.trials !== request.trials
    ) {
      throw new Error('the test file did not use the config and options that the studio passed');
    }
    return;
  }
  if (events.length === 0 || event.runId !== events[0]?.runId) {
    throw new Error('test runner did not record exactly one completed run');
  }
  if (event.type === 'CaseCompleted') validateStreamCase(event, selected, seenCases, options);
}

/** The limits that the studio sets: a run that one of them stopped is a partial run. */
const LIMIT_STOPS: ReadonlySet<string> = new Set(['tokenBudget', 'maxErrors', 'runTimeout']);

/** A skipped case that never ran its task has no input hash: a limit stopped the run, or a skip. */
function unstarted(event: CaseCompleted): boolean {
  return event.outcome === 'skip' && event.inputHash === undefined;
}

function validateStreamCase(
  event: CaseCompleted,
  selected: ReadonlyMap<string, string | null>,
  seen: Set<string>,
  options: StudioRunOptions,
): void {
  if (seen.has(event.caseId)) throw new Error('test runner recorded a case more than once');
  seen.add(event.caseId);
  const expected = selected.get(event.caseId);
  // A user can supply the same reason as a guard. The stream cannot distinguish them, so wait for
  // RunCompleted to confirm the limit; reject other selected skips without waiting for the runner.
  if (
    expected !== undefined &&
    (event.inputHash ?? null) !== expected &&
    !(unstarted(event) && limitReason(event.reason, options))
  ) {
    throw new Error('the test file did not run the cases that the studio passed');
  }
  if (selected.size > 0 && expected === undefined && event.outcome !== 'skip') {
    throw new Error('the test file ran cases outside the selection');
  }
}

/** Core records the configured limit in a guard's reason; RunCompleted still confirms the stop. */
function limitReason(reason: string | undefined, options: StudioRunOptions): string | undefined {
  if (options.tokenBudget != null && reason === `token budget of ${options.tokenBudget} reached`) {
    return 'tokenBudget';
  }
  if (options.maxErrors != null && reason === `error limit of ${options.maxErrors} reached`) {
    return 'maxErrors';
  }
  if (options.runTimeoutMs != null && reason === `run timed out after ${options.runTimeoutMs} ms`) {
    return 'runTimeout';
  }
  return undefined;
}

async function openWhenPresent(file: string): Promise<FileHandle | undefined> {
  try {
    return await open(file, 'r');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

export function validateRun(
  events: TrialkitEvent[],
  code: number | null,
  request: RunRequest,
  cases: EvalCase<unknown, unknown>[],
  options: StudioRunOptions,
): { runId: string; discovered: JsonObject[] } {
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
  // A stop that one of the limits of the studio made is no failure of the run. Any other stop is.
  const last = events.at(-1);
  const cause = last?.type === 'RunCompleted' ? last.summary.stoppedBy : undefined;
  const stopped = cause !== undefined && LIMIT_STOPS.has(cause);
  validateSelection(selectedInputs(cases, request), outcomes, stopped ? cause : undefined, options);
  const explained =
    stopped ||
    events.some(
      (event) =>
        ((event.type === 'CaseCompleted' || event.type === 'CheckCompleted') &&
          (event.outcome === 'fail' || event.outcome === 'error')) ||
        (event.type === 'CheckCompleted' &&
          event.outcome === 'skip' &&
          event.reason?.startsWith('partial: ') === true),
    );
  if (code !== 0 && !(code === 1 && explained)) {
    throw new Error(`test runner exited ${code} without a recorded failure`);
  }
  return { runId: start.runId, discovered: request.casesFromRun ? discoverCases(events) : [] };
}

function validateSelection(
  selected: ReadonlyMap<string, string | null>,
  outcomes: CaseCompleted[],
  cause: string | undefined,
  options: StudioRunOptions,
): void {
  const byId = new Map(outcomes.map((event) => [event.caseId, event]));
  if (byId.size !== outcomes.length) throw new Error('test runner recorded a case more than once');
  for (const [id, expected] of selected) {
    const completed = byId.get(id);
    if (completed === undefined) {
      throw new Error(`test runner did not record selected case ${JSON.stringify(id)}`);
    }
    // A limit can leave a selected case unstarted only when that same limit caused the skip.
    if (
      cause !== undefined &&
      unstarted(completed) &&
      limitReason(completed.reason, options) === cause
    ) {
      continue;
    }
    if ((completed.inputHash ?? null) !== expected) {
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
      event.type === 'AttachmentAdded' &&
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
