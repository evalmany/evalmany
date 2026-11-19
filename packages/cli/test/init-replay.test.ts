import { spawnSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, expect, it } from 'vitest';
import { main } from '../src/cli.js';

const folders: string[] = [];
afterEach(() => {
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});

// `spawnSync` blocks the worker, so Vitest's test timer cannot fire while a runner runs. The
// `timeout` of each spawn is what stops a hung runner (it kills the process and the test fails with
// ETIMEDOUT). A test spawns two runners, so two timeouts fit under the 180 s test limit, which is
// the outer net for everything else. All are far above the 0.3-2 s of a runner on an idle machine
// and far below a hang: they are not bounds on speed.
const RUNNER_TIMEOUT_MS = 80_000;
function response(model: string): object {
  if (model === 'openai') {
    return {
      id: 'chatcmpl-test',
      object: 'chat.completion',
      created: 0,
      model: 'test-model',
      choices: [
        { index: 0, finish_reason: 'stop', message: { role: 'assistant', content: 'billing' } },
      ],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
    };
  }
  return {
    content: [{ type: 'text', text: 'billing' }],
    finishReason: { unified: 'stop', raw: 'stop' },
    usage: { inputTokens: { total: 1, noCache: 1 }, outputTokens: { total: 1, text: 1 } },
    warnings: [],
  };
}

function assertPassingRun(root: string): void {
  const dir = join(root, 'eval-results');
  const paths = readdirSync(dir).filter((name) => name.endsWith('.jsonl'));
  expect(paths).toHaveLength(1);
  const events = readFileSync(join(dir, paths[0] ?? ''), 'utf8')
    .trim()
    .split(/\r?\n/)
    .map((line) => JSON.parse(line));
  expect(events).toContainEqual(
    expect.objectContaining({
      type: 'CaseCompleted',
      caseId: 'double-charge',
      outcome: 'pass',
      passes: 3,
    }),
  );
  expect(events).toContainEqual(
    expect.objectContaining({
      type: 'RunCompleted',
      summary: expect.objectContaining({ ok: true }),
    }),
  );
}

it.each([
  ['openai', 'mjs'],
  ['openai', 'cjs'],
  ['ai-sdk', 'mjs'],
  ['ai-sdk', 'cjs'],
])(
  'records and replays the generated %s %s eval without network access',
  async (model, extension) => {
    const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'trialkit-init-replay-')));
    folders.push(root);
    const repo = fileURLToPath(new URL('../../../', import.meta.url));
    const modules = [
      ['@trialkit/core', 'packages/core'],
      ['@trialkit/node-test', 'packages/node-test'],
      ['@trialkit/replay', 'packages/replay'],
      ['@trialkit/judge', 'packages/judge'],
      ['openai', 'packages/judge/node_modules/openai'],
      ['ai', 'packages/judge/node_modules/ai'],
    ];
    for (const [name, source] of modules) {
      const destination = join(root, 'node_modules', name ?? '');
      mkdirSync(dirname(destination), { recursive: true });
      symlinkSync(join(repo, source ?? ''), destination, 'junction');
    }
    writeFileSync(
      join(root, 'package.json'),
      JSON.stringify({ private: true, type: extension === 'mjs' ? 'module' : 'commonjs' }),
    );
    if (extension === 'cjs') writeFileSync(join(root, 'existing.test.cjs'), '');
    let error = '';
    const code = await main(
      ['init', '--dir', root, '--runner', 'node-test', '--model', model, '--ci', 'none', '--yes'],
      {
        stdout: () => undefined,
        stderr: (text) => {
          error += text;
        },
      },
    );
    expect({ code, error }).toEqual({ code: 0, error: '' });
    const preload = join(root, 'fake-fetch.mjs');
    writeFileSync(
      preload,
      `import { appendFileSync } from 'node:fs';\nglobalThis.fetch = async () => {\n  if (process.env.TRIALKIT_RECORD !== '1') throw new Error('network access is forbidden');\n  appendFileSync('fetch.log', 'called\\n');\n  return Response.json(${JSON.stringify(response(model))});\n};\n`,
    );
    const args = [
      '--import',
      pathToFileURL(preload).href,
      '--test',
      `evals/example.eval.test.${extension}`,
    ];
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      TRIALKIT_RECORD: '1',
      OPENROUTER_API_KEY: 'test-only',
      AI_GATEWAY_API_KEY: 'test-only',
    };
    const recorded = spawnSync(process.execPath, args, {
      cwd: root,
      env,
      encoding: 'utf8',
      timeout: RUNNER_TIMEOUT_MS,
      killSignal: 'SIGKILL',
    });
    expect(recorded.status, `${recorded.error ?? ''}${recorded.stderr}${recorded.stdout}`).toBe(0);
    assertPassingRun(root);
    const cassettePath = join(root, 'evals/cassette.json');
    const cassetteText = readFileSync(cassettePath, 'utf8');
    const cassette = JSON.parse(cassetteText);
    expect(cassette.version).toBe(1);
    expect(cassette.entries.length).toBeGreaterThan(0);
    expect(cassetteText).not.toContain('test-only');
    const fetchLog = readFileSync(join(root, 'fetch.log'), 'utf8');
    expect(fetchLog).toContain('called');
    rmSync(join(root, 'eval-results'), { recursive: true, force: true });
    delete env['TRIALKIT_RECORD'];
    delete env['OPENROUTER_API_KEY'];
    delete env['AI_GATEWAY_API_KEY'];
    const replayed = spawnSync(process.execPath, args, {
      cwd: root,
      env,
      encoding: 'utf8',
      timeout: RUNNER_TIMEOUT_MS,
      killSignal: 'SIGKILL',
    });
    expect(replayed.status, `${replayed.error ?? ''}${replayed.stderr}${replayed.stdout}`).toBe(0);
    assertPassingRun(root);
    expect(readFileSync(cassettePath, 'utf8')).toBe(cassetteText);
    expect(readFileSync(join(root, 'fetch.log'), 'utf8')).toBe(fetchLog);
  },
  // The outer net, above the two spawn timeouts: see RUNNER_TIMEOUT_MS.
  180_000,
);
