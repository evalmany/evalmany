import { mkdtemp, readFile } from 'node:fs/promises';
import type { IncomingHttpHeaders, IncomingMessage, ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { type StudioServer, startStudio } from '../src/server/server.js';
import { removeFolder } from './harness.js';

interface RequestRecord {
  path: string;
  method: string | undefined;
  headers: IncomingHttpHeaders;
  status?: number;
}

interface ResponseGate {
  reached: PromiseWithResolvers<void>;
  release: PromiseWithResolvers<void>;
  held: boolean;
}

const loader = new URL('./fixtures/loader.mjs', import.meta.url).href;
const fixture = fileURLToPath(new URL('./fixtures/browser.studio.ts', import.meta.url));
const WAIT = { interval: 50, timeout: 60_000 };
let studio: StudioServer;
let folder: string;
let originalCwd: string;
let dom: JSDOM;
let pages: JSDOM[];
let requests: RequestRecord[];
let draftGate: ResponseGate;
let pollGate: ResponseGate;
let holdDraft: boolean;
let holdPoll: boolean;
let settledPolls: number;

function gate(): ResponseGate {
  return {
    reached: Promise.withResolvers<void>(),
    release: Promise.withResolvers<void>(),
    held: false,
  };
}

/** Holds the real server's response after its route has applied the request. */
function holdResponse(response: ServerResponse, pending: ResponseGate): void {
  const end = response.end.bind(response);
  response.end = ((body: string | Buffer) => {
    pending.held = true;
    pending.reached.resolve();
    void pending.release.promise.then(() => {
      pending.held = false;
      if (!response.destroyed) end(body);
    });
    return response;
  }) as typeof response.end;
}

function observe(request: IncomingMessage, response: ServerResponse): void {
  const path = new URL(request.url ?? '/', studio.address).pathname;
  const record: RequestRecord = { path, method: request.method, headers: { ...request.headers } };
  requests.push(record);
  response.on('finish', () => {
    record.status = response.statusCode;
  });
  if (path === '/draft' && holdDraft) holdResponse(response, draftGate);
  if (path === '/grid' && holdPoll) {
    holdPoll = false;
    holdResponse(response, pollGate);
  }
}

async function openPage(): Promise<JSDOM> {
  const ready = Promise.withResolvers<void>();
  const address = studio.address;
  const instance = await JSDOM.fromURL(`${address}/?token=${studio.token}`, {
    runScripts: 'dangerously',
    resources: {
      interceptors: [
        (dispatch) => (options, handler) => {
          if (options.method !== 'POST') return dispatch(options, handler);
          // jsdom omits browser-generated Fetch Metadata and same-origin Origin headers. Add them
          // to the real HTTP request; the server still checks them and the htmx token normally.
          const headers = options.headers as Record<string, string>;
          return dispatch(
            {
              ...options,
              headers: { ...headers, Origin: address, 'Sec-Fetch-Site': 'same-origin' },
            },
            handler,
          );
        },
      ],
    },
    beforeParse(window) {
      // htmx omits the result type as browsers permit; jsdom requires ANY_TYPE explicitly.
      const { XPathExpression, XPathResult } = window;
      const evaluate = XPathExpression.prototype.evaluate;
      XPathExpression.prototype.evaluate = function (
        context,
        type = XPathResult.ANY_TYPE,
        result = null,
      ) {
        return evaluate.call(this, context, type, result);
      };
      window.document.addEventListener('htmx:load', () => ready.resolve(), { once: true });
      window.document.addEventListener('htmx:afterSettle', (event) => {
        const target = event.target as Element | null;
        const custom = event as CustomEvent<{ pathInfo?: { requestPath?: string } }>;
        if (target?.id === 'poll' && custom.detail.pathInfo?.requestPath?.startsWith('/grid')) {
          settledPolls++;
        }
      });
    },
  });
  pages.push(instance);
  await ready.promise;
  return instance;
}

beforeEach(async () => {
  originalCwd = process.cwd();
  folder = await mkdtemp(join(tmpdir(), 'evalmany-studio-browser-'));
  process.chdir(folder);
  process.execArgv.push('--import', loader);
  requests = [];
  pages = [];
  draftGate = gate();
  pollGate = gate();
  holdDraft = false;
  holdPoll = false;
  settledPolls = 0;
  studio = await startStudio(fixture);
  const problem = await studio.initialLoad;
  if (problem !== undefined) throw new Error(problem);
  studio.server.prependListener('request', observe);
  dom = await openPage();
});

afterEach(async () => {
  draftGate.release.resolve();
  pollGate.release.resolve();
  for (const instance of pages) instance.window.close();
  await studio.close();
  process.chdir(originalCwd);
  process.execArgv.splice(-2);
  await removeFolder(folder);
});

function element<T extends Element>(selector: string, instance = dom): T {
  const found = instance.window.document.querySelector<T>(selector);
  if (!found) throw new Error(`Missing ${selector}`);
  return found;
}

async function saw(path: string, count = 1): Promise<RequestRecord> {
  return vi.waitFor(
    () => {
      const found = requests.filter((request) => request.path === path)[count - 1];
      if (!found) throw new Error(`No request ${count} for ${path}`);
      return found;
    },
    { interval: 50, timeout: 60_000 },
  );
}

function changePrompt(value: string, instance = dom): void {
  const input = element<HTMLInputElement>('[name="config.0"]', instance);
  input.value = value;
  input.dispatchEvent(new instance.window.Event('change', { bubbles: true }));
}

function expectBrowserHeaders(request: RequestRecord): void {
  expect(request.method).toBe('POST');
  expect(request.headers['x-studio-token']).toBe(studio.token);
  expect(request.headers.origin).toBe(studio.address);
  expect(request.headers['sec-fetch-site']).toBe('same-origin');
  expect(request.headers['x-studio-tab']).toBeTruthy();
}

it('sends Reset while the server is still holding the edit response', async () => {
  holdDraft = true;
  element<HTMLInputElement>('input[name="selected"][value="1"]').checked = false;
  element<HTMLInputElement>('input[name="trials"]').value = '3';
  changePrompt('edited');
  await draftGate.reached.promise;
  const draft = await saw('/draft');
  changePrompt('newer edit');
  const reset = element<HTMLButtonElement>('#reset');
  expect(reset.disabled).toBe(false);
  reset.click();
  const sent = await saw('/reset');
  expect(draftGate.held).toBe(true);
  expect(requests.filter((request) => request.path === '/draft')).toHaveLength(1);
  expectBrowserHeaders(draft);
  expectBrowserHeaders(sent);
  expect(sent.headers['x-studio-tab']).toBe(draft.headers['x-studio-tab']);
  await vi.waitFor(
    () => expect(element<HTMLInputElement>('[name="config.0"]').value).toBe('saved'),
    WAIT,
  );
  expect(sent.status).toBe(200);
  expect(element<HTMLInputElement>('input[name="selected"][value="1"]').checked).toBe(false);
  expect(element<HTMLInputElement>('input[name="trials"]').value).toBe('3');
});

it('discards a Run queued behind the edit when Reset replaces it', async () => {
  holdDraft = true;
  changePrompt('edited');
  await draftGate.reached.promise;
  element<HTMLButtonElement>('button[hx-post="/run"]').click();
  element<HTMLButtonElement>('#reset').click();
  const reset = await saw('/reset');
  expect(draftGate.held).toBe(true);
  await vi.waitFor(
    () => expect(element<HTMLInputElement>('[name="config.0"]').value).toBe('saved'),
    WAIT,
  );
  expect(reset.status).toBe(200);
  expect(requests.some((request) => request.path === '/run')).toBe(false);
});

it('rejects a stale second tab even while the first tab has an edit in flight', async () => {
  const other = await openPage();
  holdDraft = true;
  changePrompt('edited');
  await draftGate.reached.promise;
  const draft = await saw('/draft');
  element<HTMLButtonElement>('#reset', other).click();
  const reset = await saw('/reset');
  expect(draftGate.held).toBe(true);
  expect(reset.headers['x-studio-tab']).not.toBe(draft.headers['x-studio-tab']);
  await vi.waitFor(() => expect(element('#status', other).textContent).toContain('409'), WAIT);
  expect(reset.status).toBe(409);
  const workspace = await fetch(`${studio.address}/workspace`, {
    headers: { 'X-Studio-Token': studio.token },
  });
  expect(await workspace.text()).toContain('value="edited"');
});

it.each(['/run', '/run-pair'])(
  'queues %s behind an edit without replacing the editor',
  async (path) => {
    holdDraft = true;
    const editor = element<HTMLFormElement>('#editor');
    const run = element<HTMLButtonElement>(`button[hx-post="${path}"]`);
    changePrompt('edited');
    await draftGate.reached.promise;
    run.click();
    expect(requests.some((request) => request.path === path)).toBe(false);
    expect(run.isConnected).toBe(true);
    draftGate.release.resolve();
    const sent = await saw(path);
    expectBrowserHeaders(sent);
    await vi.waitFor(() => expect(element<HTMLButtonElement>('#reset').disabled).toBe(true), WAIT);
    expect(editor.isConnected).toBe(true);
    const workspace = await fetch(`${studio.address}/workspace`, {
      headers: { 'X-Studio-Token': studio.token },
    });
    expect(await workspace.text()).toContain('value="edited"');
  },
);

it('keeps mounted JSON controls typed across Draft, Run and Save', async () => {
  let added = false;
  dom.window.document.addEventListener('htmx:afterSettle', () => {
    added = dom.window.document.querySelector('[name="case.2.input"]') !== null;
  });
  element<HTMLButtonElement>('button[hx-post="/case/add"]').click();
  await vi.waitFor(() => expect(added).toBe(true), WAIT);
  for (const index of [0, 1]) {
    element<HTMLInputElement>(`[name="selected"][value="${index}"]`).checked = false;
  }
  const input = element<HTMLTextAreaElement>('[name="case.2.input"]');
  input.value = '"hello"';
  element<HTMLTextAreaElement>('[name="case.2.expected"]').value = '"hello"';
  element<HTMLTextAreaElement>('[name="config.1"]').value = 'false';
  const version = element<HTMLInputElement>('#form-version').value;
  input.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
  await vi.waitFor(
    () => expect(element<HTMLInputElement>('#form-version').value).not.toBe(version),
    WAIT,
  );
  let saveReady = false;
  dom.window.document.addEventListener('htmx:afterSettle', () => {
    saveReady = !element<HTMLButtonElement>('button[hx-post="/save"]').disabled;
  });
  element<HTMLButtonElement>('button[hx-post="/run"]').click();
  await vi.waitFor(() => expect(saveReady).toBe(true), WAIT);
  const observed = (await readFile(join(folder, 'observed.jsonl'), 'utf8'))
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
  expect(observed).toEqual([
    {
      caseId: 'case-3',
      input: 'hello',
      config: {
        prompt: 'saved',
        nullable: false,
        embedded: 'config\u0000end',
        literal: 'literal \uFFFD \\u0000',
      },
    },
  ]);
  element<HTMLButtonElement>('button[hx-post="/save"]').click();
  await saw('/save');
  await vi.waitFor(async () => {
    expect(JSON.parse(await readFile(join(folder, 'saved-config.json'), 'utf8'))).toEqual({
      prompt: 'saved',
      nullable: false,
      embedded: 'config\u0000end',
      literal: 'literal \uFFFD \\u0000',
    });
    expect(JSON.parse(await readFile(join(folder, 'saved-cases.json'), 'utf8'))[2]).toEqual({
      id: 'case-3',
      input: 'hello',
      expected: 'hello',
    });
  }, WAIT);
});

it('preserves NUL, replacement characters and escape text through browser Run and Save', async () => {
  element<HTMLInputElement>('[name="selected"][value="1"]').checked = false;
  element<HTMLTextAreaElement>('[name="case.0.tags"]').value = '["edited"]';
  const version = element<HTMLInputElement>('#form-version').value;
  changePrompt('edited');
  await vi.waitFor(
    () => expect(element<HTMLInputElement>('#form-version').value).not.toBe(version),
    WAIT,
  );
  let saveReady = false;
  dom.window.document.addEventListener('htmx:afterSettle', () => {
    saveReady = !element<HTMLButtonElement>('button[hx-post="/save"]').disabled;
  });
  element<HTMLButtonElement>('button[hx-post="/run"]').click();
  await vi.waitFor(() => expect(saveReady).toBe(true), WAIT);
  element<HTMLButtonElement>('button[hx-post="/save"]').click();
  await saw('/save');
  const saved = await vi.waitFor(
    async () => ({
      config: JSON.parse(await readFile(join(folder, 'saved-config.json'), 'utf8')),
      cases: JSON.parse(await readFile(join(folder, 'saved-cases.json'), 'utf8')),
    }),
    WAIT,
  );
  const config = {
    prompt: 'edited',
    nullable: null,
    embedded: 'config\u0000end',
    literal: 'literal \uFFFD \\u0000',
  };
  const observed = JSON.parse(await readFile(join(folder, 'observed.jsonl'), 'utf8'));
  expect(observed).toEqual({ caseId: 'a\u0000end', input: 'first\u0000end', config });
  expect(saved.config).toEqual(config);
  expect(saved.cases).toEqual([
    {
      id: 'a\u0000end',
      input: 'first\u0000end',
      expected: 'expected\u0000end',
      tags: ['edited'],
    },
    { id: 'b', input: 'second' },
  ]);
});

it('uses the mounted escaped case id to keep the selection on Reset', async () => {
  const editor = element<HTMLFormElement>('#editor');
  element<HTMLInputElement>('[name="selected"][value="1"]').checked = false;
  const form = new dom.window.FormData(editor);
  expect(form.get('case.0.id')).toBe('"a\\u0000end"');
  expect(form.get('case.0.id.json')).toBe('1');
  element<HTMLButtonElement>('#reset').click();
  await saw('/reset');
  await vi.waitFor(() => expect(editor.isConnected).toBe(false), WAIT);
  expect(new dom.window.FormData(element<HTMLFormElement>('#editor')).getAll('selected')).toEqual([
    '0',
  ]);
});

it('preserves submitted string controls after an unrelated validation error', async () => {
  element<HTMLInputElement>('[name="selected"][value="0"]').checked = false;
  const id = 'b\u0000end';
  const prompt = 'draft\u0000end';
  element<HTMLTextAreaElement>('[name="case.1.id"]').value = id;
  element<HTMLTextAreaElement>('[name="case.1.input"]').value = 'input\u0000end';
  element<HTMLInputElement>('[name="config.3"]').value = 'literal\u0000end';
  const version = element<HTMLInputElement>('#form-version').value;
  changePrompt(prompt);
  await vi.waitFor(
    () => expect(element<HTMLInputElement>('#form-version').value).not.toBe(version),
    WAIT,
  );

  element<HTMLTextAreaElement>('[name="case.1.input"]').value = '123';
  element<HTMLInputElement>('[name="config.3"]').value = '123';
  element<HTMLTextAreaElement>('[name="config.1"]').value = '{';
  const editor = element<HTMLFormElement>('#editor');
  let redisplayed = false;
  dom.window.document.addEventListener('htmx:afterSettle', () => {
    redisplayed = !editor.isConnected;
  });
  element<HTMLButtonElement>('button[hx-post="/case/add"]').click();
  await saw('/case/add');
  await vi.waitFor(() => expect(redisplayed).toBe(true), WAIT);
  const posted = new dom.window.FormData(element<HTMLFormElement>('#editor'));
  expect({
    id: posted.get('case.1.id'),
    idJson: posted.has('case.1.id.json'),
    input: posted.get('case.1.input'),
    inputJson: posted.has('case.1.input.json'),
    prompt: posted.get('config.0'),
    promptJson: posted.has('config.0.json'),
    literal: posted.get('config.3'),
    literalJson: posted.has('config.3.json'),
    invalidJson: posted.get('config.1'),
  }).toEqual({
    id: '"b\\u0000end"',
    idJson: true,
    input: '123',
    inputJson: false,
    prompt: '"draft\\u0000end"',
    promptJson: true,
    literal: '123',
    literalJson: false,
    invalidJson: '{',
  });

  let saveReady = false;
  let runReady = false;
  dom.window.document.addEventListener('htmx:afterSettle', () => {
    runReady = !element<HTMLButtonElement>('button[hx-post="/run"]').disabled;
    saveReady = !element<HTMLButtonElement>('button[hx-post="/save"]').disabled;
  });
  const nullable = element<HTMLTextAreaElement>('[name="config.1"]');
  nullable.value = 'null';
  nullable.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
  await vi.waitFor(() => expect(runReady).toBe(true), WAIT);
  element<HTMLButtonElement>('button[hx-post="/run"]').click();
  await vi.waitFor(() => expect(saveReady).toBe(true), WAIT);
  const observed = JSON.parse(await readFile(join(folder, 'observed.jsonl'), 'utf8'));
  expect(observed).toEqual({
    caseId: id,
    input: '123',
    config: { prompt, nullable: null, embedded: 'config\u0000end', literal: '123' },
  });
});

it.each([false, true])('keeps a selected NUL ID on Reset (invalid edit: %s)', async (invalid) => {
  element<HTMLInputElement>('[name="selected"][value="1"]').checked = false;
  if (invalid) element<HTMLTextAreaElement>('[name="case.0.id"]').value = '"unclosed';
  element<HTMLButtonElement>('#reset').click();
  await saw('/reset');
  await vi.waitFor(() => expect(element('#status').textContent).toContain('Reset to saved.'), WAIT);
  expect(element<HTMLInputElement>('[name="selected"][value="0"]').checked).toBe(true);
  expect(element<HTMLInputElement>('[name="selected"][value="1"]').checked).toBe(false);
});

it('keeps an open trial disclosure through two real htmx polls', async () => {
  element<HTMLButtonElement>('button[hx-post="/run"]').click();
  await saw('/run');
  const detail = await vi.waitFor(() => element<HTMLDetailsElement>('#grid .trial details'), {
    interval: 50,
    timeout: 60_000,
  });
  detail.open = true;
  const before = settledPolls;
  // The real page polls once per second while the second case waits for Stop.
  await vi.waitFor(() => expect(settledPolls).toBeGreaterThanOrEqual(before + 2), {
    interval: 50,
    timeout: 60_000,
  });
  expect(detail.isConnected).toBe(true);
  expect(detail.open).toBe(true);
  expect(element('#grid .trial details')).toBe(detail);
});

it('keeps Stop mounted across a real poll and delivers the click', async () => {
  element<HTMLButtonElement>('button[hx-post="/run"]').click();
  await saw('/run');
  const stop = await vi.waitFor(() => {
    const button = element<HTMLButtonElement>('button[hx-post="/stop"]');
    if (button.disabled) throw new Error('Stop is not enabled yet');
    return button;
  }, WAIT);
  holdPoll = true;
  await pollGate.reached.promise;
  const before = settledPolls;
  pollGate.release.resolve();
  await vi.waitFor(() => expect(settledPolls).toBeGreaterThan(before), {
    interval: 50,
    timeout: 60_000,
  });
  expect(stop.isConnected).toBe(true);
  expect(element('button[hx-post="/stop"]')).toBe(stop);
  stop.click();
  expectBrowserHeaders(await saw('/stop'));
  await vi.waitFor(() => expect(element('#status').textContent).toContain('Run stopped.'), {
    interval: 50,
    timeout: 60_000,
  });
});

it('shows a real rejected request through the served client script', async () => {
  element<HTMLInputElement>('#form-version').value = '9999';
  element<HTMLButtonElement>('#reset').click();
  const reset = await saw('/reset');
  await vi.waitFor(() => expect(element('#status').textContent).toContain('409'), WAIT);
  expect(reset.status).toBe(409);
  expect(requests.some(({ path }) => path === '/static/htmx.min.js')).toBe(true);
  expect(requests.some(({ path }) => path === '/static/studio.js')).toBe(true);
});
