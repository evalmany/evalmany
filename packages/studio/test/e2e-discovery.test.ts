import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { type StudioServer, startStudio } from '../src/server.js';

const fixture = fileURLToPath(new URL('./fixtures/test-form/discover.studio.ts', import.meta.url));
const loader = new URL('./fixtures/loader.mjs', import.meta.url).href;
let folder: string;
let originalCwd: string;
let studio: StudioServer;

beforeEach(async () => {
  originalCwd = process.cwd();
  folder = await mkdtemp(join(tmpdir(), 'trialkit-studio-discovery-'));
  process.execArgv.push('--import', loader);
  process.chdir(folder);
  studio = await startStudio(fixture);
});
afterEach(async () => {
  await studio.close();
  process.chdir(originalCwd);
  process.execArgv.splice(-2);
  await rm(folder, { recursive: true, force: true });
});
async function get(path: string): Promise<string> {
  const response = await fetch(`${studio.address}${path}`, {
    headers: { 'X-Studio-Token': studio.token },
  });
  expect(response.status).toBe(200);
  return response.text();
}
async function post(path: string, body?: URLSearchParams): Promise<string> {
  const response = await fetch(`${studio.address}${path}`, {
    method: 'POST',
    headers: {
      'X-Studio-Token': studio.token,
      Origin: studio.address,
      'Sec-Fetch-Site': 'same-origin',
    },
    ...(body ? { body } : {}),
  });
  expect(response.status).toBe(200);
  return response.text();
}
async function until(path: string, text: string): Promise<string> {
  while (true) {
    const body = await get(path);
    if (body.includes('class="error"')) throw new Error(body);
    if (body.includes(text) && (path !== '/workspace' || !body.includes('hx-trigger="every 1s"'))) {
      return body;
    }
  }
}

it('discovers read-only rows, keeps unselected inputs and reloads the last run policy', async () => {
  const loaded = await until('/workspace', 'name="config.0"');
  expect(loaded).toContain('Calls: unknown until the first run.');
  expect(loaded).not.toContain('name="selected"');
  const discovery = new URLSearchParams({ 'config.0': 'saved', trials: '1' });
  await post('/run', discovery);
  const grid = await until('/grid', 'Run completed.');
  expect(grid).toContain('name="selected"');
  expect(grid).toContain('two');
  const first = await get('/workspace');
  expect(first).toContain('one');
  expect(first).toContain('two');
  expect(first).toContain('unselected');
  expect(first).toContain('About 3 calls');
  const partial = new URLSearchParams({ 'config.0': 'saved', trials: '1', selected: '0' });
  await post('/run', partial);
  await until('/grid', 'Run completed.');
  const after = await get('/workspace');
  expect(after).toContain('one');
  expect(after).toContain('two');
  expect(after).toContain('unselected');
  await post('/load');
  await until('/workspace', 'Loaded.');
  const reloaded = await get('/workspace');
  expect(reloaded).toContain('one');
  expect(reloaded).toContain('two');
  expect(reloaded).toContain('unselected');
  expect(reloaded).toContain('About 1 call');
});

it('reuses a discovered test-file run for a selected case and restores the read-only selection', async () => {
  await until('/workspace', 'name="config.0"');
  await post('/run', new URLSearchParams({ 'config.0': 'saved', trials: '1' }));
  await until('/grid', 'Run completed.');
  const changed = new URLSearchParams({ 'config.0': 'candidate', trials: '1', selected: '0' });
  await post('/run-pair', changed);
  const result = await until('/grid', 'Comparison completed.');
  expect(result).toContain('Saved config: reused the run from');
  expect(result).toContain('saved:one');
  expect(result).toContain('candidate:one');
  expect(await readdir(join(folder, 'eval-studio'))).toHaveLength(2);

  changed.set('selected', '1');
  const reset = await post('/reset', changed);
  expect(reset).toContain('name="config.0" value="saved"');
  expect(reset).toMatch(/name="selected" value="0"[^>]*>/);
  expect(reset).not.toMatch(/name="selected" value="0"[^>]*\bchecked\b/);
  expect(reset).toMatch(/name="selected" value="1"[^>]*\bchecked\b/);
});

it('runs edited rows from a test-file case source and skips the unselected rows', async () => {
  await studio.close();
  const sourced = fileURLToPath(new URL('./fixtures/test-form/node.studio.ts', import.meta.url));
  studio = await startStudio(sourced);
  await until('/workspace', 'case.1.id');
  const body = new URLSearchParams({
    'config.0': 'draft',
    'case.0.id': 'a',
    'case.0.input': 'edited',
    'case.0.expected': 'edited',
    'case.0.tags': '',
    'case.1.id': 'b',
    'case.1.input': 'two',
    'case.1.expected': 'two',
    'case.1.tags': '',
    selected: '0',
    trials: '1',
  });
  await post('/run', body);
  const grid = await until('/grid', 'Run completed.');
  expect(grid).toContain('draft:edited');
  const dir = join(folder, 'eval-studio');
  const files = await readdir(dir);
  expect(files).toHaveLength(1);
  const filename = files[0];
  if (!filename) throw new Error('Missing recorded run');
  const events = (await readFile(join(dir, filename), 'utf8'))
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line) as unknown);
  expect(events).toContainEqual(
    expect.objectContaining({
      type: 'Attachment',
      caseId: 'a',
      name: 'run',
      value: { input: 'edited', output: 'draft:edited' },
    }),
  );
  expect(events).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ type: 'CaseCompleted', caseId: 'a', outcome: 'pass' }),
      expect.objectContaining({ type: 'CaseCompleted', caseId: 'b', outcome: 'skip' }),
      expect.objectContaining({ type: 'CaseCompleted', caseId: 'unselected', outcome: 'skip' }),
      expect.objectContaining({ type: 'RunCompleted' }),
    ]),
  );
});
