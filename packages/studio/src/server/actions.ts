import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { MAX_TIMER_MS } from '@evalmany/core/internal';
import { errorMessage } from '@evalmany/core/util';
import type { PageState } from '../page/state.js';
import { DEFAULT_RUN_TIMEOUT_MS, RUN_GRACE_MS } from '../process.js';
import type { ChildLine, LoadValue, ResultValue, RunValue, StudioRequest } from '../protocol.js';
import { loadValue, runValue, savedValue } from '../result.js';
import { type ActionChild, spawnAction } from './spawn.js';

type RunActionRequest = Omit<Extract<StudioRequest, { action: 'run' }>, 'tempDir'>;
type ActionRequest = Exclude<StudioRequest, { action: 'run' }> | RunActionRequest;

export class TempCleanupError extends Error {}

async function removeTempDir(tempDir: string, failure: unknown): Promise<void> {
  try {
    await rm(tempDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  } catch (error) {
    throw new TempCleanupError(
      `Could not remove temporary directory ${tempDir}: ${errorMessage(error)}`,
      { cause: failure ?? error },
    );
  }
}

/** Owns the one active child, its deadlines and shutdown. */
export function createActions(studioFile: string, state: PageState, actionTimeoutMs: number) {
  let currentChild: ActionChild | undefined;
  let activeAction: Promise<void> | undefined;
  let closeCleanupError: TempCleanupError | undefined;
  let stopped = false;
  let expired = false;
  let closing = false;
  let activeTimeoutMs = actionTimeoutMs;

  function action(request: Extract<StudioRequest, { action: 'load' }>): Promise<LoadValue>;
  function action(request: RunActionRequest, onLine?: (line: ChildLine) => void): Promise<RunValue>;
  function action(request: Extract<StudioRequest, { action: 'save' }>): Promise<{ saved: true }>;
  function action(
    request: ActionRequest,
    onLine?: (line: ChildLine) => void,
  ): Promise<ResultValue> {
    const running = executeAction(request, onLine);
    const settled = running.then(
      () => {},
      (error: unknown) => {
        if (closing && error instanceof TempCleanupError) closeCleanupError = error;
      },
    );
    activeAction = settled;
    void settled.then(() => {
      if (activeAction === settled) activeAction = undefined;
    });
    return running;
  }

  async function executeAction(
    request: ActionRequest,
    onLine: ((line: ChildLine) => void) | undefined,
  ): Promise<ResultValue> {
    requireOpen();
    if (request.action !== 'run') return actionChild(request, onLine);
    const tempDir = await mkdtemp(resolve(tmpdir(), 'evalmany-studio-'));
    let failure: unknown;
    try {
      return await actionChild({ ...request, tempDir }, onLine);
    } catch (error) {
      failure = error;
      throw error;
    } finally {
      await removeTempDir(tempDir, failure);
    }
  }

  async function actionChild(
    request: StudioRequest,
    onLine: ((line: ChildLine) => void) | undefined,
  ): Promise<ResultValue> {
    requireOpen();
    const child = spawnAction(studioFile, request);
    currentChild = child;
    activeTimeoutMs = request.action === 'run' ? DEFAULT_RUN_TIMEOUT_MS : actionTimeoutMs;
    const expire = () => {
      expired = true;
      child.abort();
    };
    // Until a run announces its limit, this deadline bounds the import and the setup of the file.
    let deadline = setTimeout(expire, activeTimeoutMs);
    let announced = false;
    let started = false;
    const armRunDeadline = () => {
      clearTimeout(deadline);
      deadline = setTimeout(expire, Math.min(activeTimeoutMs + RUN_GRACE_MS, MAX_TIMER_MS));
    };
    const updateDeadline = (line: ChildLine) => {
      if (stopped || expired) return;
      if (line.type === 'timeout') {
        activeTimeoutMs = line.ms;
        announced = true;
        armRunDeadline();
        return;
      }
      if (line.type !== 'event' || line.event.type !== 'RunStarted' || started) return;
      started = true;
      if (announced) armRunDeadline();
    };
    try {
      const { result, problem } = await childResult(child, (line) => {
        updateDeadline(line);
        onLine?.(line);
      });
      const { code, stderr } = await child.done;
      if ((stopped || expired) && !successfulSave(request.action, result, problem, code)) {
        throw new Error(
          `${interruptionMessage()}\nChild exit code: ${code ?? 'none'}${stderr ? `\n${stderr}` : ''}`,
        );
      }
      return validatedActionValue(request.action, actionValue(result, problem, code, stderr));
    } finally {
      clearTimeout(deadline);
      if (currentChild === child) currentChild = undefined;
    }
  }

  function interruptionMessage(): string {
    let name = 'Run';
    if (state.busy === 'save') name = 'Save';
    if (state.busy === 'load') name = 'Load';
    return stopped
      ? `${name} stopped.`
      : `${name} timed out after ${activeTimeoutMs / 1_000} seconds.`;
  }

  function requireOpen(): void {
    if (stopped || closing) throw new Error(interruptionMessage());
  }

  function requireNoInterruption(): void {
    if (stopped || expired) throw new Error(interruptionMessage());
  }

  return {
    action,
    interruptionMessage,
    requireNoInterruption,
    get stopped() {
      return stopped;
    },
    get expired() {
      return expired;
    },
    get closing() {
      return closing;
    },
    reset() {
      stopped = false;
      expired = false;
    },
    stop() {
      if (state.busy) {
        stopped = true;
        currentChild?.abort();
      }
    },
    async close() {
      closing = true;
      stopped = true;
      const pendingAction = activeAction;
      currentChild?.abort();
      if (currentChild) await currentChild.done;
      if (pendingAction) await pendingAction;
      if (closeCleanupError) throw closeCleanupError;
    },
  };
}

export type Actions = ReturnType<typeof createActions>;

async function childResult(
  child: ActionChild,
  onLine: ((line: ChildLine) => void) | undefined,
): Promise<{ result: Extract<ChildLine, { type: 'result' }> | undefined; problem: unknown }> {
  let result: Extract<ChildLine, { type: 'result' }> | undefined;
  let problem: unknown;
  try {
    for await (const line of child.lines) {
      onLine?.(line);
      if (line.type === 'result') result = line;
    }
  } catch (error) {
    problem = error;
  }
  return { result, problem };
}

function actionValue(
  result: Extract<ChildLine, { type: 'result' }> | undefined,
  problem: unknown,
  code: number | null,
  stderr: string,
): ResultValue {
  if (!problem && code === 0 && result?.ok) return result.value;
  let reason = 'Child did not return a result';
  if (problem) reason = errorMessage(problem);
  else if (result && !result.ok) reason = `${result.error.name}: ${result.error.message}`;
  else if (code !== 0) reason = 'Child exited unsuccessfully';
  throw new Error(`${reason}\nChild exit code: ${code ?? 'none'}${stderr ? `\n${stderr}` : ''}`);
}
function successfulSave(
  action: StudioRequest['action'],
  result: Extract<ChildLine, { type: 'result' }> | undefined,
  problem: unknown,
  code: number | null,
): boolean {
  return action === 'save' && !problem && code === 0 && result?.ok === true;
}

function validatedActionValue(action: StudioRequest['action'], value: ResultValue): ResultValue {
  if (action === 'load') return loadValue(value);
  if (action === 'run') return runValue(value);
  return savedValue(value);
}
