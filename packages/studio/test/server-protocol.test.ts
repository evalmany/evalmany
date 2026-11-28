import { afterEach, expect, it, vi } from 'vitest';
import { type StudioServer, startStudio } from '../src/server/server.js';

const child = vi.hoisted(() => ({ value: {} as unknown }));
vi.mock('../src/server/spawn.js', () => ({
  spawnAction: () => ({
    lines: {
      async *[Symbol.asyncIterator]() {
        yield { type: 'result', ok: true, value: child.value };
      },
    },
    abort() {},
    done: Promise.resolve({ code: 0, stderr: '' }),
  }),
}));

let studio: StudioServer | undefined;
afterEach(async () => {
  await studio?.close();
  studio = undefined;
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
