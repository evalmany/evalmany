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

// Each runner has a hang guard. The enclosing test also needs time for project setup
// and cleanup; none of these limits is a speed requirement.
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

function assertPassingRun(root: string, prefix: string): void {
  const dir = join(root, 'eval-results');
  const paths = readdirSync(dir).filter((name) => name.endsWith('.jsonl'));
  expect(paths).toHaveLength(1);
  const events = readFileSync(join(dir, paths[0] ?? ''), 'utf8')
    .trim()
    .split(/\r?\n/)
    .map((line) => JSON.parse(line));
  const label = events.find((event) => event.type === 'RunStarted').labels.model;
  expect(label).toMatch(new RegExp(`^${prefix}(openrouter|gateway):`));
  expect(events).toContainEqual(
    expect.objectContaining({
      type: 'CaseCompleted',
      caseId: 'routes-billing',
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
    const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'evalmany-init-replay-')));
    folders.push(root);
    const repo = fileURLToPath(new URL('../../../', import.meta.url));
    const modules = [
      ['@evalmany/core', 'packages/core'],
      ['@evalmany/node-test', 'packages/node-test'],
      ['@evalmany/replay', 'packages/replay'],
      ['@evalmany/judge', 'packages/judge'],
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
      `import { appendFileSync } from 'node:fs';\nglobalThis.fetch = async () => {\n  if (!['1', 'auto'].includes(process.env.EVALMANY_RECORD)) throw new Error('network access is forbidden');\n  appendFileSync('fetch.log', 'called\\n');\n  return Response.json(${JSON.stringify(response(model))});\n};\n`,
    );
    const args = [
      '--import',
      pathToFileURL(preload).href,
      '--test',
      `evals/example.eval.test.${extension}`,
    ];
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      EVALMANY_RECORD: '1',
      OPENROUTER_API_KEY: 'test-only',
      AI_GATEWAY_API_KEY: 'test-only',
    };
    function run(prefix: string, calls: number) {
      const result = spawnSync(process.execPath, args, {
        cwd: root,
        env,
        encoding: 'utf8',
        timeout: RUNNER_TIMEOUT_MS,
        killSignal: 'SIGKILL',
      });
      expect(result.status, `${result.error ?? ''}${result.stderr}${result.stdout}`).toBe(0);
      assertPassingRun(root, prefix);
      expect(readFileSync(join(root, 'fetch.log'), 'utf8')).toBe('called\n'.repeat(calls));
      rmSync(join(root, 'eval-results'), { recursive: true, force: true });
    }
    run('', 3);
    const cassettePath = join(root, 'evals/cassette.json');
    const cassetteText = readFileSync(cassettePath, 'utf8');
    const cassette = JSON.parse(cassetteText);
    expect(cassette.version).toBe(1);
    expect(cassette.entries.length).toBeGreaterThan(0);
    expect(cassetteText).not.toContain('test-only');
    cassette.entries[0].responses.pop();
    writeFileSync(cassettePath, JSON.stringify(cassette));
    env['EVALMANY_RECORD'] = 'auto';
    run('auto:', 4);
    env['EVALMANY_RECORD'] = '1';
    run('', 7);
    expect(readFileSync(cassettePath, 'utf8')).toBe(cassetteText);
    delete env['EVALMANY_RECORD'];
    run('replay:', 7);
    expect(readFileSync(cassettePath, 'utf8')).toBe(cassetteText);
  },
  // Four runners plus setup and cleanup.
  4 * RUNNER_TIMEOUT_MS + 120_000,
);
