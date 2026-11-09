import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import type { ChildLine, StudioRequest } from './protocol.js';

const MAX_LINE_BYTES = 2 * 1024 * 1024;
const MAX_EVENTS = 10_000;
const MAX_EVENT_BYTES = 16 * 1024 * 1024;
const MAX_STDERR_BYTES = 64 * 1024;
const GRACE_MS = 1_000;
const NEWLINE = Buffer.from('\n');

export interface ActionChild {
  lines: AsyncIterable<ChildLine>;
  abort(): void;
  done: Promise<{ code: number | null; stderr: string }>;
}

/** Starts one action. The options are for exercising supervision against test children. */
export function spawnAction(
  studioFile: string,
  request: StudioRequest,
  options: { childPath?: string; graceMs?: number } = {},
): ActionChild {
  const childPath = options.childPath ?? fileURLToPath(new URL('./child.js', import.meta.url));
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
  let eventCount = 0;
  let eventBytes = 0;
  let pending: Buffer | undefined;
  let pendingBytes = 0;
  const stderr: Buffer[] = [];
  let stderrBytes = 0;
  let timer: NodeJS.Timeout | undefined;
  let aborted = false;

  function notify(): void {
    wake?.();
    wake = undefined;
  }

  function abort(): void {
    if (aborted || ended) return;
    aborted = true;
    if (child.stdin.writable) child.stdin.end('{"action":"abort"}\n');
    timer = setTimeout(() => killTree(child.pid), options.graceMs ?? GRACE_MS);
  }

  function fail(message: string): void {
    if (failure) return;
    failure = new Error(message);
    abort();
    notify();
  }

  function appendOutput(bytes: Buffer, copy: boolean): void {
    const remaining = MAX_STDERR_BYTES - stderrBytes;
    if (remaining <= 0) return;
    const part = bytes.subarray(0, remaining);
    stderr.push(copy ? Buffer.from(part) : part);
    stderrBytes += part.length;
  }

  function acceptProtocol(parsed: { type: 'event' | 'result' }, size: number): void {
    if (sawResult) {
      fail('Child wrote an invalid protocol line');
      return;
    }
    const type = lineType(parsed);
    if (type === 'event') {
      eventCount++;
      eventBytes += size;
      if (eventCount > MAX_EVENTS) {
        fail('Child event limit exceeded (10,000 events)');
        return;
      }
      if (eventBytes > MAX_EVENT_BYTES) {
        fail('Child event limit exceeded (16 MiB)');
        return;
      }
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
      appendOutput(bytes, true);
      if (terminated) appendOutput(NEWLINE, false);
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
    if (failure) return;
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
  child.stderr.on('data', (chunk: Buffer) => appendOutput(chunk, false));
  // A crashed process can close its input while the request or abort line is being written.
  child.stdin.on('error', () => {});
  child.on('error', (error) => fail(`Could not start child: ${error.message}`));
  child.stdin.write(`${JSON.stringify(request)}\n`);

  const { promise: done, resolve: resolveDone } = Promise.withResolvers<{
    code: number | null;
    stderr: string;
  }>();
  child.on('close', (code) => {
    clearTimeout(timer);
    ended = true;
    if (pendingBytes > 0 && !failure && pending) accept(pending.subarray(0, pendingBytes), false);
    if (!(sawResult || failure) && code === 0) fail('Child did not return a result');
    notify();
    resolveDone({ code, stderr: Buffer.concat(stderr, stderrBytes).toString('utf8') });
  });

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

function isProtocolObject(value: unknown): value is { type: 'event' | 'result' } {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    'type' in value &&
    (value.type === 'event' || value.type === 'result')
  );
}

function lineType(value: object): 'event' | 'result' | undefined {
  if (!('type' in value)) return undefined;
  if (
    value.type === 'event' &&
    'event' in value &&
    typeof value.event === 'object' &&
    value.event !== null
  )
    return 'event';
  if (value.type === 'result' && validResult(value)) return 'result';
  return undefined;
}

function validResult(value: object): boolean {
  if (!('ok' in value) || typeof value.ok !== 'boolean') return false;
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
    'name' in value.error &&
    typeof value.error.name === 'string' &&
    'message' in value.error &&
    typeof value.error.message === 'string'
  );
}

function killTree(pid: number | undefined): void {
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
    // The child and its process group may already have exited.
  }
}
