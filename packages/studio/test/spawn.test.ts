import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, expect, it } from 'vitest';
import type { StudioRequest } from '../src/protocol.js';
import { superviseAction } from '../src/server/spawn.js';
import { removeFolder } from './harness.js';

const folders: string[] = [];
const stdoutFixture = JSON.parse(
  await readFile(
    new URL('../../../spec/fixtures/studio-protocol/stdout.json', import.meta.url),
    'utf8',
  ),
) as { output: { why: string; line: string }[]; invalid: { why: string; line: string }[] };

async function script(source: string): Promise<string> {
  const folder = await mkdtemp(join(tmpdir(), 'trialkit-studio-spawn-'));
  folders.push(folder);
  const path = join(folder, 'child.mjs');
  await writeFile(path, source);
  return path;
}

afterEach(async () => {
  await Promise.all(folders.splice(0).map((folder) => removeFolder(folder)));
});

/** Observation allowance after a process event. Not a product deadline or a startup speed limit. */
const PROCESS_OBSERVATION_MS = 60_000;

/**
 * Waits until a process is no longer active. A killed process can stay visible to `kill(pid, 0)`
 * as a zombie until its parent or init reaps it. Poll the OS state: process termination cannot
 * use fake timers, and a process that was never killed keeps running past this observation window.
 */
async function exited(pid: number): Promise<boolean> {
  const deadline = Date.now() + PROCESS_OBSERVATION_MS;
  while (Date.now() < deadline) {
    try {
      process.kill(pid, 0);
      if (process.platform === 'linux') {
        const status = await readFile(`/proc/${pid}/stat`, 'utf8');
        if (/\) Z /.test(status)) return true; // A zombie has exited; some test hosts do not reap it.
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return true;
      try {
        process.kill(pid, 0);
      } catch {
        return true;
      }
      throw error;
    }
    await sleep(50);
  }
  return false;
}

it('keeps the start and end of capped child output', async () => {
  const childPath = await script(
    `process.stdin.once('data', () => { process.stderr.write('startup\\n' + 'x'.repeat(100000) + '\\ncrash at the end', () => process.exit(23)); });`,
  );
  const child = superviseAction(childPath, 'ignored', { protocol: 1, action: 'load' });
  const lines = [];
  for await (const line of child.lines) lines.push(line);
  expect(lines).toEqual([]);
  const result = await child.done;
  expect(result.code).toBe(23);
  expect(result.stderr).toMatch(/^startup/);
  expect(result.stderr).toContain('omitted');
  expect(result.stderr).toContain('crash at the end');
  expect(Buffer.byteLength(result.stderr)).toBeLessThanOrEqual(64 * 1024 + 100);
});

it('reads split UTF-8 JSON lines in order without splitting Unicode separators', async () => {
  const event = { type: 'event', event: { type: 'ready', value: 'one\u2028two\u2029😀' } };
  const result = { type: 'result', ok: true, value: { saved: true } };
  const output = `${JSON.stringify(event)}\n${JSON.stringify(result)}\n`;
  const childPath = await script(`
    process.stdin.once('data', () => {
      const bytes = Buffer.from(${JSON.stringify(output)});
      const cut = bytes.indexOf(Buffer.from('😀')) + 2;
      process.stdout.write(bytes.subarray(0, cut), () =>
        process.stdout.write(bytes.subarray(cut), () => process.exit(0)));
    });
  `);
  const child = superviseAction(childPath, 'ignored', { protocol: 1, action: 'load' });
  const lines = [];
  for await (const line of child.lines) lines.push(line);
  expect(lines).toEqual([event, result]);
  expect((await child.done).code).toBe(0);
});

it('keeps non-protocol stdout as bounded program output, even after the result', async () => {
  const event = { type: 'event', event: { type: 'ready' } };
  const result = { type: 'result', ok: true, value: { saved: true } };
  const text = [
    ...stdoutFixture.output.map(({ line }) => line),
    JSON.stringify(event),
    JSON.stringify(result),
    'final output',
  ].join('\n');
  const childPath = await script(
    `process.stdin.once('data', () => process.stdout.write(${JSON.stringify(text)}, () => process.exit(0)));`,
  );
  const child = superviseAction(childPath, 'ignored', { protocol: 1, action: 'load' });
  const lines = [];
  for await (const line of child.lines) lines.push(line);
  expect(lines).toEqual([event, result]);
  const done = await child.done;
  expect(done.code).toBe(0);
  for (const { line } of stdoutFixture.output) expect(done.stderr).toContain(`${line}\n`);
  expect(done.stderr).toContain('final output');
});

it('caps retained non-protocol stdout together with stderr', async () => {
  const result = JSON.stringify({ type: 'result', ok: true, value: { saved: true } });
  const childPath = await script(`
    process.stdin.once('data', () => {
      process.stderr.write('stderr-first\\n' + 'y'.repeat(40000), () =>
        process.stdout.write('x'.repeat(40000) + '\\n' + ${JSON.stringify(result)} + '\\n',
          () => process.exit(0)));
    });
  `);
  const child = superviseAction(childPath, 'ignored', { protocol: 1, action: 'load' });
  for await (const _line of child.lines) {
    /* drain */
  }
  const done = await child.done;
  expect(done.code).toBe(0);
  expect(done.stderr).toContain('stderr-first');
  expect(Buffer.byteLength(done.stderr)).toBe(64 * 1024);
});

it('fails when program output has no protocol result', async () => {
  const childPath = await script(
    `process.stdin.once('data', () => process.stdout.write('loader output\\n', () => process.exit(0)));`,
  );
  const child = superviseAction(childPath, 'ignored', { protocol: 1, action: 'load' });
  const read = async () => {
    for await (const _line of child.lines) {
      /* drain */
    }
  };
  await expect(read()).rejects.toThrow('Child did not return a result');
  expect((await child.done).stderr).toContain('loader output');
});

it('loads with an inherited import that writes to stdout before the child redirects it', async () => {
  const sourceLoader = new URL('./fixtures/loader.mjs', import.meta.url).href;
  const noisyLoader = await script(
    `import ${JSON.stringify(sourceLoader)}; process.stdout.write('import loader output\\n');`,
  );
  const childPath = fileURLToPath(new URL('../src/child/child.ts', import.meta.url));
  const fixture = fileURLToPath(new URL('./fixtures/readonly.studio.ts', import.meta.url));
  process.execArgv.push('--import', pathToFileURL(noisyLoader).href);
  try {
    const child = superviseAction(childPath, fixture, { protocol: 1, action: 'load' });
    const lines = [];
    for await (const line of child.lines) lines.push(line);
    expect(lines).toEqual([expect.objectContaining({ type: 'result', ok: true })]);
    const done = await child.done;
    expect(done.code).toBe(0);
    expect(done.stderr).toContain('import loader output');
  } finally {
    process.execArgv.splice(-2);
  }
});

it('aborts a hanging process tree after the grace period', async () => {
  const childPath = await script(`
    import { spawn } from 'node:child_process';
    process.stdin.once('data', () => {
      const grandchild = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: ['ignore', 'inherit', 'inherit'] });
      console.log(JSON.stringify({ type: 'event', event: { type: 'ready', pid: grandchild.pid } }));
      setInterval(() => {}, 1000);
    });
  `);
  // Real time is required here: this checks the OS process-tree kill after the grace timer fires.
  const child = superviseAction(childPath, 'ignored', { protocol: 1, action: 'load' });
  const iterator = child.lines[Symbol.asyncIterator]();
  const ready = await iterator.next();
  const payload: unknown = ready.value;
  if (
    !payload ||
    typeof payload !== 'object' ||
    !('event' in payload) ||
    !payload.event ||
    typeof payload.event !== 'object' ||
    !('pid' in payload.event) ||
    typeof payload.event.pid !== 'number'
  )
    throw new Error('Child did not report its grandchild');
  const pid = payload.event.pid;
  child.abort();
  const result = await child.done;
  expect(result.code).not.toBe(0);
  expect(await exited(pid)).toBe(true);
});

it.each(['inherit', 'ignore'] as const)(
  'ends on child exit and stops a grandchild with %s pipes',
  async (stdio) => {
    const childPath = await script(`
      import { spawn } from 'node:child_process';
      process.stdin.once('data', () => {
        const grandchild = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
          stdio: ${JSON.stringify(stdio)},
        });
        console.error('GRANDCHILD ' + grandchild.pid);
        process.stdout.write('{"type":"result","ok":true,"value":{"saved":true}}\\n',
          () => process.exit(0));
      });
    `);
    const child = superviseAction(childPath, 'ignored', { protocol: 1, action: 'load' });
    // The old supervisor waits forever for an inherited pipe. Arm that abort after the result, so
    // process startup is not the failure. Sixty seconds only observes the reap.
    let expired = false;
    let lifecycle: ReturnType<typeof setTimeout> | undefined;
    const startup = setTimeout(() => child.abort(), PROCESS_OBSERVATION_MS);
    let pid = 0;
    try {
      const lines = [];
      for await (const line of child.lines) {
        lines.push(line);
        if (lifecycle === undefined && line.type === 'result') {
          clearTimeout(startup);
          lifecycle = setTimeout(() => {
            expired = true;
            child.abort();
          }, PROCESS_OBSERVATION_MS);
        }
      }
      const done = await child.done;
      expect(expired).toBe(false);
      expect(done.code).toBe(0);
      expect(lines).toEqual([{ type: 'result', ok: true, value: { saved: true } }]);
      pid = Number(/GRANDCHILD (\d+)/.exec(done.stderr)?.[1]);
      expect(pid).toBeGreaterThan(0);
      expect(await exited(pid)).toBe(true);
    } finally {
      clearTimeout(startup);
      clearTimeout(lifecycle);
      if (pid > 0) {
        try {
          process.kill(pid, 'SIGKILL');
        } catch {
          // It already exited.
        }
      }
      child.abort();
      await child.done;
    }
  },
);

it('accepts a trial with a 1 MiB span list and its protocol envelope', async () => {
  const childPath = await script(`
    process.stdin.once('data', () => {
      const spans = [{ name: 'tool', spanId: 'one', status: 'ok', attributes: { value: '' } }];
      spans[0].attributes.value = 'x'.repeat(1024 * 1024 - Buffer.byteLength(JSON.stringify(spans)));
      const event = { type: 'event', event: {
        type: 'TrialCompleted', schemaVersion: 1, runId: 'run', time: '2026-01-01T00:00:00.000Z',
        caseId: 'a', trial: 1, outcome: 'pass', scores: [], durationMs: 0, spans,
      } };
      const result = { type: 'result', ok: true, value: { runId: 'run', file: 'run.jsonl' } };
      process.stdout.write(JSON.stringify(event) + '\\n' + JSON.stringify(result) + '\\n',
        () => process.exit(0));
    });
  `);
  const child = superviseAction(childPath, 'ignored', { protocol: 1, action: 'load' });
  const lines = [];
  for await (const line of child.lines) lines.push(line);
  expect(lines).toHaveLength(2);
  expect(lines[0]).toMatchObject({ type: 'event', event: { type: 'TrialCompleted' } });
  const line = lines[0];
  if (line?.type !== 'event' || line.event.type !== 'TrialCompleted') {
    throw new Error('Missing trial event');
  }
  expect(Buffer.byteLength(JSON.stringify(line.event.spans))).toBe(1024 * 1024);
  expect((await child.done).code).toBe(0);
});

it('accepts a line exactly at the 2 MiB cap', async () => {
  const childPath = await script(`
    process.stdin.once('data', () => {
      const result = JSON.stringify({ type: 'result', ok: true, value: { saved: true } });
      process.stdout.write('x'.repeat(2 * 1024 * 1024) + '\\n' + result + '\\n',
        () => process.exit(0));
    });
  `);
  const child = superviseAction(childPath, 'ignored', { protocol: 1, action: 'load' });
  const lines = [];
  for await (const line of child.lines) lines.push(line);
  expect(lines).toEqual([{ type: 'result', ok: true, value: { saved: true } }]);
  const done = await child.done;
  expect(done.code).toBe(0);
  expect(Buffer.byteLength(done.stderr)).toBe(64 * 1024);
});

it.each([
  [
    'protocol',
    `JSON.stringify({type:'event',event:{type:'ready',value:'x'.repeat(2 * 1024 * 1024)}})`,
  ],
  ['program output', `'x'.repeat(2 * 1024 * 1024 + 1)`],
])('reports an overlong %s line', async (_kind, expression) => {
  const childPath = await script(
    `process.stdin.once('data', () => { const line = ${expression} + '\\n'; process.stdout.write(line, () => process.exit(0)); });`,
  );
  const child = superviseAction(childPath, 'ignored', { protocol: 1, action: 'load' });
  const read = async () => {
    for await (const _line of child.lines) {
      /* drain */
    }
  };
  await expect(read()).rejects.toThrow('line exceeds 2 MiB');
  await child.done;
});

it('reports too many events', async () => {
  const childPath = await script(
    `process.stdin.once('data', () => { const line = JSON.stringify({type:'event',event:{type:'ready'}}) + '\\n'; process.stdout.write(line.repeat(10001), () => process.exit(0)); });`,
  );
  const child = superviseAction(childPath, 'ignored', { protocol: 1, action: 'load' });
  const read = async () => {
    for await (const _line of child.lines) {
      /* drain */
    }
  };
  await expect(read()).rejects.toThrow('event limit exceeded (10,000 events)');
  await child.done;
});

it('reports events whose total retained size exceeds 16 MiB', async () => {
  const childPath = await script(
    `process.stdin.once('data', () => { const line = JSON.stringify({type:'event',event:{type:'ready',value:'x'.repeat(950000)}}) + '\\n'; process.stdout.write(line.repeat(18), () => process.exit(0)); });`,
  );
  const child = superviseAction(childPath, 'ignored', { protocol: 1, action: 'load' });
  const read = async () => {
    for await (const _line of child.lines) {
      /* drain */
    }
  };
  await expect(read()).rejects.toThrow('event limit exceeded (16 MiB)');
  await child.done;
});

it.each([
  '{"type":"result","ok":true,"value":{}}\n{"type":"result","ok":true,"value":{}}\n',
  ...stdoutFixture.invalid.map(({ line }) => `${line}\n`),
])('rejects malformed or extra protocol lines: %s', async (output) => {
  const childPath = await script(
    `process.stdin.once('data', () => process.stdout.write(${JSON.stringify(output)}, () => process.exit(0)));`,
  );
  const child = superviseAction(childPath, 'ignored', { protocol: 1, action: 'load' });
  const read = async () => {
    for await (const _line of child.lines) {
      /* drain */
    }
  };
  await expect(read()).rejects.toThrow('invalid protocol line');
  await child.done;
});

it('accepts one timeout before the run events', async () => {
  const output = [
    { type: 'timeout', ms: 650_000 },
    { type: 'event', event: { type: 'ready' } },
    { type: 'result', ok: true, value: { runId: 'one', file: '/runs/one.jsonl' } },
  ];
  const childPath = await script(
    `process.stdin.once('data', () => process.stdout.write(${JSON.stringify(`${output.map((line) => JSON.stringify(line)).join('\n')}\n`)}, () => process.exit(0)));`,
  );
  const child = superviseAction(childPath, 'ignored', {
    protocol: 1,
    action: 'run',
    config: {},
    cases: [],
    trials: 1,
    dir: '/runs',
    tempDir: '/scratch',
  });
  const lines = [];
  for await (const line of child.lines) lines.push(line);
  expect(lines).toEqual(output);
  expect((await child.done).code).toBe(0);
});

it.each([
  { action: 'load' as const, output: '{"type":"timeout","ms":100}\n' },
  {
    action: 'run' as const,
    output: '{"type":"timeout","ms":100}\n{"type":"timeout","ms":200}\n',
  },
  {
    action: 'run' as const,
    output: '{"type":"event","event":{"type":"ready"}}\n{"type":"timeout","ms":100}\n',
  },
])('rejects a misplaced or duplicate timeout', async ({ action, output }) => {
  const childPath = await script(
    `process.stdin.once('data', () => process.stdout.write(${JSON.stringify(output)}, () => process.exit(0)));`,
  );
  const request: StudioRequest =
    action === 'load'
      ? { protocol: 1, action }
      : {
          protocol: 1,
          action,
          config: {},
          cases: [],
          trials: 1,
          dir: '/runs',
          tempDir: '/scratch',
        };
  const child = superviseAction(childPath, 'ignored', request);
  const read = async () => {
    for await (const _line of child.lines) {
      /* drain */
    }
  };
  await expect(read()).rejects.toThrow('invalid protocol line');
  await child.done;
});

// A load request refuses every timeout line, so a run request tests the value of the line.
it.each(stdoutFixture.invalid.filter(({ line }) => line.includes('"type":"timeout"')))(
  'rejects a timeout line that is $why, in a run',
  async ({ line }) => {
    const childPath = await script(
      `process.stdin.once('data', () => process.stdout.write(${JSON.stringify(`${line}\n`)}, () => process.exit(0)));`,
    );
    const child = superviseAction(childPath, 'ignored', {
      protocol: 1,
      action: 'run',
      config: {},
      cases: [],
      trials: 1,
      dir: '/runs',
      tempDir: '/scratch',
    });
    const read = async () => {
      for await (const _line of child.lines) {
        /* drain */
      }
    };
    await expect(read()).rejects.toThrow('invalid protocol line');
    await child.done;
  },
);
