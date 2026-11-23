import { randomBytes, timingSafeEqual } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { html } from '@trialkit/core/internal';
import { readHistory, readTrials, renderReport, summarizeHistory } from 'trialkit';
import {
  canRun,
  draftUpdates,
  gridUpdates,
  page,
  trajectoryPanel,
  workspaceUpdates,
} from '../page/page.js';
import type { PageState } from '../page/state.js';
import { PANEL_BYTES } from '../page/trajectory.js';
import type { Actions } from './actions.js';
import { readForm } from './forms.js';
import type { Workspace } from './run.js';

const STATIC_ROOT = new URL(
  './static/',
  pathToFileURL(createRequire(import.meta.url).resolve('@trialkit/studio/package.json')),
);
const STATIC_FILES = new Map([
  [
    '/static/htmx.min.js',
    { path: new URL('htmx.min.js', STATIC_ROOT), type: 'text/javascript; charset=utf-8' },
  ],
  [
    '/static/studio.js',
    { path: new URL('studio.js', STATIC_ROOT), type: 'text/javascript; charset=utf-8' },
  ],
  [
    '/static/studio.css',
    { path: new URL('studio.css', STATIC_ROOT), type: 'text/css; charset=utf-8' },
  ],
]);

/** Routes authenticated page requests without owning the action or run state. */
export function createRoutes({
  state,
  workspace,
  actions,
  historyPath,
  token,
  address,
}: {
  state: PageState;
  workspace: Workspace;
  actions: Actions;
  historyPath: string;
  token: string;
  address: () => string;
}) {
  const tokenBytes = Buffer.from(token, 'hex');
  const reports = new Map<string, string>();
  let lastDraft: { tab: string; from: number; to: number } | undefined;

  function matches(candidate: string | undefined): boolean {
    const valid = typeof candidate === 'string' && /^[a-f0-9]{64}$/.test(candidate);
    const value = valid ? Buffer.from(candidate, 'hex') : Buffer.alloc(32);
    return timingSafeEqual(tokenBytes, value) && valid;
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
    const found = history.runs.find((item) => item.runId === runId);
    if (!found) {
      reply(response, 400, 'text/plain; charset=utf-8', 'Run not found');
      return true;
    }
    const summary = summarizeHistory([found], { by: [] });
    reply(
      response,
      200,
      'text/html; charset=utf-8',
      renderReport(summary, 'html', await readTrials([found])),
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
      request.headers.origin === address() && request.headers['sec-fetch-site'] === 'same-origin'
    );
  }

  function sendWorkspace(response: ServerResponse, version = state.version): void {
    reply(response, 200, 'text/html; charset=utf-8', workspaceUpdates({ ...state, version }));
  }

  function sendWorkspaceGet(request: IncomingMessage, response: ServerResponse): void {
    // Keep the loading Stop button mounted until the child finishes.
    if (!state.loaded && state.busy === 'load' && request.headers['hx-request'] === 'true') {
      reply(response, 204, 'text/html; charset=utf-8', '');
      return;
    }
    sendWorkspace(response);
  }

  function sendTrajectory(url: URL, response: ServerResponse): void {
    const fragment = trajectoryPanel(state, url.searchParams);
    if (fragment === undefined) {
      reply(response, 400, 'text/plain; charset=utf-8', 'Unknown trial');
      return;
    }
    if (Buffer.byteLength(fragment) > PANEL_BYTES) {
      reply(response, 400, 'text/plain; charset=utf-8', 'Trajectory panel exceeds 64 KiB');
      return;
    }
    reply(response, 200, 'text/html; charset=utf-8', fragment);
  }

  function sendReportLink(url: URL, response: ServerResponse): void {
    const side = url.searchParams.get('side');
    const runId = side === 'saved' || side === 'draft' ? state.pair?.[side].runId : state.headId;
    if (!runId || (side !== null && side !== 'saved' && side !== 'draft')) {
      reply(response, 400, 'text/plain; charset=utf-8', 'No completed run');
      return;
    }
    if (reports.size >= 32) {
      const oldest = reports.keys().next().value;
      if (oldest !== undefined) reports.delete(oldest);
    }
    const id = randomBytes(32).toString('hex');
    reports.set(id, runId);
    reply(
      response,
      200,
      'text/html; charset=utf-8',
      html`<a href="/report/${id}" target="_blank" rel="noopener noreferrer">Open trial detail</a>`
        .text,
    );
  }

  function handleGet(request: IncomingMessage, url: URL, response: ServerResponse): void {
    switch (url.pathname) {
      case '/':
        reply(response, 200, 'text/html; charset=utf-8', page(token, state));
        return;
      case '/workspace':
        sendWorkspaceGet(request, response);
        return;
      case '/grid':
        reply(
          response,
          200,
          'text/html; charset=utf-8',
          gridUpdates(
            state,
            url.searchParams.get('busy'),
            url.searchParams.get('version'),
            workspace.discoveredVersion !== undefined &&
              state.version === workspace.discoveredVersion.to &&
              url.searchParams.get('version') === String(workspace.discoveredVersion.from),
          ),
        );
        return;
      case '/trajectory':
        sendTrajectory(url, response);
        return;
      case '/report-link':
        sendReportLink(url, response);
        return;
      default:
        reply(response, 400, 'text/plain; charset=utf-8', 'Unknown route');
    }
  }

  function currentForm(
    form: URLSearchParams,
    response: ServerResponse,
    resetTab?: string,
  ): boolean {
    const versions = form.getAll('version');
    if (versions.length === 1) {
      if (versions[0] === String(state.version)) return true;
      if (
        resetTab !== undefined &&
        lastDraft?.tab === resetTab &&
        lastDraft.to === state.version &&
        versions[0] === String(lastDraft.from)
      ) {
        return true;
      }
    }
    reply(response, 409, 'text/plain; charset=utf-8', 'This tab is stale. Reload before editing.');
    return false;
  }

  async function readOpenForm(request: IncomingMessage): Promise<URLSearchParams> {
    const form = await readForm(request);
    if (actions.closing) throw new Error('Studio is closing');
    return form;
  }

  function draftIsBusy(path: string): boolean {
    return (
      state.busy === 'save' ||
      (state.busy !== undefined && (path === '/run' || path === '/run-pair'))
    );
  }

  async function saveRoute(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const form = await readOpenForm(request);
    if (state.busy || !state.loaded) {
      reply(response, 400, 'text/plain; charset=utf-8', 'An action is already running');
      return;
    }
    if (!currentForm(form, response)) return;
    if (workspace.applyForm(form) && state.canSave) void workspace.save();
    sendWorkspace(response);
  }

  async function applyDraftAction(
    request: IncomingMessage,
    path: string,
    form: URLSearchParams,
  ): Promise<number> {
    const previous = state.version;
    if (path !== '/draft') lastDraft = undefined;
    const applied = workspace.applyForm(form);
    const version = state.version;
    if (path === '/draft') rememberDraft(request, previous, version);
    if (!applied) return version;
    if (path === '/run') workspace.run();
    if (path === '/run-pair') await workspace.runPair();
    if (path === '/case/add') workspace.addCase();
    if (path === '/case/remove') workspace.removeCase(form);
    return version;
  }

  function rememberDraft(request: IncomingMessage, from: number, to: number): void {
    const tab = request.headers['x-studio-tab'];
    if (typeof tab !== 'string' || tab === '' || to !== from + 1 || state.version !== to) {
      lastDraft = undefined;
      return;
    }
    lastDraft = { tab, from, to };
  }

  async function draftRoute(
    request: IncomingMessage,
    path: string,
    response: ServerResponse,
  ): Promise<void> {
    const form = await readOpenForm(request);
    if (draftIsBusy(path)) {
      reply(response, 400, 'text/plain; charset=utf-8', 'An action is already running');
      return;
    }
    if ((path === '/case/add' || path === '/case/remove') && !state.loaded?.casesEditable) {
      reply(response, 400, 'text/plain; charset=utf-8', 'Cases are read-only');
      return;
    }
    if (!currentForm(form, response)) return;
    const wasRunnable = canRun(state);
    const version = await applyDraftAction(request, path, form);
    try {
      await workspace.refreshReuse();
    } catch (error) {
      workspace.appendError(error);
    }
    if (path === '/draft') {
      reply(
        response,
        200,
        'text/html; charset=utf-8',
        draftUpdates({ ...state, version }, wasRunnable),
      );
      return;
    }
    sendWorkspace(response, version);
  }

  async function resetRoute(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const form = await readOpenForm(request);
    if (state.busy || !state.loaded) {
      reply(response, 400, 'text/plain; charset=utf-8', 'An action is already running');
      return;
    }
    const tab = request.headers['x-studio-tab'];
    if (!currentForm(form, response, typeof tab === 'string' && tab !== '' ? tab : undefined))
      return;
    lastDraft = undefined;
    await workspace.reset(form);
    sendWorkspace(response);
  }

  async function handlePost(
    request: IncomingMessage,
    path: string,
    response: ServerResponse,
  ): Promise<void> {
    switch (path) {
      case '/stop':
        actions.stop();
        sendWorkspace(response);
        return;
      case '/load':
        void workspace.load();
        sendWorkspace(response);
        return;
      case '/save':
        await saveRoute(request, response);
        return;
      case '/reset':
        await resetRoute(request, response);
        return;
      case '/draft':
      case '/run':
      case '/run-pair':
      case '/case/add':
      case '/case/remove':
        await draftRoute(request, path, response);
        return;
      default:
        reply(response, 400, 'text/plain; charset=utf-8', 'Unknown route');
    }
  }

  async function handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    if (request.headers.host !== address().slice('http://'.length)) {
      reply(response, 403, 'text/plain; charset=utf-8', 'Forbidden');
      return;
    }
    const url = new URL(request.url ?? '/', address());
    const method = request.method ?? '';
    if (method === 'GET' && (await publicResource(url.pathname, response))) return;
    if (!authorized(request, url)) {
      reply(response, 403, 'text/plain; charset=utf-8', 'Forbidden');
      return;
    }
    if (method === 'GET') {
      handleGet(request, url, response);
      return;
    }
    if (method === 'POST') {
      await handlePost(request, url.pathname, response);
      return;
    }
    reply(response, 400, 'text/plain; charset=utf-8', 'Unknown route');
  }

  return handle;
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

export function reply(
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
