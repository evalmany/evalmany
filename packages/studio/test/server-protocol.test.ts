import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { casesFromRows, runEval, type TrialkitEvent } from '@trialkit/core';
import { afterEach, expect, it, vi } from 'vitest';
import type { ChildLine, StudioRequest } from '../src/protocol.js';
import { type StudioServer, startStudio } from '../src/server/server.js';
import { spawnAction } from '../src/server/spawn.js';
import { removeFolder, studioHarness } from './harness.js';
import { fragment } from './page-fixtures.js';

const child = vi.hoisted(() => ({ value: {} as unknown }));
vi.mock('../src/server/spawn.js', () => ({
  spawnAction: vi.fn(() => ({
    lines: {
      async *[Symbol.asyncIterator]() {
        yield { type: 'result', ok: true, value: child.value };
      },
    },
    abort() {},
    done: Promise.resolve({ code: 0, stderr: '' }),
  })),
}));

let studio: StudioServer | undefined;
afterEach(async () => {
  await studio?.close();
  studio = undefined;
  vi.mocked(spawnAction).mockReset();
});

it.each([
  { cases: 'not rows' },
  { policy: { trials: 0, verdict: 'all', earlyStop: true, errorRetries: 0 } },
  { scorers: [42] },
  { casesEditable: 'true' },
  { unexpected: true },
])('rejects malformed child load results before rendering', async (change) => {
  child.value = {
    evalName: 'example',
    config: {},
    cases: [{ id: 'a', input: 'one' }],
    casesEditable: true,
    policy: { trials: 1, verdict: 'all', earlyStop: true, errorRetries: 0 },
    scorers: [],
    ...change,
  };
  studio = await startStudio('unused');
  let page = '';
  // The server is already listening. The wait below is only for the rendered page.
  await vi.waitFor(
    async () => {
      const response = await fetch(`${studio?.address}/workspace`, {
        headers: { 'X-Studio-Token': studio?.token ?? '' },
      });
      expect(response.status).toBe(200);
      page = await response.text();
      expect(page).toContain('invalid child load result');
    },
    { interval: 50, timeout: 60_000 },
  );
  expect(page).not.toContain('name="case.0.id"');
});

it('accepts the form of a large structured store that loaded successfully', async () => {
  const cases = Array.from({ length: 3_000 }, (_, index) => ({
    id: `case-${index}`,
    input: { text: ','.repeat(400) },
  }));
  child.value = {
    evalName: 'large',
    config: { prompt: 'saved' },
    cases,
    casesEditable: true,
    policy: { trials: 1, verdict: 'all', earlyStop: true, errorRetries: 0 },
    scorers: [],
  };
  studio = await startStudio('unused');
  let page = '';
  // The server is already listening. The wait below is only for the rendered page.
  await vi.waitFor(
    async () => {
      const response = await fetch(`${studio?.address}/workspace`, {
        headers: { 'X-Studio-Token': studio?.token ?? '' },
      });
      page = await response.text();
      expect(page).toContain('name="case.2999.id"');
    },
    { interval: 50, timeout: 60_000 },
  );
  const form = new URLSearchParams({ 'config.0': 'candidate', trials: '1' });
  const version = /name="version" value="([^"]+)"/.exec(page)?.[1];
  if (version) form.set('version', version);
  for (const [index, row] of cases.entries()) {
    form.set(`case.${index}.id`, row.id);
    form.set(`case.${index}.input`, JSON.stringify(row.input, null, 2));
    form.set(`case.${index}.expected`, '');
    form.set(`case.${index}.tags`, '');
    form.append('selected', String(index));
  }
  expect(Buffer.byteLength(form.toString())).toBeGreaterThan(2 * 1024 * 1024);
  const response = await fetch(`${studio.address}/draft`, {
    method: 'POST',
    headers: {
      'X-Studio-Token': studio.token,
      Origin: studio.address,
      'Sec-Fetch-Site': 'same-origin',
    },
    body: form,
  });
  expect(response.status).toBe(200);
});

it.each([false, true])('checks the real edited rows after a raw load (edit=%s)', async (edit) => {
  const cwd = process.cwd();
  const folder = await mkdtemp(join(tmpdir(), 'trialkit-studio-ingress-'));
  const saved = {
    evalName: 'example',
    config: { prompt: 'saved' },
    cases: [
      { id: 'a', input: 'one' },
      {
        id: 'b',
        input: 'two',
        expected: null,
        tags: null,
        metadata: null,
        skip: null,
        xfail: null,
      },
    ],
    casesEditable: true,
    policy: { trials: 1, verdict: 'all', earlyStop: true, errorRetries: 0 },
    scorers: [],
  };
  const writes: StudioRequest[] = [];
  async function* lines(request: StudioRequest): AsyncIterable<ChildLine> {
    if (request.action === 'load') {
      yield { type: 'result', ok: true, value: saved };
      return;
    }
    if (request.action === 'save') {
      writes.push(request);
      yield { type: 'result', ok: true, value: { saved: true } };
      return;
    }
    expect(request.cases).toEqual([{ id: 'a', input: 'one' }]);
    const events: TrialkitEvent[] = [];
    const { runId } = await runEval(
      {
        name: 'example',
        dataset: { cases: casesFromRows(request.cases, { source: 'test request' }) },
        task: (input) => input,
        scorers: [{ name: 'exact', version: '1', score: () => ({ value: 1, pass: true }) }],
      },
      { config: request.config, reporters: [{ onEvent: (event) => void events.push(event) }] },
    );
    const file = join(request.dir, `${runId}.jsonl`);
    await mkdir(request.dir, { recursive: true });
    await writeFile(file, `${events.map((event) => JSON.stringify(event)).join('\n')}\n`);
    for (const event of events) yield { type: 'event', event };
    yield { type: 'result', ok: true, value: { runId, file } };
  }
  vi.mocked(spawnAction).mockImplementation((_file, request) => ({
    lines: lines(request),
    abort() {},
    done: Promise.resolve({ code: 0, stderr: '' }),
  }));
  try {
    process.chdir(folder);
    const current = await startStudio('unused');
    studio = current;
    const { finish, get, postText, until } = studioHarness(() => current);
    expect(await current.initialLoad).toBeUndefined();
    const form = new URLSearchParams({
      'config.0': 'candidate',
      'case.0.id': 'a',
      'case.0.input': 'one',
      'case.0.expected': '',
      'case.0.tags': '',
      'case.1.id': 'b',
      'case.1.input': edit ? 'edited' : 'two',
      'case.1.expected': '',
      'case.1.tags': '',
      selected: '0',
      trials: '1',
    });
    await postText('/run', form);
    expect(await finish()).toContain('Run completed.');
    const page = await get('/workspace');
    const document = fragment(page);
    const badge = document.querySelector('#case-badge-1');
    const save = document.querySelector<HTMLButtonElement>('button[hx-post="/save"]');
    expect(badge?.textContent).toBe(edit ? 'edited' : '');
    expect(page.includes('Run changed cases before saving: b')).toBe(edit);
    expect(save?.disabled).toBe(edit);
    await postText('/save', form);
    if (edit) expect(writes).toEqual([]);
    else {
      await until('/workspace', 'Saved.');
      expect(writes).toEqual([
        {
          protocol: 1,
          action: 'save',
          target: 'config',
          next: { prompt: 'candidate' },
          loaded: { prompt: 'saved' },
        },
      ]);
    }
  } finally {
    await studio?.close();
    studio = undefined;
    process.chdir(cwd);
    await removeFolder(folder);
  }
});
