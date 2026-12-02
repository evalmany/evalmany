import { request as httpRequest, type IncomingMessage, type ServerResponse } from 'node:http';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ensureFormFits } from '../src/server/forms.js';
import { type StudioServer, startStudio } from '../src/server/server.js';
import { spawnAction } from '../src/server/spawn.js';
import { studioHarness } from './harness.js';

const loadState = vi.hoisted(() => ({ text: 'old' }));

vi.mock('../src/server/spawn.js', () => ({
  spawnAction: vi.fn(() => ({
    lines: {
      async *[Symbol.asyncIterator]() {
        yield {
          type: 'result',
          ok: true,
          value: {
            evalName: 'eval',
            config: {
              text: loadState.text,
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
  })),
}));

let studio: StudioServer;
let closed = false;
beforeEach(async () => {
  closed = false;
  loadState.text = 'old';
  studio = await startStudio('unused');
  await until('/workspace', 'Loaded.');
});
afterEach(async () => {
  if (!closed) await studio.close();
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
  expect(valid).toContain('At most 3 trial attempts if run with the loaded saved settings.');
  expect(valid).toContain('&quot;list&quot;: [');
  expect(valid).toContain('2,');
  expect(valid).toContain('3');

  const badTrials = form();
  badTrials.set('trials', '0');
  expect(await post('/draft', badTrials)).toContain('trials must be an integer');
});

it('indexes a POST once and reuses the first fields in the invalid editor', async () => {
  const { get } = studioHarness(() => studio);
  const next = form();
  next.set('version', '0');
  next.append('config.0', 'duplicate value');
  next.set('config.3', '<broken');
  const encoded = next.toString();
  const enumerate = vi.spyOn(URLSearchParams.prototype, Symbol.iterator);
  try {
    const response = await fetch(`${studio.address}/draft`, {
      method: 'POST',
      headers: {
        'X-Studio-Token': studio.token,
        Origin: studio.address,
        'Sec-Fetch-Site': 'same-origin',
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: encoded,
    });
    expect(response.status).toBe(200);
    expect(await response.text()).toContain('class="error"');
    const page = await get('/workspace');
    expect(page).toContain('value="new"');
    expect(page).toContain('&lt;broken');
    expect(page).not.toContain('duplicate value');
    expect(enumerate.mock.contexts.filter((params) => params?.toString() === encoded)).toHaveLength(
      1,
    );
  } finally {
    enumerate.mockRestore();
  }
});

it('keeps duplicate selection and version fields instead of taking the first', async () => {
  const { get, post: send } = studioHarness(() => studio);
  const version = /name="version" value="([^"]+)"/.exec(await get('/workspace'))?.[1];
  if (version === undefined) throw new Error('The form has no version');
  const stale = form();
  stale.append('version', version);
  stale.append('version', version);
  expect((await send('/draft', stale)).status).toBe(409);
  const selected = form();
  selected.append('selected', '0');
  expect(await post('/draft', selected)).toContain('Invalid case selection');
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

it('reposts mounted JSON controls without changing their parsed type', async () => {
  const next = form();
  next.set('config.5', 'false');
  next.set('config.5.json', '1');
  expect(await post('/case/add', next)).not.toContain('class="error"');
  next.set('case.1.id', 'new');
  next.set('case.1.input', '"hello"');
  next.set('case.1.input.json', '1');
  next.set('case.1.expected', '"world"');
  next.set('case.1.expected.json', '1');
  next.set('case.1.tags', '');
  next.append('selected', '1');
  for (let count = 0; count < 2; count++) {
    const response = await post('/draft', next);
    expect(response).not.toContain('class="error"');
    expect(response).toContain('&quot;nothing&quot;: false');
    expect(response).toContain('&quot;input&quot;: &quot;hello&quot;');
    expect(response).toContain('&quot;expected&quot;: &quot;world&quot;');
  }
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

it('does not start an action from a form that finishes during close', async () => {
  const body = form();
  body.set('version', '0');
  const reached = Promise.withResolvers<void>();
  studio.server.once('request', () => reached.resolve());
  const finished = Promise.withResolvers<number>();
  const pending = httpRequest(`${studio.address}/run`, {
    method: 'POST',
    headers: {
      'X-Studio-Token': studio.token,
      Origin: studio.address,
      'Sec-Fetch-Site': 'same-origin',
      'Content-Type': 'application/x-www-form-urlencoded',
    },
  });
  pending.on('error', finished.reject);
  pending.on('response', (response) => {
    response.resume();
    response.on('end', () => finished.resolve(response.statusCode ?? 0));
  });
  const calls = vi.mocked(spawnAction).mock.calls.length;
  let closing: Promise<void> | undefined;
  try {
    const encoded = body.toString();
    pending.write(encoded.slice(0, 1));
    await reached.promise;
    closing = studio.close();
    closed = true;
    pending.end(encoded.slice(1));
    expect(await finished.promise).toBe(400);
    await closing;
    expect(vi.mocked(spawnAction).mock.calls).toHaveLength(calls);
  } finally {
    pending.destroy();
    await closing;
  }
});

it.each([16 * 1024 * 1024 + 1, 17 * 1024 * 1024])(
  'answers an unfinished oversized form of %i bytes without resetting the response',
  async (bytesToSend) => {
    const received = Promise.withResolvers<void>();
    const finished = Promise.withResolvers<{ status?: number; text?: string; error?: Error }>();
    const disconnected = Promise.withResolvers<void>();
    let receivingResponse: ServerResponse | undefined;
    const observe = (request: IncomingMessage, response: ServerResponse) => {
      receivingResponse = response;
      let bytes = 0;
      request.on('data', (chunk: Buffer) => {
        bytes += chunk.length;
        if (bytes > 16 * 1024 * 1024) received.resolve();
      });
    };
    studio.server.once('request', observe);
    const prefix = `config.0=${'x'.repeat(bytesToSend - 'config.0='.length)}`;
    const pending = httpRequest(`${studio.address}/draft`, {
      method: 'POST',
      agent: false,
      headers: {
        'X-Studio-Token': studio.token,
        Origin: studio.address,
        'Sec-Fetch-Site': 'same-origin',
        'Content-Type': 'application/x-www-form-urlencoded',
        'Content-Length': Buffer.byteLength(prefix) + 1,
      },
    });
    pending.on('error', (error) => finished.resolve({ error }));
    pending.once('close', () => disconnected.resolve());
    pending.on('response', (response) => {
      response.once('error', (error) => finished.resolve({ error }));
      let text = '';
      response.setEncoding('utf8');
      response.on('data', (chunk: string) => {
        text += chunk;
      });
      response.on('end', () => finished.resolve({ status: response.statusCode ?? 0, text }));
    });
    try {
      pending.write(prefix);
      await received.promise;
      // Let the over-limit read finish, but never send the final byte. The response must not
      // depend on the rest of the upload, and returning from the reader must not reset it.
      await nextTurn();
      expect(receivingResponse?.headersSent).toBe(true);
      const response = await finished.promise;
      expect(response.error).toBeUndefined();
      expect(response.status).toBe(400);
      expect(response.text).toContain('Form is too large');
      await disconnected.promise;
    } finally {
      studio.server.off('request', observe);
      pending.destroy();
    }
  },
);

it('refuses loaded data whose encoded form exceeds the request limit', async () => {
  await studio.close();
  loadState.text = '+'.repeat(6 * 1024 * 1024);
  studio = await startStudio('unused');
  expect(await studio.initialLoad).toContain('Loaded data produces a form larger than 16 MiB');
});

it('counts escaped NUL text in the loaded form size', async () => {
  await studio.close();
  loadState.text = '\u0000'.repeat(2 * 1024 * 1024);
  studio = await startStudio('unused');
  expect(await studio.initialLoad).toBe('Loaded data produces a form larger than 16 MiB');
});

it('counts encoded newlines, escaped controls, markers and selection at the form limit', () => {
  const cases = [{ id: 'a\u0000b', input: 'first\nsecond' }];
  const controls = new URLSearchParams({
    'config.0': '"\\u0000"',
    'config.0.json': '1',
    'case.0.id': '"a\\u0000b"',
    'case.0.id.json': '1',
    'case.0.input': 'first\r\nsecond',
    'case.0.expected': '',
    'case.0.expected.json': '1',
    'case.0.tags': '',
    'case.0.tags.json': '1',
    selected: '0',
    trials: '1',
  });
  // Reserve the version and clicked-button fields in addition to the submitted data.
  const fill = 16 * 1024 * 1024 - controls.toString().length - 129;
  const value = `${'x'.repeat(fill)}\u0000`;
  expect(() => ensureFormFits({ value }, cases, true, 1)).not.toThrow();
  expect(() => ensureFormFits({ value: `${value}x` }, cases, true, 1)).toThrow(
    'Loaded data produces a form larger than 16 MiB',
  );
});
