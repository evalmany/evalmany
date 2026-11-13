import { spawn } from 'node:child_process';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ChildLine, JsonObject, RunValue, StudioRequest } from '../src/protocol.js';

const child = fileURLToPath(new URL('../src/child.ts', import.meta.url));
const loader = new URL('./fixtures/loader.mjs', import.meta.url).href;
const fixtures = fileURLToPath(new URL('./fixtures/test-form/', import.meta.url));
const workspace = (name: string) =>
  fileURLToPath(new URL(`../../../fixtures/${name}/`, import.meta.url));
const runners = [
  { name: 'vitest', cwd: workspace('vitest-5') },
  { name: 'jest', cwd: workspace('jest-30') },
  { name: 'node', cwd: workspace('node-test') },
] as const;
let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'trialkit-studio-test-form-'));
  // An app folder has a package.json; Jest 30 resolves the working folder as a project even with
  // --config and fails without one (a CI temp folder has no package.json above it).
  await writeFile(join(dir, 'package.json'), '{"private":true}\n');
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

interface Output {
  code: number | null;
  lines: ChildLine[];
  stderr: string;
}
function start(name: string, cwd: string, action: StudioRequest) {
  const process = spawn(
    globalThis.process.execPath,
    ['--import', loader, child, join(fixtures, `${name}.studio.ts`)],
    { cwd, stdio: 'pipe' },
  );
  const { promise: completion, resolve, reject } = Promise.withResolvers<Output>();
  const { promise: live, resolve: sawEvent } = Promise.withResolvers<void>();
  const { promise: ready, resolve: taskReady } = Promise.withResolvers<number>();
  let stdout = '';
  let stderr = '';
  const lines: ChildLine[] = [];
  process.stdout.setEncoding('utf8');
  process.stdout.on('data', (chunk: string) => {
    stdout += chunk;
    let end = stdout.indexOf('\n');
    while (end !== -1) {
      const text = stdout.slice(0, end);
      stdout = stdout.slice(end + 1);
      try {
        const line = JSON.parse(text) as ChildLine;
        lines.push(line);
        if (line.type === 'event' && line.event.type === 'RunStarted') sawEvent();
      } catch (error) {
        reject(error);
      }
      end = stdout.indexOf('\n');
    }
  });
  process.stderr.setEncoding('utf8');
  process.stderr.on('data', (chunk: string) => {
    stderr += chunk;
    const match = /RUNNER_TASK_READY (\d+)/.exec(stderr);
    if (match?.[1]) taskReady(Number(match[1]));
  });
  process.once('error', reject);
  process.once('close', (code) => resolve({ code, lines, stderr }));
  process.stdin.write(`${JSON.stringify(action)}\n`);
  return { process, completion, live, ready };
}

function request(
  config: JsonObject = { prompt: 'draft' },
): Extract<StudioRequest, { action: 'run' }> {
  return {
    protocol: 1,
    action: 'run',
    config,
    cases: [
      { id: 'a', input: 'edited', expected: 'edited' },
      { id: 'new.+ [x]', input: 'added', expected: 'added' },
    ],
    allCases: [
      { id: 'a', input: 'edited', expected: 'edited' },
      { id: 'A', input: 'case sensitive', expected: 'case sensitive' },
      { id: 'b', input: 'two', expected: 'two' },
      { id: 'new.+ [x]', input: 'added', expected: 'added' },
    ],
    trials: 2,
    dir: join(dir, 'eval-studio'),
  };
}

function result(output: Output): RunValue {
  const last = output.lines.at(-1);
  if (!(last?.type === 'result' && last.ok && 'runId' in last.value)) {
    throw new Error(`expected a run result: ${JSON.stringify(output)}`);
  }
  return last.value;
}

function events(output: Output) {
  return output.lines.flatMap((line) => (line.type === 'event' ? [line.event] : []));
}

describe('test-file Studio runs', () => {
  it.each(runners)(
    'runs edited and new rows with $name in the app runner',
    async ({ name, cwd }) => {
      const output = await start(name, cwd, request()).completion;
      const run = result(output);
      expect(output.code).toBe(0);
      expect(run.file.startsWith(join(dir, 'eval-studio'))).toBe(true);
      const recorded = events(output);
      const first = recorded.find((event) => event.type === 'RunStarted');
      expect(first).toMatchObject({
        config: { prompt: 'draft' },
        labels: { studio: 'true', model: 'fixture' },
        policy: { trials: 2 },
      });
      expect(recorded.filter((event) => event.type === 'TrialCompleted')).toHaveLength(4);
      expect(recorded.filter((event) => event.type === 'CaseCompleted')).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ caseId: 'a', outcome: 'pass' }),
          expect.objectContaining({ caseId: 'new.+ [x]', outcome: 'pass' }),
          expect.objectContaining({ caseId: 'b', outcome: 'skip' }),
          expect.objectContaining({ caseId: 'A', outcome: 'skip' }),
          expect.objectContaining({ caseId: 'unselected', outcome: 'skip' }),
        ]),
      );
      expect(recorded).toContainEqual(
        expect.objectContaining({
          type: 'Attachment',
          caseId: 'a',
          name: 'run',
          value: { input: 'edited', output: 'draft:edited' },
        }),
      );
      const fromFile = (await readFile(run.file, 'utf8'))
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line) as unknown);
      expect(fromFile).toEqual(recorded);
    },
  );

  it.each(runners)(
    'records partial set checks on the full dataset in $name',
    async ({ name, cwd }) => {
      const output = await start(name, cwd, request({ prompt: 'draft', mode: 'checks' }))
        .completion;
      expect(result(output).runId).toBeTruthy();
      expect(events(output)).toContainEqual(
        expect.objectContaining({
          type: 'CheckCompleted',
          name: 'all',
          outcome: 'skip',
          reason: 'partial: 2 of 5 cases ran',
        }),
      );
      expect(events(output)).toContainEqual(
        expect.objectContaining({
          type: 'RunCompleted',
          summary: expect.objectContaining({ ok: false }),
        }),
      );
    },
  );

  it.each(runners)(
    'distinguishes recorded failure from a crash in $name',
    async ({ name, cwd }) => {
      const failure = await start(name, cwd, request({ prompt: 'draft', mode: 'fail' })).completion;
      expect(result(failure).runId).toBeTruthy();
      expect(events(failure)).toContainEqual(
        expect.objectContaining({ type: 'CaseCompleted', outcome: 'fail' }),
      );
      const crash = await start(name, cwd, request({ prompt: 'draft', mode: 'crash' })).completion;
      expect(crash.code).toBe(1);
      expect(crash.lines.at(-1)).toMatchObject({ type: 'result', ok: false });
      expect(crash.stderr).toContain('fixture crash');
    },
  );

  it('refuses two runs even when the first run has recorded failures', async () => {
    const output = await start(
      'node',
      workspace('node-test'),
      request({ prompt: 'draft', mode: 'multiple-fail' }),
    ).completion;
    expect(events(output)).toContainEqual(
      expect.objectContaining({ type: 'CaseCompleted', outcome: 'fail' }),
    );
    expect(output.lines.at(-1)).toMatchObject({
      type: 'result',
      ok: false,
      error: { message: 'test runner recorded more than one run' },
    });
  });

  it.each(runners)(
    'refuses ignored edited rows and missing cases in $name',
    async ({ name, cwd }) => {
      const edited = request({ prompt: 'draft', mode: 'ignore' });
      edited.cases = [edited.cases[0] as JsonObject];
      const wrong = await start(name, cwd, edited).completion;
      expect(wrong.lines.at(-1)).toMatchObject({
        type: 'result',
        ok: false,
        error: { message: 'the test file did not run the cases that the studio passed' },
      });
      const missing = request({ prompt: 'draft', mode: 'ignore' });
      missing.cases = [missing.cases[1] as JsonObject];
      const absent = await start(name, cwd, missing).completion;
      expect(absent.lines.at(-1)).toMatchObject({
        type: 'result',
        ok: false,
        error: { message: expect.stringContaining('selected case') },
      });
    },
  );

  it('refuses a selected row that differs from the complete snapshot', async () => {
    const inconsistent = request();
    inconsistent.allCases = [
      { id: 'a', input: 'stale' },
      { id: 'new.+ [x]', input: 'added', expected: 'added' },
    ];
    const output = await start('node', workspace('node-test'), inconsistent).completion;
    expect(output.lines.at(-1)).toMatchObject({
      type: 'result',
      ok: false,
      error: { message: 'request.allCases must contain selected case "a"' },
    });
    expect(events(output)).toEqual([]);
  });

  it('refuses concurrency before starting the runner', async () => {
    const output = await start('concurrency', workspace('node-test'), request()).completion;
    expect(output.lines.at(-1)).toMatchObject({
      type: 'result',
      ok: false,
      error: { message: 'runOptions.concurrency is not available with test' },
    });
    expect(events(output)).toEqual([]);
  });

  it('takes null run options as absent through the test runner draft', async () => {
    const output = await start(
      'concurrency',
      workspace('node-test'),
      request({ prompt: 'draft', nullOptions: true }),
    ).completion;
    expect(result(output).runId).toBeTruthy();
    const recorded = events(output);
    expect(recorded.find((event) => event.type === 'RunStarted')).toMatchObject({
      labels: { studio: 'true' },
      policy: { trials: 2 },
    });
    expect(recorded.filter((event) => event.type === 'TrialCompleted')).toHaveLength(4);
    expect(recorded.at(-1)).toMatchObject({ type: 'RunCompleted', summary: { ok: true } });
  });

  it.each([
    ['line-limit', 'test runner event line exceeds 2 MiB'],
    ['event-limit', 'test runner events exceed 16 MiB'],
  ])('enforces the %s cap while tailing a real runner', async (mode, message) => {
    const output = await start('node', workspace('node-test'), request({ prompt: 'draft', mode }))
      .completion;
    expect(output.lines.at(-1)).toMatchObject({
      type: 'result',
      ok: false,
      error: { message },
    });
  });

  it('discovers read-only cases and policy from the first run without a case source', async () => {
    const cwd = workspace('node-test');
    const loaded = await start('discover', cwd, { protocol: 1, action: 'load' }).completion;
    expect(loaded.lines[0]).toMatchObject({
      type: 'result',
      ok: true,
      value: { cases: [], casesFromRun: true, casesEditable: false, policy: null },
    });
    const discovery = { ...request(), cases: [], casesFromRun: true as const };
    const output = await start('discover', cwd, discovery).completion;
    const run = result(output);
    expect(run.cases).toEqual(
      expect.arrayContaining([
        { id: 'a', input: 'one' },
        { id: 'b', input: 'two' },
        { id: 'unselected', input: 'unselected' },
      ]),
    );
    const selected = { ...discovery, cases: [{ id: 'a', input: 'one' }] };
    const later = await start('discover', cwd, selected).completion;
    expect(result(later).cases).toEqual(
      expect.arrayContaining([
        { id: 'a', input: 'one' },
        { id: 'b', input: null },
      ]),
    );
    expect(events(later)).toContainEqual(
      expect.objectContaining({ type: 'CaseCompleted', caseId: 'b', outcome: 'skip' }),
    );
  });

  it('forwards live events, then stops a genuinely hung runner', async () => {
    const running = start(
      'node',
      workspace('node-test'),
      request({ prompt: 'draft', mode: 'hang' }),
    );
    const [, pid] = await Promise.all([running.live, running.ready]);
    globalThis.process.kill(pid, 0);
    try {
      running.process.stdin.write('{"action":"abort"}\n');
      const output = await running.completion;
      expect(output.code).toBe(1);
      expect(output.lines.at(-1)).toMatchObject({
        type: 'result',
        ok: false,
        error: { message: 'test run aborted' },
      });
      // This is the actual process-tree grace period, not a timing bound on normal runner work.
      await expect
        .poll(
          () => {
            try {
              globalThis.process.kill(pid, 0);
              return true;
            } catch {
              return false;
            }
          },
          { interval: 50, timeout: 5000 },
        )
        .toBe(false);
    } finally {
      try {
        globalThis.process.kill(pid);
      } catch {
        // Already stopped.
      }
    }
  });

  it.each(runners)(
    'an ordinary $name test records in eval-results without Studio',
    async ({ name, cwd }) => {
      const env = { ...globalThis.process.env };
      delete env['TRIALKIT_STUDIO_DRAFT'];
      let args: string[];
      if (name === 'vitest') {
        args = [
          join(cwd, 'node_modules', 'vitest', 'vitest.mjs'),
          'run',
          join(fixtures, 'vitest.test.mjs'),
          '--config',
          join(fixtures, 'vitest.config.mjs'),
        ];
      } else if (name === 'jest') {
        args = [
          join(cwd, 'node_modules', 'jest', 'bin', 'jest.js'),
          '--runTestsByPath',
          join(fixtures, 'jest.test.cjs'),
          '--config',
          join(fixtures, 'jest.config.cjs'),
          '--runInBand',
        ];
      } else {
        args = ['--test', join(fixtures, 'node.test.mjs')];
      }
      const process = spawn(globalThis.process.execPath, args, { cwd: dir, stdio: 'pipe', env });
      const { promise, resolve, reject } = Promise.withResolvers<{
        code: number | null;
        stderr: string;
      }>();
      let stderr = '';
      process.stdout.resume();
      process.stderr.setEncoding('utf8');
      process.stderr.on('data', (chunk: string) => {
        stderr += chunk;
      });
      process.once('error', reject);
      process.once('close', (code) => resolve({ code, stderr }));
      const output = await promise;
      expect(output.code, output.stderr).toBe(0);
      const files = await readdir(join(dir, 'eval-results'));
      expect(files).toHaveLength(1);
      const text = await readFile(join(dir, 'eval-results', files[0] as string), 'utf8');
      expect(text).toContain('"type":"RunCompleted"');
      expect(text).not.toContain('"studio":"true"');
    },
  );
});
