import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { type StudioServer, startStudio } from '../src/server/server.js';
import { poll, removeFolder, studioHarness } from './harness.js';

const loader = new URL('./fixtures/loader.mjs', import.meta.url).href;
const fixture = fileURLToPath(new URL('./fixtures/editable.studio.ts', import.meta.url));
const STORE_ENV = 'TRIALKIT_STUDIO_TEST_STORE';
let folder: string;
let originalCwd: string;
let originalStore: string | undefined;
let studio: StudioServer;
let closed: boolean;

beforeEach(async () => {
  closed = false;
  originalCwd = process.cwd();
  originalStore = process.env[STORE_ENV];
  folder = await mkdtemp(join(tmpdir(), 'trialkit-studio-e2e-'));
  await writeFile(
    join(folder, 'store.json'),
    JSON.stringify({ config: { prompt: 'saved' }, cases: [{ id: 'a', input: 'one' }] }),
  );
  process.env[STORE_ENV] = join(folder, 'store.json');
  process.execArgv.push('--import', loader);
  process.chdir(folder);
  studio = await startStudio(fixture);
});

afterEach(async () => {
  if (!closed) await studio.close();
  process.chdir(originalCwd);
  process.execArgv.splice(-2);
  if (originalStore === undefined) delete process.env[STORE_ENV];
  else process.env[STORE_ENV] = originalStore;
  await removeFolder(folder);
});

function auth(): Record<string, string> {
  return { 'X-Studio-Token': studio.token };
}

const { get, postText: post, until, finish: runFinished } = studioHarness(() => studio);

async function saveDraft(body: URLSearchParams): Promise<string> {
  await post('/save', body);
  return poll(
    () => get('/workspace'),
    (value) => !value.includes('hx-trigger="every 1s"'),
  );
}

function draft(input: string): URLSearchParams {
  return new URLSearchParams({
    'config.0': 'candidate',
    'case.0.id': 'a',
    'case.0.input': input,
    'case.0.expected': '',
    'case.0.tags': '',
    selected: '0',
    trials: '1',
  });
}

it('loads, compares, opens a one-use report and saves config and cases', async () => {
  const first = await fetch(`${studio.address}/?token=${studio.token}`);
  expect(first.status).toBe(200);
  expect(await until('/workspace', 'name="config.0"')).toContain('saved');

  await post('/run-pair', draft('one'));
  const compared = await runFinished();
  expect(compared).toContain('Compared 1 of 1 cases');
  expect(compared).toContain('Gate passed.');
  expect(compared).toContain('candidate:one');
  expect(compared).toContain('token budget is not enforced');

  const link = await get('/report-link');
  const match = /href="(\/report\/[a-f0-9]{64})"/.exec(link);
  expect(match).not.toBeNull();
  const reportUrl = `${studio.address}${match?.[1]}`;
  const report = await fetch(reportUrl);
  expect(report.status).toBe(200);
  expect(report.headers.get('content-security-policy')).toContain("script-src 'self'");
  expect(report.headers.get('referrer-policy')).toBe('no-referrer');
  expect(report.headers.get('cache-control')).toBe('no-store');
  expect(await report.text()).toContain('candidate:one');
  const reused = await fetch(reportUrl);
  expect(reused.status).toBe(403);
  expect(reused.headers.get('cache-control')).toBe('no-store');
  expect((await fetch(`${studio.address}/report/${'a'.repeat(64)}`)).status).toBe(403);

  const unopened: string[] = [];
  for (let index = 0; index < 33; index++) {
    const fragment = await get('/report-link');
    const path = /href="(\/report\/[a-f0-9]{64})"/.exec(fragment)?.[1];
    if (!path) throw new Error('Report link missing');
    unopened.push(path);
  }
  expect((await fetch(`${studio.address}${unopened[0]}`)).status).toBe(403);
  expect((await fetch(`${studio.address}${unopened[1]}`)).status).toBe(200);
  expect((await fetch(`${studio.address}${unopened[32]}`)).status).toBe(200);

  const edited = await post('/draft', draft('changed'));
  expect(edited).toContain('Complete a run of your current changes before saving');
  expect(edited).toContain('changed');
  await post('/run-pair', draft('changed'));
  const partial = await runFinished();
  expect(partial).toContain('Compared 1 of 1 cases');
  expect(partial).toContain('No gate verdict');
  expect(partial).toContain('candidate:changed');
  const refused = await saveDraft(draft('different'));
  expect(refused).toContain('Complete a run of your current changes before saving');
  const beforeSave = JSON.parse(await readFile(join(folder, 'store.json'), 'utf8')) as {
    config: { prompt: string };
    cases: { input: string }[];
  };
  expect(beforeSave.config.prompt).toBe('saved');
  expect(beforeSave.cases[0]?.input).toBe('one');
  await saveDraft(draft('changed'));
  const store = JSON.parse(await readFile(join(folder, 'store.json'), 'utf8')) as {
    config: { prompt: string };
    configLoaded: { prompt: string };
    cases: { id: string; input: string }[];
    casesLoaded: { id: string; input: string }[];
    calls: number;
  };
  expect(store.config.prompt).toBe('candidate');
  expect(store.configLoaded.prompt).toBe('saved');
  expect(store.cases[0]?.input).toBe('changed');
  expect(store.casesLoaded[0]?.input).toBe('one');
  expect(store.calls).toBe(4);
});

it('keeps an edited comparison without a verdict after saving, until a new comparison', async () => {
  await until('/workspace', 'name="config.0"');
  const baseline = draft('one');
  baseline.set('config.0', 'saved');
  await post('/run', baseline);
  expect(await runFinished()).toContain('No comparison was asked for.');

  const edited = draft('one');
  edited.set('config.0', 'saved');
  edited.set('case.0.tags', '["changed"]');
  await post('/run-pair', edited);
  const comparison = await runFinished();
  expect(comparison).toContain('Compared 1 of 1 cases');
  expect(comparison).toContain('No gate verdict');

  const saved = await saveDraft(edited);
  expect(saved).toContain('No gate verdict');
  expect(saved).not.toContain('<p>Gate passed.</p>');

  await post('/run-pair', edited);
  const next = await runFinished();
  expect(next).toContain('<p>Gate passed.</p>');
  expect(next).not.toContain('No gate verdict');
});

it.each(['/run', '/run-pair'])(
  'refuses Save when every selected case skips with %s',
  async (path) => {
    await studio.close();
    const storePath = join(folder, 'store.json');
    await writeFile(
      storePath,
      JSON.stringify({
        config: { prompt: 'saved' },
        cases: [{ id: 'a', input: 'one', skip: 'disabled' }],
      }),
    );
    studio = await startStudio(fixture);
    await until('/workspace', 'name="config.0"');
    await post(path, draft('one'));
    const finished = await runFinished();
    expect(finished).toMatch(/run ran no case/i);
    const workspace = await get('/workspace');
    const document = JSDOM.fragment(workspace);
    expect(document.querySelector<HTMLButtonElement>('button[hx-post="/save"]')?.disabled).toBe(
      true,
    );
    await saveDraft(draft('one'));
    const saved = JSON.parse(await readFile(storePath, 'utf8')) as {
      config: { prompt: string };
      calls?: number;
    };
    expect(saved.config.prompt).toBe('saved');
    expect(saved.calls).toBeUndefined();
  },
);

it('runs only one child at a time and Stop aborts a hanging task', async () => {
  await studio.close();
  await writeFile(
    join(folder, 'store.json'),
    JSON.stringify({
      config: { prompt: 'saved', mode: 'hang' },
      cases: [{ id: 'a', input: 'one' }],
    }),
  );
  studio = await startStudio(fixture);
  const editor = await until('/workspace', 'name="config.1"');
  const modeField = /<label>mode<input[^>]*name="(config\.\d+)"/.exec(editor)?.[1];
  const promptField = /<label>prompt<input[^>]*name="(config\.\d+)"/.exec(editor)?.[1];
  if (!(modeField && promptField)) throw new Error('Config fields not found');
  const hanging = draft('one');
  hanging.set(modeField, 'hang');
  hanging.set(promptField, 'candidate');
  await post('/run', hanging);
  await poll(
    async () => {
      const grid = await get('/grid');
      if (grid.includes('class="error"')) throw new Error(grid);
      return JSON.parse(await readFile(join(folder, 'store.json'), 'utf8')) as { calls?: number };
    },
    (value) => value.calls === 1,
  );
  const concurrent = await fetch(`${studio.address}/run`, {
    method: 'POST',
    headers: { ...auth(), Origin: studio.address, 'Sec-Fetch-Site': 'same-origin' },
    body: hanging,
  });
  expect(concurrent.status).toBe(400);
  await post('/stop');
  const stopped = await runFinished();
  expect(stopped).toContain('Run stopped.');
  expect(stopped).toContain('Complete a run of your current changes before saving');
  const store = JSON.parse(await readFile(join(folder, 'store.json'), 'utf8')) as {
    calls?: number;
  };
  expect(store.calls).toBe(1);
});

it('shows a load child failure and retries without stopping the server', async () => {
  await studio.close();
  const store = join(folder, 'store.json');
  await writeFile(
    store,
    JSON.stringify({
      config: { prompt: 'saved', mode: 'throw-load' },
      cases: [{ id: 'a', input: 'one' }],
    }),
  );
  studio = await startStudio(fixture);
  const failed = await poll(
    () => get('/workspace'),
    (body) => body.includes('class="error"'),
  );
  expect(failed).toContain('load failed');
  expect(failed).toContain('Child exit code: 1');
  await writeFile(
    store,
    JSON.stringify({ config: { prompt: 'recovered' }, cases: [{ id: 'a', input: 'one' }] }),
  );
  await post('/load');
  expect(await until('/workspace', 'name="config.0"')).toContain('recovered');
});

it('keeps the no-comparison explanation when a single run fails before its first event', async () => {
  await studio.close();
  await writeFile(
    join(folder, 'store.json'),
    JSON.stringify({
      config: { prompt: 'saved', mode: 'normal' },
      cases: [{ id: 'a', input: 'one' }],
    }),
  );
  studio = await startStudio(fixture);
  await until('/workspace', 'name="config.1"');
  const failing = draft('one');
  failing.set('config.1', 'throw-eval');
  await post('/run', failing);
  const result = await runFinished();
  expect(result).toContain('eval failed');
  expect(result).toContain('No comparison was asked for.');
  expect(result).not.toContain('Run and compare runs your changes on the selected cases');
});

it('renders hostile task output inert in both the grid and standalone trial report', async () => {
  await until('/workspace', 'name="config.0"');
  const hostile = '<script>alert(1)</script>" hx-get="/steal" </textarea>';
  const input = draft('one');
  input.set('config.0', hostile);
  await post('/run', input);
  const grid = await runFinished();
  expect(grid).not.toContain('<script>alert(1)</script>');
  expect(grid).toContain('&lt;script&gt;');
  expect(grid).toContain('&lt;/textarea&gt;');
  const link = await get('/report-link');
  const reportPath = /href="(\/report\/[a-f0-9]{64})"/.exec(link)?.[1];
  if (!reportPath) throw new Error('Report link was not returned');
  const report = await fetch(`${studio.address}${reportPath}`);
  const body = await report.text();
  expect(report.status).toBe(200);
  expect(body).not.toContain('<script>alert(1)</script>');
  expect(body).not.toContain('" hx-get="/steal"');
  expect(body).toContain('&lt;script&gt;');
  expect(body).toContain('&lt;/textarea&gt;');
});

it('reloads the saved policy after a config save without losing the draft', async () => {
  await studio.close();
  await writeFile(
    join(folder, 'store.json'),
    JSON.stringify({ config: { prompt: 'saved', retries: 0 }, cases: [{ id: 'a', input: 'one' }] }),
  );
  studio = await startStudio(fixture);
  const editor = await until('/workspace', 'name="config.1"');
  expect(editor).toContain('At most 1 trial attempt if run with the loaded saved settings.');
  const promptField = /<label>prompt<input[^>]*name="(config\.\d+)"/.exec(editor)?.[1];
  const retriesField = /<label>retries<input[^>]*name="(config\.\d+)"/.exec(editor)?.[1];
  if (!(promptField && retriesField)) throw new Error('Config fields not found');
  const next = draft('one');
  next.set(promptField, 'candidate');
  next.set(retriesField, '2');
  await post('/run', next);
  expect(await runFinished()).toContain('No comparison was asked for.');
  const saved = await saveDraft(next);
  expect(saved).toContain('At most 3 trial attempts if run with the loaded saved settings.');
  expect(saved).toContain('value="candidate"');
  expect(saved).toContain('value="2"');
});

async function guardedDraft(): Promise<{ storePath: string; next: URLSearchParams }> {
  await studio.close();
  const storePath = join(folder, 'store.json');
  await writeFile(
    storePath,
    JSON.stringify({
      config: { prompt: 'saved', mode: 'guard-save' },
      cases: [{ id: 'a', input: 'one' }],
    }),
  );
  studio = await startStudio(fixture);
  await until('/workspace', 'name="config.1"');
  const next = draft('one');
  next.set('config.1', 'guard-save');
  await post('/run', next);
  expect(await runFinished()).toContain('No comparison was asked for.');
  return { storePath, next };
}

it('reloads a stale saved config after refusal, keeps the draft, and allows a reviewed retry', async () => {
  const { storePath, next } = await guardedDraft();

  const store = JSON.parse(await readFile(storePath, 'utf8')) as {
    config: { prompt: string; mode: string };
  };
  store.config.prompt = 'other writer';
  await writeFile(storePath, JSON.stringify(store));
  const refused = await saveDraft(next);
  expect(refused).toContain('config changed since it was loaded');
  expect(refused).toContain('value="candidate"');
  expect(refused).toContain('other writer');
  expect(refused).toContain('candidate');

  await saveDraft(next);
  const saved = JSON.parse(await readFile(storePath, 'utf8')) as {
    config: { prompt: string };
    configLoaded: { prompt: string };
  };
  expect(saved.config.prompt).toBe('candidate');
  expect(saved.configLoaded.prompt).toBe('other writer');
});

it('reports both errors and keeps the draft when a refused save cannot be reloaded', async () => {
  const { storePath, next } = await guardedDraft();
  const store = JSON.parse(await readFile(storePath, 'utf8')) as {
    config: { prompt: string; mode: string };
  };
  store.config.prompt = 'other writer';
  store.config.mode = 'throw-load';
  await writeFile(storePath, JSON.stringify(store));
  const refused = await saveDraft(next);
  expect(refused).toContain('config changed since it was loaded');
  expect(refused).toContain('Could not reload saved values');
  expect(refused).toContain('load failed');
  expect(refused).toContain('Trial attempts: unknown; the saved policy could not be reloaded.');
  expect(refused).toContain('value="candidate"');
});

it('reports an unknown call bound when a completed save cannot be reloaded', async () => {
  await studio.close();
  const storePath = join(folder, 'store.json');
  await writeFile(
    storePath,
    JSON.stringify({
      config: { prompt: 'saved', mode: 'normal' },
      cases: [{ id: 'a', input: 'one' }],
    }),
  );
  studio = await startStudio(fixture);
  const editor = await until('/workspace', 'name="config.1"');
  const modeField = /<label>mode<input[^>]*name="(config\.\d+)"/.exec(editor)?.[1];
  const promptField = /<label>prompt<input[^>]*name="(config\.\d+)"/.exec(editor)?.[1];
  if (!(modeField && promptField)) throw new Error('Config fields not found');
  const next = draft('one');
  next.set(modeField, 'throw-load');
  next.set(promptField, 'candidate');
  await post('/run', next);
  expect(await runFinished()).toContain('No comparison was asked for.');
  const response = await saveDraft(next);
  expect(response).toContain('Could not reload saved values');
  expect(response).toContain('Trial attempts: unknown; the saved policy could not be reloaded.');
  const store = JSON.parse(await readFile(storePath, 'utf8')) as { config: { mode: string } };
  expect(store.config.mode).toBe('throw-load');
});

it('aborts an active action before the server closes', async () => {
  await studio.close();
  await writeFile(
    join(folder, 'store.json'),
    JSON.stringify({
      config: { prompt: 'saved', mode: 'hang' },
      cases: [{ id: 'a', input: 'one' }],
    }),
  );
  studio = await startStudio(fixture);
  const editor = await until('/workspace', 'name="config.1"');
  const modeField = /<label>mode<input[^>]*name="(config\.\d+)"/.exec(editor)?.[1];
  const promptField = /<label>prompt<input[^>]*name="(config\.\d+)"/.exec(editor)?.[1];
  if (!(modeField && promptField)) throw new Error('Config fields not found');
  const next = draft('one');
  next.set(modeField, 'hang');
  next.set(promptField, 'candidate');
  await post('/run', next);
  await until('/grid', 'trial 1');
  await studio.close();
  closed = true;
  await expect(fetch(`${studio.address}/workspace`, { headers: auth() })).rejects.toThrow();
});
