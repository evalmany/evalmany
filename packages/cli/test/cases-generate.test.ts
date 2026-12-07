import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import type { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { readYamlCases } from '@trialkit/cases/yaml';
import { readCases } from '@trialkit/core/node';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { main } from '../src/cli.js';

const yamlPeer = vi.hoisted(() => ({ installed: true }));

vi.mock('../../cases/src/parser.cjs', async () => {
  const runtime = await vi.importActual<{ createRequire: typeof createRequire }>('node:module');
  const require = runtime.createRequire(import.meta.url);
  return {
    requireFromModule(name: string) {
      if (name === 'yaml' && !yamlPeer.installed)
        throw Object.assign(new Error("Cannot find module 'yaml'"), { code: 'MODULE_NOT_FOUND' });
      return require(name);
    },
  };
});

type Draft = { input: string; expected?: string };
const fixture = JSON.parse(
  await readFile(
    new URL('../../../spec/fixtures/cli/cases-generate.json', import.meta.url),
    'utf8',
  ),
) as {
  documents: Record<string, string>;
  sentText: string[];
  existing: { id: string; input: string; expected: string };
  reply: { cases: { input: string; expected: string | null }[] };
  draft: Draft[];
  invalidOptions: {
    name: string;
    source?: string;
    args: string[];
    message: string;
    hidden?: string;
  }[];
  credential: string;
  credentialReplies: {
    name: string;
    status?: number;
    error?: { message: string };
    model?: string;
    cases?: unknown[];
    credential?: string;
    detail?: string;
    hidden?: string;
    message: string;
  }[];
};
const baseUrl = 'http://127.0.0.1:1/v1';
const key = 'generation-test-key';
const customKey = 'generation-custom-test-key';
let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'trialkit-cli-generate-'));
  vi.stubEnv('OPENAI_API_KEY', key);
  vi.stubEnv('TRIALKIT_GENERATE_TEST_KEY', customKey);
  vi.stubEnv('TRIALKIT_MISSING_GENERATE_KEY', undefined);
  vi.stubEnv('constructor', undefined);
});

afterEach(async () => {
  yamlPeer.installed = true;
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  await rm(dir, { recursive: true, force: true });
});

function fakeModel(
  reply: unknown = fixture.reply,
  { model = 'drafter-1', status = 200 }: { model?: string; status?: number } = {},
) {
  const body =
    status === 200
      ? { model, choices: [{ message: { content: JSON.stringify(reply) }, finish_reason: 'stop' }] }
      : reply;
  const fetch = vi.fn<typeof globalThis.fetch>(async () => Response.json(body, { status }));
  vi.stubGlobal('fetch', fetch);
  return fetch;
}

async function invoke(args: string[]) {
  let stdout = '';
  let stderr = '';
  const code = await main(['cases', 'generate', ...args], {
    stdout: (text) => {
      stdout += text;
    },
    stderr: (text) => {
      stderr += text;
    },
  });
  return { code, stdout, stderr };
}

it.each(['jsonl', 'yaml'])('writes filtered %s cases using redacted documents', async (format) => {
  const fetch = fakeModel();
  vi.stubEnv('OPENAI_API_KEY', undefined);
  for (const [name, text] of Object.entries(fixture.documents).reverse()) {
    const file = join(dir, name);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, text);
  }
  const redact = join(dir, 'redact.mjs');
  const existing = join(dir, 'existing.jsonl');
  const out = join(dir, `draft.${format}`);
  await writeFile(redact, 'export default (text) => text.replace("PRIVATE_ ", "");\n');
  await writeFile(existing, `${JSON.stringify(fixture.existing)}\n`);
  const result = await invoke([
    join(dir, 'source.data'),
    join(dir, 'folder'),
    '--base-url',
    baseUrl,
    '--model',
    'drafter',
    '--api-key-env',
    'TRIALKIT_GENERATE_TEST_KEY',
    '--out',
    out,
    '--redact',
    redact,
    '--existing',
    existing,
  ]);
  expect(result).toEqual({ code: 0, stdout: expect.stringContaining('wrote 3 cases'), stderr: '' });
  expect(fetch).toHaveBeenCalledTimes(1);
  const [url, request] = fetch.mock.calls[0] ?? [];
  expect(url).toBe(`${baseUrl}/chat/completions`);
  expect(new Headers(request?.headers).get('authorization')).toBe(`Bearer ${customKey}`);
  const body = JSON.parse(String(request?.body)) as {
    model: string;
    messages: { content: string }[];
  };
  expect(body.model).toBe('drafter');
  const prompt = body.messages[1]?.content ?? '';
  expect(prompt).toContain('Number of cases: 5');
  expect(prompt).not.toContain('PRIVATE_');
  expect(JSON.parse(prompt.split('<source>\n')[1]?.split('\n</source>')[0] ?? '')).toEqual({
    documents: fixture.sentText.map((text, index) => ({ id: `source-${index + 1}`, text })),
  });
  const rows = format === 'yaml' ? await readYamlCases(out) : readCases(out);
  expect(
    rows.map(({ input, expected }) => ({ input, ...(expected !== undefined && { expected }) })),
  ).toEqual(fixture.draft);
  expect(await readFile(existing, 'utf8')).toBe(`${JSON.stringify(fixture.existing)}\n`);
});

it('refuses a missing key, unsafe output and invalid options before calling the model', async () => {
  const fetch = fakeModel();
  const source = join(dir, 'missing.txt');
  const out = join(dir, 'draft.jsonl');
  const args = [source, '--base-url', baseUrl, '--model', 'drafter', '--out', out];
  for (const [extra, message] of [
    [[], '--no-redact'],
    [['--no-redact', '--count=101'], '--count'],
    [['--no-redact', '--base-url=ftp://invalid'], '--base-url'],
    [
      ['--no-redact', '--api-key-env', 'TRIALKIT_MISSING_GENERATE_KEY'],
      'TRIALKIT_MISSING_GENERATE_KEY',
    ],
  ] as const) {
    const result = await invoke([...args, ...extra]);
    expect(result.code).toBe(2);
    expect(result.stderr).toContain(message);
  }
  vi.stubEnv('OPENAI_API_KEY', '  ');
  const blank = await invoke([...args, '--no-redact']);
  expect(blank.code).toBe(2);
  expect(blank.stderr).toContain('OPENAI_API_KEY');
  expect(blank.stderr).toContain('--api-key-env');
  vi.stubEnv('OPENAI_API_KEY', key);
  await writeFile(source, 'Shareable source');
  await writeFile(out, 'keep');
  const blocked = await invoke([...args, '--no-redact']);
  expect(blocked.code).toBe(1);
  expect(blocked.stderr).toContain('already exists');
  expect(await readFile(out, 'utf8')).toBe('keep');
  expect(fetch).not.toHaveBeenCalled();
});

it('does not print text from a failing redactor or send it to the model', async () => {
  const fetch = fakeModel();
  const source = join(dir, 'source.txt');
  const out = join(dir, 'draft.jsonl');
  const redact = join(dir, 'redact.mjs');
  await writeFile(source, 'PRIVATE_TEXT');
  await writeFile(redact, 'export default (text) => { throw new Error(text); };\n');
  const result = await invoke([
    source,
    '--base-url',
    baseUrl,
    '--model',
    'drafter',
    '--out',
    out,
    '--redact',
    redact,
  ]);
  expect(result.code).toBe(1);
  expect(result.stderr).toContain('--redact');
  expect(result.stderr).not.toContain('PRIVATE_TEXT');
  expect(fetch).not.toHaveBeenCalled();
  await expect(readFile(out)).rejects.toThrow(/ENOENT/);
});

it.each([
  [{ cases: [fixture.reply.cases[0]] }, 'no new case'],
  [{ cases: [] }, 'case generation'],
])('leaves no draft on an empty result or an invalid reply: %j', async (reply, message) => {
  const fetch = fakeModel(reply);
  const source = join(dir, 'source.txt');
  const existing = join(dir, 'existing.jsonl');
  const out = join(dir, 'draft.jsonl');
  await writeFile(source, 'Orders ship on Mondays.');
  await writeFile(existing, `${JSON.stringify(fixture.existing)}\n`);
  const result = await invoke([
    source,
    '--base-url',
    baseUrl,
    '--model',
    'drafter',
    '--out',
    out,
    '--no-redact',
    '--count',
    '1',
    '--existing',
    existing,
  ]);
  expect(result.code).toBe(1);
  expect(result.stderr).toContain(message);
  expect(fetch).toHaveBeenCalledTimes(1);
  await expect(readFile(out)).rejects.toThrow(/ENOENT/);
});

it.each(fixture.invalidOptions)('refuses $name before making a request', async (row) => {
  const fetch = fakeModel();
  const source = join(dir, 'source.txt');
  const out = join(dir, 'draft.jsonl');
  await writeFile(source, 'Shareable source.');
  const cwd = process.cwd();
  try {
    process.chdir(dir);
    const result = await invoke([
      row.source ?? source,
      '--base-url',
      baseUrl,
      '--model',
      'drafter',
      '--out',
      out,
      '--no-redact',
      ...row.args,
    ]);
    expect(result.code).toBe(2);
    expect(result.stderr).toContain(row.message);
    if (row.hidden !== undefined) expect(result.stderr).not.toContain(row.hidden);
  } finally {
    process.chdir(cwd);
  }
  expect(fetch).not.toHaveBeenCalled();
  await expect(readFile(out)).rejects.toThrow(/ENOENT/);
});

it.each(fixture.credentialReplies)('keeps the key out of $name', async (row) => {
  const credential = row.credential ?? fixture.credential;
  vi.stubEnv('TRIALKIT_GENERATE_TEST_KEY', credential);
  const fetch = fakeModel(row.error ? { error: row.error } : { cases: row.cases }, {
    ...(row.status === undefined ? {} : { status: row.status }),
    ...(row.model === undefined ? {} : { model: row.model }),
  });
  const source = join(dir, 'source.txt');
  const out = join(dir, 'draft.jsonl');
  await writeFile(source, 'Shareable source.');
  const result = await invoke([
    source,
    '--base-url',
    baseUrl,
    '--model',
    'drafter',
    '--api-key-env',
    'TRIALKIT_GENERATE_TEST_KEY',
    '--out',
    out,
    '--no-redact',
    '--count',
    '1',
  ]);
  expect(result.code).toBe(1);
  expect(result.stdout).toBe('');
  expect(result.stderr).toContain(row.message);
  expect(result.stderr).not.toContain(credential);
  expect(result.stderr).not.toContain(JSON.stringify(credential).slice(1, -1));
  if (row.hidden !== undefined) expect(result.stderr).not.toContain(row.hidden);
  if (row.detail !== undefined) expect(result.stderr).toContain(row.detail);
  expect(fetch).toHaveBeenCalledTimes(1);
  await expect(readFile(out)).rejects.toThrow(/ENOENT/);
});

it('requires the YAML peer before loading the redactor or calling the provider', async () => {
  yamlPeer.installed = false;
  const fetch = fakeModel({ cases: [{ input: 'Parking?', expected: 'Free' }] });
  const source = join(dir, 'source.txt');
  const out = join(dir, 'draft.yml');
  const redact = join(dir, 'redact.mjs');
  await writeFile(source, 'Shareable source.');
  await writeFile(redact, 'throw new Error("redactor was loaded");\n');
  const result = await invoke([
    source,
    '--base-url',
    baseUrl,
    '--model',
    'drafter',
    '--out',
    out,
    '--count',
    '1',
    '--redact',
    redact,
  ]);
  expect(result.code).toBe(2);
  expect(result.stderr).toContain('npm i yaml');
  expect(fetch).not.toHaveBeenCalled();
  await expect(readFile(out)).rejects.toThrow(/ENOENT/);
});
