import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  isRunTimeoutMs,
  killTree,
  MAX_EVENT_BYTES,
  MAX_EVENTS,
  MAX_LINE_BYTES,
} from '../process.js';
import type { ChildLine, StudioRequest } from '../protocol.js';

const MAX_STDERR_BYTES = 64 * 1024;
const FIRST_OUTPUT_BYTES = 16 * 1024;
const LAST_OUTPUT_BYTES = MAX_STDERR_BYTES - FIRST_OUTPUT_BYTES;
const GRACE_MS = 1_000;
const DRAIN_MS = 100;
const NEWLINE = Buffer.from('\n');

export interface ActionChild {
  lines: AsyncIterable<ChildLine>;
  abort(): void;
  done: Promise<{ code: number | null; stderr: string }>;
}

/** Starts the Studio action child. */
export function spawnAction(studioFile: string, request: StudioRequest): ActionChild {
  return superviseAction(
    fileURLToPath(new URL('../child/child.js', import.meta.url)),
    studioFile,
    request,
  );
}

/** Supervises a protocol-speaking child process. */
export function superviseAction(
  childPath: string,
  studioFile: string,
  request: StudioRequest,
): ActionChild {
  const child = spawn(process.execPath, [...process.execArgv, childPath, studioFile], {
    detached: process.platform !== 'win32',
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });
  const queue: ChildLine[] = [];
  let wake: (() => void) | undefined;
  let ended = false;
  let failure: Error | undefined;
  let sawResult = false;
  let sawTimeout = false;
  let eventCount = 0;
  let eventBytes = 0;
  let pending: Buffer | undefined;
  let pendingBytes = 0;
  const firstOutput = Buffer.allocUnsafe(FIRST_OUTPUT_BYTES);
  const lastOutput = Buffer.allocUnsafe(LAST_OUTPUT_BYTES);
  let firstBytes = 0;
  let lastBytes = 0;
  let lastCursor = 0;
  let outputBytes = 0;
  let timer: NodeJS.Timeout | undefined;
  let drainTimer: NodeJS.Timeout | undefined;
  let aborted = false;

  function notify(): void {
    wake?.();
    wake = undefined;
  }

  function abort(): void {
    if (aborted || ended) return;
    aborted = true;
    if (child.stdin.writable) child.stdin.end('{"action":"abort"}\n');
    timer = setTimeout(() => killTree(child.pid), GRACE_MS);
  }

  function fail(message: string): void {
    if (failure) return;
    failure = new Error(message);
    abort();
    notify();
  }

  function appendOutput(bytes: Buffer): void {
    outputBytes += bytes.length;
    const first = Math.min(bytes.length, FIRST_OUTPUT_BYTES - firstBytes);
    bytes.copy(firstOutput, firstBytes, 0, first);
    firstBytes += first;
    const remaining = bytes.subarray(first);
    if (remaining.length >= LAST_OUTPUT_BYTES) {
      remaining.copy(lastOutput, 0, remaining.length - LAST_OUTPUT_BYTES);
      lastBytes = LAST_OUTPUT_BYTES;
      lastCursor = 0;
      return;
    }
    const beforeWrap = Math.min(remaining.length, LAST_OUTPUT_BYTES - lastCursor);
    remaining.copy(lastOutput, lastCursor, 0, beforeWrap);
    remaining.copy(lastOutput, 0, beforeWrap);
    lastCursor = (lastCursor + remaining.length) % LAST_OUTPUT_BYTES;
    lastBytes = Math.min(LAST_OUTPUT_BYTES, lastBytes + remaining.length);
  }

  function output(): string {
    let keep = lastBytes;
    let marker = Buffer.alloc(0);
    if (outputBytes > MAX_STDERR_BYTES) {
      let previous = -1;
      while (keep !== previous) {
        previous = keep;
        marker = Buffer.from(`\n… ${outputBytes - firstBytes - keep} bytes omitted …\n`);
        keep = LAST_OUTPUT_BYTES - marker.length;
      }
    }
    const start = (lastCursor - keep + LAST_OUTPUT_BYTES) % LAST_OUTPUT_BYTES;
    const tail =
      start + keep <= LAST_OUTPUT_BYTES
        ? [lastOutput.subarray(start, start + keep)]
        : [lastOutput.subarray(start), lastOutput.subarray(0, (start + keep) % LAST_OUTPUT_BYTES)];
    return Buffer.concat([firstOutput.subarray(0, firstBytes), marker, ...tail]).toString('utf8');
  }

  function countEvent(size: number): boolean {
    eventCount++;
    eventBytes += size;
    if (eventCount > MAX_EVENTS) {
      fail('Child event limit exceeded (10,000 events)');
      return false;
    }
    if (eventBytes > MAX_EVENT_BYTES) {
      fail('Child event limit exceeded (16 MiB)');
      return false;
    }
    return true;
  }

  function acceptTimeout(): boolean {
    if (request.action !== 'run' || sawTimeout || eventCount > 0) {
      fail('Child wrote an invalid protocol line');
      return false;
    }
    sawTimeout = true;
    return true;
  }

  function acceptProtocol(parsed: { type: 'event' | 'result' | 'timeout' }, size: number): void {
    if (sawResult) {
      fail('Child wrote an invalid protocol line');
      return;
    }
    const type = lineType(parsed);
    if (type === 'timeout') {
      if (!acceptTimeout()) return;
    } else if (type === 'event') {
      if (!countEvent(size)) return;
    } else if (type === 'result') {
      sawResult = true;
    } else {
      fail('Child wrote an invalid protocol line');
      return;
    }
    queue.push(parsed as ChildLine);
    notify();
  }

  function accept(bytes: Buffer, terminated = true): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(bytes.toString('utf8'));
    } catch {
      // Plain stdout is program output, not a malformed protocol line.
    }
    if (!isProtocolObject(parsed)) {
      appendOutput(bytes);
      if (terminated) appendOutput(NEWLINE);
      return;
    }
    if (!terminated) {
      fail('Child stdout ended without a newline');
      return;
    }
    acceptProtocol(parsed, bytes.length);
  }
  function collect(part: Buffer, complete: boolean): Buffer | undefined {
    const size = pendingBytes + part.length;
    if (size > MAX_LINE_BYTES) {
      fail('Child stdout line exceeds 2 MiB');
      return undefined;
    }
    let line = part;
    if (!complete || pendingBytes > 0) {
      pending ??= Buffer.allocUnsafe(MAX_LINE_BYTES);
      part.copy(pending, pendingBytes);
      pendingBytes = size;
      if (!complete) return undefined;
      line = pending.subarray(0, pendingBytes);
    }
    pendingBytes = 0;
    return line;
  }

  child.stdout.on('data', (chunk: Buffer) => {
    if (failure || ended) return;
    let start = 0;
    while (start < chunk.length) {
      const newline = chunk.indexOf(10, start);
      const part = chunk.subarray(start, newline === -1 ? chunk.length : newline);
      const line = collect(part, newline !== -1);
      if (line === undefined) return;
      accept(line);
      if (failure) return;
      start = newline + 1;
    }
  });
  child.stderr.on('data', (chunk: Buffer) => appendOutput(chunk));
  // A crashed process can close its input while the request or abort line is being written.
  child.stdin.on('error', () => {});
  child.on('error', (error) => fail(`Could not start child: ${error.message}`));
  child.stdin.write(`${JSON.stringify(request)}\n`);

  const { promise: done, resolve: resolveDone } = Promise.withResolvers<{
    code: number | null;
    stderr: string;
  }>();
  function finish(code: number | null): void {
    if (ended) return;
    clearTimeout(timer);
    clearTimeout(drainTimer);
    ended = true;
    if (pendingBytes > 0 && !failure && pending) accept(pending.subarray(0, pendingBytes), false);
    if (!(sawResult || failure) && code === 0) fail('Child did not return a result');
    child.stdin.destroy();
    child.stdout.destroy();
    child.stderr.destroy();
    notify();
    resolveDone({ code, stderr: output() });
  }
  child.once('exit', (code) => {
    clearTimeout(timer);
    // A descendant can retain our pipes after the action process exits. Kill its process group
    // and allow buffered output a short drain; pipe close must not define the action's lifetime.
    if (process.platform !== 'win32') killTree(child.pid);
    drainTimer = setTimeout(() => finish(code), DRAIN_MS);
  });
  child.once('close', finish);

  const lines: AsyncIterable<ChildLine> = {
    async *[Symbol.asyncIterator]() {
      let index = 0;
      while (true) {
        while (index < queue.length) {
          const line = queue[index++];
          if (line) yield line;
        }
        if (failure) throw failure;
        if (ended) return;
        const next = Promise.withResolvers<void>();
        wake = next.resolve;
        await next.promise;
      }
    },
  };
  return { lines, abort, done };
}

function isProtocolObject(value: unknown): value is { type: 'event' | 'result' | 'timeout' } {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    'type' in value &&
    (value.type === 'event' || value.type === 'result' || value.type === 'timeout')
  );
}

function lineType(value: object): 'event' | 'result' | 'timeout' | undefined {
  if (!('type' in value)) return undefined;
  if (
    value.type === 'timeout' &&
    'ms' in value &&
    isRunTimeoutMs(value.ms) &&
    Object.keys(value).length === 2
  ) {
    return 'timeout';
  }
  if (
    value.type === 'event' &&
    'event' in value &&
    typeof value.event === 'object' &&
    value.event !== null &&
    !Array.isArray(value.event) &&
    Object.keys(value).length === 2
  )
    return 'event';
  if (value.type === 'result' && validResult(value)) return 'result';
  return undefined;
}

function validResult(value: object): boolean {
  if (!('ok' in value) || typeof value.ok !== 'boolean') return false;
  if (Object.keys(value).length !== 3) return false;
  if (value.ok) {
    return (
      'value' in value &&
      typeof value.value === 'object' &&
      value.value !== null &&
      !Array.isArray(value.value)
    );
  }
  return (
    'error' in value &&
    typeof value.error === 'object' &&
    value.error !== null &&
    Object.keys(value.error).length === 2 &&
    'name' in value.error &&
    typeof value.error.name === 'string' &&
    'message' in value.error &&
    typeof value.error.message === 'string'
  );
}
