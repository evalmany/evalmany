import { randomBytes, timingSafeEqual } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { join, resolve } from 'node:path';
import { clearTimeout, setTimeout } from 'node:timers';
import { canonicalJson, describeValue, errorMessage } from '@trialkit/core/util';
import { readHistory, readTrials, renderReport, summarizeHistory } from 'trialkit';
import { compareWithSaved, editedCaseIds, findBase } from './compare.js';
import { normalizeCases } from './diff.js';
import { html } from './html.js';
import { draftUpdates, gridUpdates, type PageState, page, workspace } from './page.js';
import type {
  ChildLine,
  JsonObject,
  LoadValue,
  ResultValue,
  RunValue,
  StudioRequest,
} from './protocol.js';
import { type ActionChild, spawnAction } from './spawn.js';

const BODY_LIMIT = 2 * 1024 * 1024;
const ACTION_TIMEOUT_MS = 60_000;
const STATIC_ROOT = new URL(
  import.meta.url.endsWith('.ts') ? '../static/' : '../../static/',
  import.meta.url,
);
const STATIC_FILES = new Map([
  [
    '/static/htmx.min.js',
    { path: new URL('htmx.min.js', STATIC_ROOT), type: 'text/javascript; charset=utf-8' },
  ],
  [
    '/static/studio.css',
    { path: new URL('studio.css', STATIC_ROOT), type: 'text/css; charset=utf-8' },
  ],
]);

interface Head {
  runId: string;
  key: string;
  cases: JsonObject[];
  loadedCases: JsonObject[];
  selection: JsonObject[];
  trials: number;
  events: PageState['events'];
}

interface RunDraft {
  saved: boolean;
  previous: Head | undefined;
  loaded: LoadValue;
  config: JsonObject;
  loadedCases: JsonObject[];
  cases: JsonObject[];
  selection: JsonObject[];
  trials: number;
  key: string;
}

export interface StudioServer {
  server: Server;
  address: string;
  token: string;
  close(): Promise<void>;
}

/** Starts the local server; loading user code happens in a child after it listens. */
export async function startStudio(file: string, port = 0): Promise<StudioServer> {
  const studioFile = resolve(file);
  const historyPath = join(process.cwd(), 'eval-studio');
  const token = randomBytes(32).toString('hex');
  const tokenBytes = Buffer.from(token, 'hex');
  const reports = new Map<string, string>();
  const state: PageState = {
    loaded: undefined,
    config: {},
    cases: [],
    selected: [],
    trials: 1,
    events: [],
    runCases: [],
    busy: undefined,
    error: undefined,
    form: undefined,
    comparison: undefined,
    headId: undefined,
    needsBase: false,
    baselineCalls: 0,
    policyCurrent: true,
    canSave: false,
  };
  let head: Head | undefined;
  let currentChild: ActionChild | undefined;
  let stopped = false;
  let expired = false;
  let closing = false;
  let address = '';
  const server = createServer((request, response) => {
    void handle(request, response).catch((error: unknown) => {
      reply(response, 400, 'text/plain; charset=utf-8', `Request failed: ${errorMessage(error)}`);
    });
  });

  function matches(candidate: string | undefined): boolean {
    const valid = typeof candidate === 'string' && /^[a-f0-9]{64}$/.test(candidate);
    const value = valid ? Buffer.from(candidate, 'hex') : Buffer.alloc(32);
    return timingSafeEqual(tokenBytes, value) && valid;
  }

  async function action(
    request: StudioRequest,
    onLine?: (line: ChildLine) => void,
  ): Promise<ResultValue> {
    if (stopped) throw new Error(interruptionMessage());
    const child = spawnAction(studioFile, request);
    currentChild = child;
    const deadline =
      request.action === 'run'
        ? undefined
        : setTimeout(() => {
            expired = true;
            child.abort();
          }, ACTION_TIMEOUT_MS);
    try {
      const { result, problem } = await childResult(child, onLine);
      const { code, stderr } = await child.done;
      if (stopped || expired) {
        throw new Error(
          `${interruptionMessage()}\nChild exit code: ${code ?? 'none'}${stderr ? `\n${stderr}` : ''}`,
        );
      }
      return actionValue(result, problem, code, stderr);
    } finally {
      clearTimeout(deadline);
      if (currentChild === child) currentChild = undefined;
    }
  }

  function interruptionMessage(): string {
    let name = 'Run';
    if (state.busy === 'save') name = 'Save';
    if (state.busy === 'load') name = 'Load';
    return stopped
      ? `${name} stopped.`
      : `${name} timed out after ${ACTION_TIMEOUT_MS / 1_000} seconds.`;
  }

  async function load(): Promise<void> {
    if (state.busy) return;
    state.busy = 'load';
    stopped = false;
    expired = false;
    state.error = undefined;
    try {
      if (state.loaded) {
        await reloadSavedPolicy();
        await refreshComparison();
        updateCanSave();
      } else {
        const loaded = (await action({ protocol: 1, action: 'load' })) as LoadValue;
        state.loaded = structuredClone(loaded);
        state.config = structuredClone(loaded.config);
        state.cases = normalizeCases(loaded.cases);
        state.selected = state.cases.map((_, index) => index);
        state.trials = loaded.policy.trials;
        state.form = undefined;
      }
    } catch (error) {
      state.error = errorMessage(error);
    } finally {
      state.busy = undefined;
    }
  }

  function draftKey(): string {
    return canonicalJson({
      config: state.config,
      cases: normalizeCases(state.cases),
      selected: state.selected,
      trials: state.trials,
    });
  }

  function updateCanSave(): void {
    state.canSave =
      state.policyCurrent &&
      head !== undefined &&
      state.form === undefined &&
      head.key === draftKey();
  }

  function applyForm(form: URLSearchParams): boolean {
    if (!state.loaded) return false;
    try {
      const config = formConfig(state.config, form);
      const normalized = formCases(state.cases, form, state.loaded.casesEditable);
      const selected = formSelection(form, normalized.length);
      const trials = formTrials(form);
      canonicalJson(config);
      state.config = config;
      state.cases = normalized;
      state.selected = selected;
      state.trials = trials;
      state.form = undefined;
      state.error = undefined;
      updateCanSave();
      return true;
    } catch (error) {
      state.form = form;
      state.error = errorMessage(error);
      state.canSave = false;
      return false;
    }
  }

  async function refreshComparison(): Promise<void> {
    if (!(state.loaded && head)) return;
    const history = await readHistory([historyPath]);
    const headRun = history.runs.find((item) => item.runId === head?.runId);
    if (!headRun) throw new Error('Completed run was not found in history');
    const base = findBase(history.runs, {
      evalName: state.loaded.evalName,
      savedConfig: state.loaded.config,
      headRunId: head.runId,
    });
    state.needsBase = base === undefined;
    state.comparison = base
      ? compareWithSaved(base, headRun, {
          total: head.cases.length,
          edited: editedCaseIds(head.loadedCases, head.cases),
        })
      : undefined;
  }

  function makeRunDraft(saved: boolean, loaded: LoadValue, previous: Head | undefined): RunDraft {
    const baseline = saved ? previous : undefined;
    const config = structuredClone(saved ? loaded.config : state.config);
    const cases = structuredClone(baseline ? baseline.cases : state.cases);
    const selection = structuredClone(
      baseline
        ? baseline.selection
        : state.selected
            .map((index) => cases[index])
            .filter((row): row is JsonObject => row !== undefined),
    );
    const trials = baseline ? baseline.trials : state.trials;
    return {
      saved,
      previous,
      loaded,
      config,
      cases,
      loadedCases: baseline?.loadedCases ?? structuredClone(loaded.cases),
      selection,
      trials,
      key: draftKey(),
    };
  }

  function run(saved: boolean): void {
    if (!state.loaded || state.busy) return;
    const draft = makeRunDraft(saved, state.loaded, head);
    if (draft.selection.length === 0) {
      state.error = 'Select at least one case.';
      return;
    }
    state.busy = saved ? 'baseline' : 'run';
    stopped = false;
    expired = false;
    state.error = undefined;
    state.events = [];
    state.runCases = draft.selection;
    if (!saved) {
      state.canSave = false;
      state.comparison = undefined;
      state.needsBase = false;
      state.headId = undefined;
      head = undefined;
    }
    void executeRun(draft);
  }

  function restorePrevious(previous: Head | undefined): void {
    if (!previous) return;
    state.events = previous.events;
    state.runCases = previous.selection;
  }

  function recordHead(draft: RunDraft, runId: string): void {
    if (draft.saved) {
      restorePrevious(draft.previous);
      return;
    }
    const { key, cases, loadedCases, selection, trials, loaded } = draft;
    head = { runId, key, cases, loadedCases, selection, trials, events: state.events };
    state.baselineCalls = selection.length * trials * (1 + loaded.policy.errorRetries);
    state.headId = runId;
  }

  function runError(draft: RunDraft, error: unknown): void {
    state.error = stopped ? 'Run stopped.' : errorMessage(error);
    if (draft.saved) {
      restorePrevious(draft.previous);
      return;
    }
    head = undefined;
    state.headId = undefined;
    state.comparison = undefined;
    state.needsBase = false;
    state.canSave = false;
  }

  async function requireCompleted(runId: string): Promise<void> {
    const history = await readHistory([historyPath]);
    const completed = history.runs.find((item) => item.runId === runId);
    if (!completed?.completed || completed.stoppedBy !== undefined) {
      throw new Error('Run did not complete without stopping early');
    }
  }

  async function executeRun(draft: RunDraft): Promise<void> {
    try {
      const result = (await action(
        {
          protocol: 1,
          action: 'run',
          config: draft.config,
          cases: draft.selection,
          trials: draft.trials,
          dir: 'eval-studio',
        },
        (line) => {
          if (line.type === 'event') state.events.push(line.event);
        },
      )) as RunValue;
      if (stopped) throw new Error('Run stopped.');
      await requireCompleted(result.runId);
      recordHead(draft, result.runId);
      await refreshComparison();
      if (stopped) throw new Error('Run stopped.');
      updateCanSave();
    } catch (error) {
      runError(draft, error);
    } finally {
      state.busy = undefined;
    }
  }

  async function saveConfig(loaded: LoadValue): Promise<boolean> {
    if (canonicalJson(loaded.config) === canonicalJson(state.config)) return false;
    const next = structuredClone(state.config);
    await action({
      protocol: 1,
      action: 'save',
      target: 'config',
      next,
      loaded: loaded.config,
    });
    loaded.config = next;
    return true;
  }

  async function saveCases(loaded: LoadValue): Promise<boolean> {
    const nextCases = normalizeCases(state.cases);
    const loadedCases = normalizeCases(loaded.cases);
    if (!loaded.casesEditable || canonicalJson(nextCases) === canonicalJson(loadedCases)) {
      return false;
    }
    await action({
      protocol: 1,
      action: 'save',
      target: 'cases',
      next: nextCases,
      loaded: loadedCases,
    });
    loaded.cases = nextCases;
    return true;
  }

  async function reloadSavedPolicy(): Promise<void> {
    state.policyCurrent = false;
    const loaded = (await action({ protocol: 1, action: 'load' })) as LoadValue;
    loaded.cases = normalizeCases(loaded.cases);
    state.loaded = loaded;
    state.policyCurrent = true;
    if (head) {
      state.baselineCalls = head.selection.length * head.trials * (1 + loaded.policy.errorRetries);
    }
  }

  async function writeDraft(
    loaded: LoadValue,
  ): Promise<{ wrote: boolean; problem: string | undefined }> {
    let wrote = false;
    try {
      wrote = await saveConfig(loaded);
      if (!(stopped || expired) && (await saveCases(loaded))) wrote = true;
      if (stopped || expired) return { wrote, problem: interruptionMessage() };
    } catch (error) {
      return { wrote, problem: errorMessage(error) };
    }
    return { wrote, problem: undefined };
  }

  async function reloadAfterSave(
    wrote: boolean,
    problem: string | undefined,
  ): Promise<string | undefined> {
    if (closing) return problem;
    if (stopped || expired) {
      state.policyCurrent = false;
      return problem ?? interruptionMessage();
    }
    if (!wrote && problem === undefined) return problem;
    try {
      await reloadSavedPolicy();
    } catch (error) {
      return `${problem ? `${problem}\n` : ''}Could not reload saved values: ${errorMessage(error)}`;
    }
    return problem;
  }

  async function refreshAfterSave(problem: string | undefined): Promise<string | undefined> {
    if (closing) return problem;
    try {
      await refreshComparison();
      updateCanSave();
    } catch (error) {
      return `${problem ? `${problem}\n` : ''}${errorMessage(error)}`;
    }
    return problem;
  }

  async function save(): Promise<void> {
    if (!state.loaded || state.busy || !state.canSave || state.form) return;
    const loaded = state.loaded;
    state.busy = 'save';
    stopped = false;
    expired = false;
    state.error = undefined;
    let problem: string | undefined;
    try {
      const result = await writeDraft(loaded);
      problem = await reloadAfterSave(result.wrote, result.problem);
      problem = await refreshAfterSave(problem);
    } finally {
      state.error = problem;
      state.busy = undefined;
    }
  }

  async function publicResource(path: string, response: ServerResponse): Promise<boolean> {
    const asset = STATIC_FILES.get(path);
    if (asset) {
      reply(response, 200, asset.type, await readFile(asset.path));
      return true;
    }
    if (!path.startsWith('/report/')) return false;
    const id = path.slice('/report/'.length);
    const runId = reports.get(id);
    reports.delete(id);
    if (!runId) {
      reply(response, 403, 'text/plain; charset=utf-8', 'Forbidden');
      return true;
    }
    const history = await readHistory([historyPath]);
    const historyRun = history.runs.find((item) => item.runId === runId);
    if (!historyRun) {
      reply(response, 400, 'text/plain; charset=utf-8', 'Run not found');
      return true;
    }
    const summary = summarizeHistory([historyRun], { by: [] });
    reply(
      response,
      200,
      'text/html; charset=utf-8',
      renderReport(summary, 'html', await readTrials(summary)),
    );
    return true;
  }

  function authorized(request: IncomingMessage, url: URL): boolean {
    const pageToken =
      request.method === 'GET' &&
      url.pathname === '/' &&
      matches(url.searchParams.get('token') ?? undefined);
    if (!(pageToken || matches(request.headers['x-studio-token'] as string | undefined))) {
      return false;
    }
    if (request.method !== 'POST') return true;
    return (
      request.headers.origin === address && request.headers['sec-fetch-site'] === 'same-origin'
    );
  }

  function sendWorkspace(response: ServerResponse): void {
    reply(response, 200, 'text/html; charset=utf-8', workspace(state).text);
  }

  function handleGet(request: IncomingMessage, path: string, response: ServerResponse): void {
    if (path === '/') {
      reply(response, 200, 'text/html; charset=utf-8', page(token, state));
      return;
    }
    if (path === '/workspace') {
      // Keep the loading Stop button mounted until the child finishes.
      if (!state.loaded && state.busy === 'load' && request.headers['hx-request'] === 'true') {
        reply(response, 204, 'text/html; charset=utf-8', '');
        return;
      }
      sendWorkspace(response);
      return;
    }
    if (path === '/grid') {
      reply(response, 200, 'text/html; charset=utf-8', gridUpdates(state));
      return;
    }
    if (path === '/report-link') {
      if (!state.headId) {
        reply(response, 400, 'text/plain; charset=utf-8', 'No completed run');
        return;
      }
      const id = randomBytes(32).toString('hex');
      reports.set(id, state.headId);
      reply(
        response,
        200,
        'text/html; charset=utf-8',
        html`<a href="/report/${id}" target="_blank" rel="noopener noreferrer">Open trial detail</a>`
          .text,
      );
      return;
    }
    reply(response, 400, 'text/plain; charset=utf-8', 'Unknown route');
  }

  function addCase(): void {
    let number = state.cases.length + 1;
    while (state.cases.some(({ id }) => id === `case-${number}`)) number++;
    state.cases.push({ id: `case-${number}`, input: null });
    state.selected.push(state.cases.length - 1);
    updateCanSave();
  }

  function removeCase(form: URLSearchParams): void {
    const value = form.get('remove');
    const index = Number(value);
    if (
      value === null ||
      !/^(0|[1-9]\d*)$/.test(value) ||
      !Number.isSafeInteger(index) ||
      index >= state.cases.length
    ) {
      throw new Error('Invalid case index');
    }
    if (state.cases.length === 1) {
      state.error = 'At least one case is required.';
      return;
    }
    state.cases.splice(index, 1);
    state.selected = state.selected
      .filter((selectedIndex) => selectedIndex !== index)
      .map((selectedIndex) => (selectedIndex > index ? selectedIndex - 1 : selectedIndex));
    updateCanSave();
  }

  async function saveRoute(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const form = await readForm(request);
    if (state.busy || !state.loaded) {
      reply(response, 400, 'text/plain; charset=utf-8', 'An action is already running');
      return;
    }
    if (applyForm(form) && state.canSave) void save();
    sendWorkspace(response);
  }

  function applyDraftAction(path: string, form: URLSearchParams): void {
    if (!applyForm(form)) return;
    if (path === '/run') run(false);
    if (path === '/case/add') addCase();
    if (path === '/case/remove') removeCase(form);
  }

  async function draftRoute(
    request: IncomingMessage,
    path: string,
    response: ServerResponse,
  ): Promise<void> {
    const form = await readForm(request);
    if (state.busy === 'save' || (path === '/run' && state.busy)) {
      reply(response, 400, 'text/plain; charset=utf-8', 'An action is already running');
      return;
    }
    if ((path === '/case/add' || path === '/case/remove') && !state.loaded?.casesEditable) {
      reply(response, 400, 'text/plain; charset=utf-8', 'Cases are read-only');
      return;
    }
    applyDraftAction(path, form);
    if (path === '/draft') {
      reply(response, 200, 'text/html; charset=utf-8', draftUpdates(state));
      return;
    }
    sendWorkspace(response);
  }

  async function handlePost(
    request: IncomingMessage,
    path: string,
    response: ServerResponse,
  ): Promise<void> {
    switch (path) {
      case '/stop':
        if (state.busy) {
          stopped = true;
          currentChild?.abort();
        }
        sendWorkspace(response);
        return;
      case '/load':
        void load();
        sendWorkspace(response);
        return;
      case '/save':
        await saveRoute(request, response);
        return;
      case '/run-saved':
        if (!(head && state.needsBase) || state.busy) {
          reply(response, 400, 'text/plain; charset=utf-8', 'Cannot run saved config');
          return;
        }
        run(true);
        sendWorkspace(response);
        return;
      case '/draft':
      case '/run':
      case '/case/add':
      case '/case/remove':
        await draftRoute(request, path, response);
        return;
      default:
        reply(response, 400, 'text/plain; charset=utf-8', 'Unknown route');
    }
  }

  async function handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    secureHeaders(response);
    if (request.headers.host !== address.slice('http://'.length)) {
      reply(response, 403, 'text/plain; charset=utf-8', 'Forbidden');
      return;
    }
    const url = new URL(request.url ?? '/', address);
    const method = request.method ?? '';
    if (method === 'GET' && (await publicResource(url.pathname, response))) return;
    if (!authorized(request, url)) {
      reply(response, 403, 'text/plain; charset=utf-8', 'Forbidden');
      return;
    }
    if (method === 'GET') {
      handleGet(request, url.pathname, response);
      return;
    }
    if (method === 'POST') {
      await handlePost(request, url.pathname, response);
      return;
    }
    reply(response, 400, 'text/plain; charset=utf-8', 'Unknown route');
  }

  const listening = Promise.withResolvers<void>();
  server.once('error', listening.reject);
  server.listen(port, '127.0.0.1', () => listening.resolve());
  await listening.promise;
  server.removeListener('error', listening.reject);
  const socket = server.address();
  if (!socket || typeof socket === 'string') throw new Error('Could not determine server address');
  address = `http://127.0.0.1:${socket.port}`;
  void load();
  return {
    server,
    address,
    token,
    async close() {
      closing = true;
      if (state.busy) stopped = true;
      const closed = Promise.withResolvers<void>();
      server.close((error) => (error ? closed.reject(error) : closed.resolve()));
      currentChild?.abort();
      if (currentChild) await currentChild.done;
      await closed.promise;
    },
  };
}

function formConfig(config: JsonObject, form: URLSearchParams): JsonObject {
  const next = structuredClone(config);
  for (const [index, [key, value]] of Object.entries(Object.entries(config))) {
    next[key] = formConfigValue(key, value, form, `config.${index}`);
  }
  return next;
}

function formConfigValue(
  key: string,
  value: unknown,
  form: URLSearchParams,
  name: string,
): unknown {
  if (typeof value === 'boolean') return form.has(name);
  const text = form.get(name);
  if (typeof value === 'number') {
    if (text === null || text.trim() === '' || !Number.isFinite(Number(text))) {
      throw new Error(`${key} must be a finite number, got ${describeValue(text)}`);
    }
    return Number(text);
  }
  if (text === null) throw new Error(`${key} is missing`);
  if (typeof value === 'string') {
    return text.replace(/\r\n?/g, '\n') === value.replace(/\r\n?/g, '\n') ? value : text;
  }
  return JSON.parse(text) as unknown;
}

function formCases(
  rows: readonly JsonObject[],
  form: URLSearchParams,
  editable: boolean,
): JsonObject[] {
  const cases = structuredClone(rows);
  if (editable) {
    for (const [index, row] of cases.entries()) updateCase(row, index, form);
  }
  return normalizeCases(cases);
}

function updateCase(row: JsonObject, index: number, form: URLSearchParams): void {
  const id = form.get(`case.${index}.id`);
  if (id === null) throw new Error('Case id is missing');
  Object.assign(row, { id });
  for (const part of ['input', 'expected', 'tags']) {
    const text = form.get(`case.${index}.${part}`);
    if (text === null) throw new Error(`Case ${id}: ${part} is missing`);
    if (text.trim() === '' && part !== 'input') delete row[part];
    else row[part] = JSON.parse(text) as unknown;
  }
}

function formSelection(form: URLSearchParams, count: number): number[] {
  const values = form.getAll('selected');
  const selected = values.map((value) => Number(value));
  if (
    values.some((value) => !/^(0|[1-9]\d*)$/.test(value)) ||
    selected.some((index) => !Number.isSafeInteger(index) || index >= count) ||
    new Set(selected).size !== selected.length
  ) {
    throw new Error('Invalid case selection');
  }
  return selected;
}

function formTrials(form: URLSearchParams): number {
  const text = form.get('trials');
  const trials = Number(text);
  if (text === null || text.trim() === '' || !Number.isSafeInteger(trials) || trials < 1) {
    throw new Error(`trials must be an integer >= 1, got ${describeValue(text)}`);
  }
  return trials;
}

async function childResult(
  child: ActionChild,
  onLine: ((line: ChildLine) => void) | undefined,
): Promise<{ result: Extract<ChildLine, { type: 'result' }> | undefined; problem: unknown }> {
  let result: Extract<ChildLine, { type: 'result' }> | undefined;
  let problem: unknown;
  try {
    for await (const line of child.lines) {
      onLine?.(line);
      if (line.type === 'result') result = line;
    }
  } catch (error) {
    problem = error;
  }
  return { result, problem };
}

function actionValue(
  result: Extract<ChildLine, { type: 'result' }> | undefined,
  problem: unknown,
  code: number | null,
  stderr: string,
): ResultValue {
  if (!problem && code === 0 && result?.ok) return result.value;
  let reason = 'Child did not return a result';
  if (problem) reason = errorMessage(problem);
  else if (result && !result.ok) reason = `${result.error.name}: ${result.error.message}`;
  else if (code !== 0) reason = 'Child exited unsuccessfully';
  throw new Error(`${reason}\nChild exit code: ${code ?? 'none'}${stderr ? `\n${stderr}` : ''}`);
}

function secureHeaders(response: ServerResponse): void {
  response.setHeader(
    'Content-Security-Policy',
    "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
  );
  response.setHeader('Referrer-Policy', 'no-referrer');
  response.setHeader('Cache-Control', 'no-store');
  response.setHeader('X-Content-Type-Options', 'nosniff');
}

function reply(
  response: ServerResponse,
  status: number,
  type: string,
  body: string | Buffer,
): void {
  if (response.headersSent) return;
  secureHeaders(response);
  response.writeHead(status, { 'Content-Type': type });
  response.end(body);
}

async function readForm(request: IncomingMessage): Promise<URLSearchParams> {
  if (
    request.headers['content-type']?.split(';', 1)[0]?.trim().toLowerCase() !==
    'application/x-www-form-urlencoded'
  )
    throw new Error('Expected form data');
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of request) {
    const data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string);
    bytes += data.length;
    if (bytes > BODY_LIMIT) throw new Error('Form is too large');
    chunks.push(data);
  }
  return new URLSearchParams(Buffer.concat(chunks).toString('utf8'));
}
