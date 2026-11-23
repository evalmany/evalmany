import { spawn } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { access, mkdtemp, readdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import type { ChildLine, JsonObject, RunValue, StudioRequest } from '../src/protocol.js';
import { alive, removeFolder } from './harness.js';

const child = fileURLToPath(new URL('../src/child/child.ts', import.meta.url));
const loader = new URL('./fixtures/loader.mjs', import.meta.url).href;
const fixtures = fileURLToPath(new URL('./fixtures/test-form/', import.meta.url));
const workspace = (name: string) =>
  fileURLToPath(new URL(`../../../fixtures/${name}/`, import.meta.url));
const runners = [
  { name: 'vitest', cwd: workspace('vitest-4.1.12') },
  { name: 'vitest', cwd: workspace('vitest-5') },
  { name: 'jest', cwd: workspace('jest-30') },
  { name: 'jest', cwd: workspace('jest-29') },
  { name: 'node', cwd: workspace('node-test') },
] as const;
// Every test has a folder of its own, because the tests run side by side: each one waits for the
// runner that it started.
const test = it.extend<{ dir: string }>({
  dir: async ({ onTestFinished }, use) => {
    const dir = await mkdtemp(join(tmpdir(), 'trialkit-studio-test-form-'));
    onTestFinished(() => removeFolder(dir));
    // An app folder has a package.json; Jest 30 resolves the working folder as a project even
    // with --config and fails without one (a CI temp folder has no package.json above it).
    await writeFile(join(dir, 'package.json'), '{"private":true}\n');
    await use(dir);
  },
});

// A test whose assertion depends on a real timer firing in time (a run limit, a cleanup deadline,
// a kill grace period or a guard that aborts a hung runner) runs apart from the other tests of the
// concurrent suite: their runners must not take its CPU. The timer values stay as they are.
const alone = { concurrent: false };

interface Output {
  code: number | null;
  lines: ChildLine[];
  stderr: string;
}
function start(name: string, cwd: string, action: StudioRequest, env: NodeJS.ProcessEnv = {}) {
  const process = spawn(
    globalThis.process.execPath,
    ['--import', loader, child, join(fixtures, `${name}.studio.ts`)],
    { cwd, stdio: 'pipe', env: { ...globalThis.process.env, ...env } },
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
  const requestLine =
    action.action === 'run'
      ? { ...action, tempDir: mkdtempSync(join(action.tempDir, 'draft-')) }
      : action;
  process.stdin.write(`${JSON.stringify(requestLine)}\n`);
  return { process, completion, live, ready };
}

function request(
  dir: string,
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
    tempDir: dir,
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

// Every test starts one or two real runners (Vitest, Jest or Node) and waits for them, and the
// tests run side by side, so each one gets a share of the CPU. On a loaded machine a test takes
// many times longer than the 0.3-3 s it takes on an idle one. The limit is a safety net for a
// hung runner, not a bound on speed.
describe.concurrent('test-file Studio runs', { timeout: 180_000 }, () => {
  test.for(runners)(
    'runs edited and new rows with $name in the app runner',
    async ({ name, cwd }, { dir }) => {
      const output = await start(name, cwd, request(dir)).completion;
      // The server needs the limit before the runner starts to schedule its own deadline.
      expect(output.lines[0]).toEqual({ type: 'timeout', ms: 600_000 });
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
          type: 'AttachmentAdded',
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

  test('keeps a completed run when the runner leaves an open handle', alone, async ({ dir }) => {
    const output = await start(
      'node',
      workspace('node-test'),
      request(dir, { prompt: 'draft', mode: 'linger' }),
    ).completion;
    const run = result(output);
    expect(output.code).toBe(0);
    expect(events(output).at(-1)).toMatchObject({
      type: 'RunCompleted',
      summary: { ok: true, cases: { pass: 2 } },
    });
    expect(await readFile(run.file, 'utf8')).toContain('"type":"RunCompleted"');
  });

  test(
    'keeps a runner failure when an inherited pipe delays close after RunCompleted',
    alone,
    async ({ dir }) => {
      const preload = new URL('./fixtures/test-form/exit-pipe.mjs', import.meta.url).href;
      // The preload runs in Jest's CLI, so the supervised runner, not a test worker, exits.
      const output = await start(
        'jest',
        workspace('jest-30'),
        request(dir, { prompt: 'draft', mode: 'exit-pipe' }),
        { NODE_OPTIONS: `${process.env['NODE_OPTIONS'] ?? ''} --import=${preload}` },
      ).completion;
      expect(events(output).at(-1)).toMatchObject({
        type: 'RunCompleted',
        summary: { ok: true, cases: { pass: 2 } },
      });
      expect(output.stderr).toContain('RUNNER_EXIT 1');
      expect(output.stderr).toContain('RUNNER_EXIT_EVENT 1');
      expect(output.lines.at(-1)).toMatchObject({
        type: 'result',
        ok: false,
        error: { message: 'test runner exited 1 without a recorded failure' },
      });
    },
  );

  test.for(runners)(
    'records partial set checks on the full dataset in $name',
    async ({ name, cwd }, { dir }) => {
      const output = await start(name, cwd, request(dir, { prompt: 'draft', mode: 'checks' }))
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

  test.for(runners)(
    'distinguishes recorded failure from a crash in $name',
    async ({ name, cwd }, { dir }) => {
      const failure = await start(name, cwd, request(dir, { prompt: 'draft', mode: 'fail' }))
        .completion;
      expect(result(failure).runId).toBeTruthy();
      expect(events(failure)).toContainEqual(
        expect.objectContaining({ type: 'CaseCompleted', outcome: 'fail' }),
      );
      const crash = await start(name, cwd, request(dir, { prompt: 'draft', mode: 'crash' }))
        .completion;
      expect(crash.code).toBe(1);
      expect(crash.lines.at(-1)).toMatchObject({ type: 'result', ok: false });
      expect(crash.stderr).toContain('fixture crash');
    },
  );

  test.for(['capture-draft', 'capture-crash'])(
    'leaves the draft to its supervisor after %s',
    async (mode, { dir }) => {
      const output = await start(
        'node',
        workspace('node-test'),
        request(dir, { prompt: 'draft', mode }),
      ).completion;
      const path = /DRAFT_PATH ([^\r\n]+)/.exec(output.stderr)?.[1];
      if (!path) throw new Error('The runner did not report its draft path');
      try {
        if (mode === 'capture-draft') result(output);
        else expect(output.lines.at(-1)).toMatchObject({ type: 'result', ok: false });
        await expect(access(path)).resolves.toBeUndefined();
      } finally {
        // The direct-child test owns this temporary folder in place of the supervisor.
        await removeFolder(dirname(path));
      }
    },
  );

  test('refuses two runs even when the first run has recorded failures', async ({ dir }) => {
    const output = await start(
      'node',
      workspace('node-test'),
      request(dir, { prompt: 'draft', mode: 'multiple-fail' }),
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

  test.for(runners)(
    'refuses ignored edited rows and missing cases in $name',
    async ({ name, cwd }, { dir }) => {
      const edited = request(dir, { prompt: 'draft', mode: 'ignore' });
      edited.cases = [edited.cases[0] as JsonObject];
      const wrong = await start(name, cwd, edited).completion;
      expect(wrong.lines.at(-1)).toMatchObject({
        type: 'result',
        ok: false,
        error: { message: 'the test file did not run the cases that the studio passed' },
      });
      const missing = request(dir, { prompt: 'draft', mode: 'ignore' });
      missing.cases = [missing.cases[1] as JsonObject];
      const absent = await start(name, cwd, missing).completion;
      expect(absent.lines.at(-1)).toMatchObject({
        type: 'result',
        ok: false,
        error: { message: expect.stringContaining('selected case') },
      });
    },
  );

  test(
    'stops a test runner as soon as a completed case does not match the draft',
    alone,
    async ({ dir }) => {
      const changed = request(dir, { prompt: 'draft', mode: 'ignore-hang' });
      changed.cases = [
        { id: 'a', input: 'edited', expected: 'edited' },
        { id: 'b', input: 'two', expected: 'two' },
      ];
      const running = start('node', workspace('node-test'), changed);
      // This timer guards a real hung process. It is not a speed assertion on a normal run.
      const timeout = setTimeout(() => running.process.stdin.write('{"action":"abort"}\n'), 5_000);
      try {
        const output = await running.completion;
        expect(output.lines.at(-1)).toMatchObject({
          type: 'result',
          ok: false,
          error: { message: 'the test file did not run the cases that the studio passed' },
        });
      } finally {
        clearTimeout(timeout);
      }
    },
  );

  test(
    'keeps the partial run that its own limit made, although the runner starts slowly',
    alone,
    async ({ dir }) => {
      // This test is about real timers. The runner needs 1.5 s to start, more than the run limit of
      // 300 ms and the cleanup time of 1 s together, as Vitest does. A cleanup deadline that counts
      // from the start of the runner kills it before core ends the run, and the partial run is lost.
      const hung = request(dir, { prompt: 'draft', mode: 'slow-hang' });
      const output = await start('node', workspace('node-test'), hung).completion;
      const run = result(output);
      expect(output.code).toBe(0);
      expect(events(output).at(-1)).toMatchObject({
        type: 'RunCompleted',
        summary: { ok: false, stoppedBy: 'runTimeout' },
      });
      // The limit stopped the run before the second selected case started.
      expect(events(output)).toContainEqual(
        expect.objectContaining({ type: 'CaseCompleted', caseId: 'new.+ [x]', outcome: 'skip' }),
      );
      const fromFile = (await readFile(run.file, 'utf8'))
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line) as unknown);
      expect(fromFile).toEqual(events(output));
    },
  );

  test.for(runners)(
    'keeps a run that its token budget stopped between cases, in $name',
    async ({ name, cwd }, { dir }) => {
      const output = await start(name, cwd, request(dir, { prompt: 'draft', mode: 'budget-stop' }))
        .completion;
      // A runner can exit 1 here, because the closing hook of the eval fails: no case failed.
      result(output);
      expect(output.code).toBe(0);
      expect(events(output).at(-1)).toMatchObject({
        type: 'RunCompleted',
        summary: { ok: false, stoppedBy: 'tokenBudget' },
      });
      expect(events(output)).toContainEqual(
        expect.objectContaining({ type: 'CaseCompleted', caseId: 'new.+ [x]', outcome: 'skip' }),
      );
    },
  );

  test('keeps a run that its error limit stopped before a selected case started', async ({
    dir,
  }) => {
    const output = await start(
      'node',
      workspace('node-test'),
      request(dir, { prompt: 'draft', mode: 'max-errors-stop' }),
    ).completion;
    result(output);
    expect(events(output).at(-1)).toMatchObject({
      type: 'RunCompleted',
      summary: { ok: false, stoppedBy: 'maxErrors' },
    });
    expect(events(output)).toContainEqual(
      expect.objectContaining({ type: 'CaseCompleted', caseId: 'new.+ [x]', outcome: 'skip' }),
    );
  });

  test('refuses selected cases that did not start when no limit stopped the run', async ({
    dir,
  }) => {
    const output = await start(
      'node',
      workspace('node-test'),
      request(dir, { prompt: 'draft', mode: 'skip-selected' }),
    ).completion;
    expect(output.lines.at(-1)).toMatchObject({
      type: 'result',
      ok: false,
      error: { message: 'the test file did not run the cases that the studio passed' },
    });
  });

  test(
    'rejects a selected skip while a later case keeps the runner open',
    alone,
    async ({ dir }) => {
      const running = start(
        'node',
        workspace('node-test'),
        request(dir, { prompt: 'draft', mode: 'skip-hang' }),
      );
      // This guard stops a genuinely hung runner if streaming validation does not reject it.
      let guardFired = false;
      const guard = setTimeout(() => {
        guardFired = true;
        running.process.stdin.write('{"action":"abort"}\n');
      }, 30_000);
      try {
        const output = await running.completion;
        expect(guardFired).toBe(false);
        expect(events(output)).toContainEqual(
          expect.objectContaining({ type: 'TrialStarted', caseId: 'a' }),
        );
        expect(output.lines.at(-1)).toMatchObject({ type: 'result', ok: false });
      } finally {
        clearTimeout(guard);
      }
    },
  );

  test('waits for RunCompleted when a selected skip resembles a configured limit', async ({
    dir,
  }) => {
    const output = await start(
      'node',
      workspace('node-test'),
      request(dir, { prompt: 'draft', mode: 'skip-limit-reason' }),
    ).completion;
    const recorded = events(output);
    expect(recorded).toContainEqual(
      expect.objectContaining({ type: 'CaseCompleted', caseId: 'a', outcome: 'skip' }),
    );
    expect(recorded.at(-1)).toMatchObject({ type: 'RunCompleted' });
    expect(output.lines.at(-1)).toMatchObject({ type: 'result', ok: false });
  });

  test('refuses exit code 1 when a run completed with no failed case and no stop by a limit', async ({
    dir,
  }) => {
    const output = await start(
      'node',
      workspace('node-test'),
      request(dir, { prompt: 'draft', mode: 'exit-1' }),
    ).completion;
    expect(output.lines.at(-1)).toMatchObject({
      type: 'result',
      ok: false,
      error: { message: 'test runner exited 1 without a recorded failure' },
    });
  });

  test(
    'ends a runner that blocks its event loop after RunStarted at its own cleanup deadline',
    alone,
    async ({ dir, expect: contextExpect }) => {
      // This test is about real timers. A blocked runner cannot run the limit of core (300 ms), so
      // only the cleanup deadline of the child, 1 s after the limit from RunStarted, can end it. The
      // guard stops a child that has no such deadline; it is not a speed assertion.
      const pidFile = join(dir, 'runner-pid');
      const running = start(
        'node',
        workspace('node-test'),
        request(dir, { prompt: 'draft', mode: 'block-runner' }),
        { TRIALKIT_STUDIO_PIDFILE: pidFile },
      );
      const guard = setTimeout(() => running.process.stdin.write('{"action":"abort"}\n'), 10_000);
      try {
        const output = await running.completion;
        expect(output.lines.at(-1)).toMatchObject({
          type: 'result',
          ok: false,
          error: { message: 'test runner timed out' },
        });
        const pid = Number(await readFile(pidFile, 'utf8'));
        // Process termination and reaping are OS operations, so poll the actual process.
        await contextExpect.poll(() => alive(pid), { interval: 50, timeout: 5_000 }).toBe(false);
      } finally {
        clearTimeout(guard);
      }
    },
  );

  test('refuses a selected row that differs from the complete snapshot', async ({ dir }) => {
    const inconsistent = request(dir);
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

  test('refuses concurrency before starting the runner', async ({ dir }) => {
    const output = await start('concurrency', workspace('node-test'), request(dir)).completion;
    expect(output.lines.at(-1)).toMatchObject({
      type: 'result',
      ok: false,
      error: { message: 'runOptions.concurrency is not available with test' },
    });
    expect(events(output)).toEqual([]);
  });

  test('takes null run options as absent through the test runner draft', async ({ dir }) => {
    const output = await start(
      'concurrency',
      workspace('node-test'),
      request(dir, { prompt: 'draft', nullOptions: true }),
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

  test('refuses an invalid run limit before it starts the runner', async ({ dir }) => {
    const output = await start(
      'node',
      workspace('node-test'),
      request(dir, { prompt: 'draft', mode: 'bad-limit' }),
    ).completion;
    // The child does not announce an invalid limit, and it starts no runner.
    expect(output.lines.some((line) => line.type === 'timeout')).toBe(false);
    expect(output.lines.at(-1)).toMatchObject({
      type: 'result',
      ok: false,
      error: {
        name: 'TypeError',
        message: expect.stringMatching(/^runOptions\.runTimeoutMs.*got 0$/),
      },
    });
    expect(events(output)).toEqual([]);
  });

  test.for([
    ['line-limit', 'test runner event line exceeds 2 MiB'],
    ['event-limit', 'test runner events exceed 16 MiB'],
  ])('enforces the %s cap while tailing a real runner', async ([mode, message], { dir }) => {
    const output = await start(
      'node',
      workspace('node-test'),
      request(dir, { prompt: 'draft', mode }),
    ).completion;
    expect(output.lines.at(-1)).toMatchObject({
      type: 'result',
      ok: false,
      error: { message },
    });
  });

  test('discovers read-only cases and policy from the first run without a case source', async ({
    dir,
  }) => {
    const cwd = workspace('node-test');
    const loaded = await start('discover', cwd, { protocol: 1, action: 'load' }).completion;
    expect(loaded.lines[0]).toMatchObject({
      type: 'result',
      ok: true,
      value: { cases: [], casesFromRun: true, casesEditable: false, policy: null },
    });
    const discovery = { ...request(dir), cases: [], casesFromRun: true as const };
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

  test(
    'forwards live events, then stops a genuinely hung runner',
    alone,
    async ({ dir, expect: contextExpect }) => {
      const running = start(
        'node',
        workspace('node-test'),
        request(dir, { prompt: 'draft', mode: 'hang' }),
      );
      const [, pid] = await Promise.all([running.live, running.ready]);
      expect(alive(pid)).toBe(true);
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
        await contextExpect.poll(() => alive(pid), { interval: 50, timeout: 5000 }).toBe(false);
      } finally {
        try {
          globalThis.process.kill(pid);
        } catch {
          // Already stopped.
        }
      }
    },
  );

  test.for(runners)(
    'an ordinary $name test records in eval-results without Studio',
    async ({ name, cwd }, { dir }) => {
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
