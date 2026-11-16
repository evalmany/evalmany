import { request as httpRequest } from 'node:http';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { type StudioServer, startStudio } from '../src/server/server.js';
import { studioHarness } from './harness.js';

vi.mock('../src/server/spawn.js', () => ({
  spawnAction: () => ({
    lines: {
      async *[Symbol.asyncIterator]() {
        yield {
          type: 'result',
          ok: true,
          value: {
            evalName: 'eval',
            config: {
              text: 'old',
              count: 2,
              flag: true,
              object: { a: 1 },
              list: [1],
              nothing: null,
              lf: 'first\nsecond',
              crlf: 'first\r\nsecond',
            },
            cases: [{ id: 'a', input: 'one' }],
            casesEditable: true,
            policy: { trials: 1, verdict: 'all', earlyStop: true, errorRetries: 1 },
            scorers: [],
          },
        };
      },
    },
    abort() {},
    done: Promise.resolve({ code: 0, stderr: '' }),
  }),
}));

let studio: StudioServer;
beforeEach(async () => {
  studio = await startStudio('unused');
  await until('/workspace', 'Loaded.');
});
afterEach(async () => {
  await studio.close();
});

function form(): URLSearchParams {
  return new URLSearchParams({
    'config.0': 'new',
    'config.1': '3.5',
    'config.3': '{"a":2}',
    'config.4': '[2,3]',
    'config.5': 'null',
    'config.6': 'first\r\nsecond',
    'config.7': 'first\r\nsecond',
    'case.0.id': 'a',
    'case.0.input': 'one',
    'case.0.expected': '',
    'case.0.tags': '',
    selected: '0',
    trials: '2',
  });
}

const { postText: post, until } = studioHarness(() => studio);

it('edits each config value type and refuses invalid drafts without discarding the input', async () => {
  const next = form();
  next.set('config.3', '<broken');
  const invalid = await post('/draft', next);
  expect(invalid).toContain('class="error"');
  const invalidWorkspace = await fetch(`${studio.address}/workspace`, {
    headers: { 'X-Studio-Token': studio.token },
  });
  expect(await invalidWorkspace.text()).toContain('&lt;broken');
  expect(invalid).toContain('Complete a run of your current changes before saving');
  const denied = await fetch(`${studio.address}/save`, {
    method: 'POST',
    headers: {
      'X-Studio-Token': studio.token,
      Origin: studio.address,
      'Sec-Fetch-Site': 'same-origin',
    },
  });
  expect(denied.status).toBe(400);

  const valid = await post('/draft', form());
  expect(valid).not.toContain('class="error"');
  expect(valid).toContain('&quot;count&quot;: 3.5');
  expect(valid).toContain('&quot;flag&quot;: false');
  expect(valid).toContain('About 4 calls');
  expect(valid).toContain('&quot;list&quot;: [');
  expect(valid).toContain('2,');
  expect(valid).toContain('3');

  const badTrials = form();
  badTrials.set('trials', '0');
  expect(await post('/draft', badTrials)).toContain('trials must be an integer');
});

it('updates a draft without replacing the editor or its queued Run button', async () => {
  const response = await fetch(`${studio.address}/workspace`, {
    headers: { 'X-Studio-Token': studio.token },
  });
  const workspace = await response.text();
  expect(workspace).toMatch(/<form id="editor"[^>]*hx-swap="none"[^>]*>/);
  const update = await post('/draft', form());
  expect(update).toContain('id="status" hx-swap-oob="innerHTML"');
  expect(update).toContain('id="summary" hx-swap-oob="outerHTML"');
  expect(update).toContain('id="save" hx-swap-oob="outerHTML"');
  expect(update).not.toContain('id="editor"');
  expect(update).not.toContain('id="controls"');
  expect(update).not.toContain('id="workspace"');
});

it('keeps LF and CRLF config strings unchanged when a browser posts textarea line endings', async () => {
  const result = await post('/draft', form());
  expect(result).not.toContain('class="error"');
  const response = await fetch(`${studio.address}/workspace`, {
    headers: { 'X-Studio-Token': studio.token },
  });
  const workspace = await response.text();
  expect(workspace).toContain('first\nsecond');
  expect(workspace).toContain('first\r\nsecond');
  expect(result).not.toContain('+  &quot;lf&quot;');
  expect(result).not.toContain('-  &quot;lf&quot;');
  expect(result).not.toContain('+  &quot;crlf&quot;');
  expect(result).not.toContain('-  &quot;crlf&quot;');

  const changed = form();
  changed.set('config.6', 'first\r\nchanged');
  const edited = await post('/draft', changed);
  expect(edited).toContain('+  &quot;lf&quot;: &quot;first\\r\\nchanged&quot;');
});

it('keeps case strings as text while parsing structured case inputs as JSON', async () => {
  const text = form();
  text.set('case.0.input', 'first\r\n"second"');
  const updated = await post('/draft', text);
  expect(updated).not.toContain('class="error"');
  const workspace = await fetch(`${studio.address}/workspace`, {
    headers: { 'X-Studio-Token': studio.token },
  });
  expect(await workspace.text()).toContain('first\r\n&quot;second&quot;');
  expect(await post('/case/add', text)).toContain('case.1.id');
  const withObject = new URLSearchParams(text);
  withObject.set('case.1.id', 'case-2');
  withObject.set('case.1.input', '{"nested":true}');
  withObject.set('case.1.expected', '');
  withObject.set('case.1.tags', '');
  withObject.append('selected', '1');
  const objectResult = await post('/draft', withObject);
  expect(objectResult).not.toContain('class="error"');
  expect(objectResult).toContain('&quot;nested&quot;: true');
});

it('adds and removes editable cases but keeps at least one valid row', async () => {
  const added = await post('/case/add', form());
  expect(added).toContain('case.1.id');
  expect(added).toContain('case-2');
  const next = form();
  next.set('case.1.id', 'case-2');
  next.set('case.1.input', 'null');
  next.set('case.1.expected', '');
  next.set('case.1.tags', '');
  next.append('selected', '1');
  next.set('remove', '0');
  const removed = await post('/case/remove', next);
  expect(removed).not.toContain('case.1.id');
  expect(removed).toContain('case-2');
  const last = form();
  last.set('case.0.id', 'case-2');
  last.set('case.0.input', 'null');
  last.set('remove', '0');
  const refused = await post('/case/remove', last);
  expect(refused).toContain('At least one case is required');
  expect(refused).toContain('case-2');
});

it('rejects a stale tab before it can restore a removed row', async () => {
  const request = async (path: string, body: URLSearchParams) =>
    fetch(`${studio.address}${path}`, {
      method: 'POST',
      headers: {
        'X-Studio-Token': studio.token,
        Origin: studio.address,
        'Sec-Fetch-Site': 'same-origin',
      },
      body,
    });
  const current = await fetch(`${studio.address}/workspace`, {
    headers: { 'X-Studio-Token': studio.token },
  });
  const first = /name="version" value="([^"]+)"/.exec(await current.text())?.[1];
  if (!first) throw new Error('The form has no version');
  const add = form();
  add.set('version', first);
  const added = await request('/case/add', add);
  expect(added.status).toBe(200);
  const second = /name="version" value="([^"]+)"/.exec(await added.text())?.[1];
  if (!second) throw new Error('The updated form has no version');
  const stale = form();
  stale.set('version', second);
  stale.set('case.1.id', 'case-2');
  stale.set('case.1.input', 'null');
  stale.set('case.1.expected', '');
  stale.set('case.1.tags', '');
  stale.append('selected', '1');
  const remove = new URLSearchParams(stale);
  remove.set('remove', '0');
  expect((await request('/case/remove', remove)).status).toBe(200);
  const rejected = await request('/draft', stale);
  expect(rejected.status).toBe(409);
  const workspace = await fetch(`${studio.address}/workspace`, {
    headers: { 'X-Studio-Token': studio.token },
  });
  const page = await workspace.text();
  expect(page).toContain('case-2');
  expect(page).not.toContain('name="case.1.id"');
});

it('accepts the preceding edit revision only for its originating tab', async () => {
  const workspace = await fetch(`${studio.address}/workspace`, {
    headers: { 'X-Studio-Token': studio.token },
  });
  const version = /name="version" value="([^"]+)"/.exec(await workspace.text())?.[1];
  if (!version) throw new Error('The form has no version');
  const body = form();
  body.set('version', version);
  const send = (path: string, tab: string) =>
    fetch(`${studio.address}${path}`, {
      method: 'POST',
      headers: {
        'X-Studio-Token': studio.token,
        'X-Studio-Tab': tab,
        Origin: studio.address,
        'Sec-Fetch-Site': 'same-origin',
      },
      body,
    });
  expect((await send('/draft', 'first-tab')).status).toBe(200);
  expect((await send('/reset', 'second-tab')).status).toBe(409);
  expect((await send('/reset', 'first-tab')).status).toBe(200);
  expect((await send('/reset', 'first-tab')).status).toBe(409);
  const updated = await fetch(`${studio.address}/workspace`, {
    headers: { 'X-Studio-Token': studio.token },
  });
  expect(await updated.text()).toContain('value="old"');
});

it('rejects a late edit when Reset arrives before its request body completes', async () => {
  const workspace = await fetch(`${studio.address}/workspace`, {
    headers: { 'X-Studio-Token': studio.token },
  });
  const version = /name="version" value="([^"]+)"/.exec(await workspace.text())?.[1];
  if (!version) throw new Error('The form has no version');
  const body = form();
  body.set('version', version);
  const headers = {
    'X-Studio-Token': studio.token,
    'X-Studio-Tab': 'first-tab',
    Origin: studio.address,
    'Sec-Fetch-Site': 'same-origin',
  };
  const reached = Promise.withResolvers<void>();
  const finished = Promise.withResolvers<number>();
  const observe = (request: { url?: string }) => {
    if (request.url === '/draft') reached.resolve();
  };
  studio.server.on('request', observe);
  const pending = httpRequest(`${studio.address}/draft`, {
    method: 'POST',
    headers: { ...headers, 'Content-Type': 'application/x-www-form-urlencoded' },
  });
  pending.on('error', finished.reject);
  pending.on('response', (response) => {
    response.resume();
    response.on('end', () => finished.resolve(response.statusCode ?? 0));
  });
  const encoded = body.toString();
  try {
    pending.write(encoded.slice(0, 1));
    await reached.promise;
    const reset = await fetch(`${studio.address}/reset`, { method: 'POST', headers, body });
    expect(reset.status).toBe(200);
    pending.end(encoded.slice(1));
    expect(await finished.promise).toBe(409);
    const updated = await fetch(`${studio.address}/workspace`, {
      headers: { 'X-Studio-Token': studio.token },
    });
    expect(await updated.text()).toContain('value="old"');
  } finally {
    studio.server.off('request', observe);
    pending.destroy();
  }
});
