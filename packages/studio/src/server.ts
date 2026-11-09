import { randomBytes, timingSafeEqual } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { join, resolve } from 'node:path';
import { clearTimeout, setTimeout } from 'node:timers';
import { readRuns } from '@trialkit/core/node';
import { canonicalJson, describeValue, errorMessage } from '@trialkit/core/util';
import { type HistoryRun, readHistory, readTrials, renderReport, summarizeHistory } from 'trialkit';
import { comparePair, findReusableSavedRun, type StudioComparison } from './compare.js';
import { normalizeCases } from './diff.js';
import { html } from './html.js';
import {
  canRun,
  draftUpdates,
  gridUpdates,
  type PageState,
  page,
  trajectoryPanel,
  workspaceUpdates,
} from './page.js';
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

interface RunDraft {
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
    singleRunRequested: false,
    busy: undefined,
    error: undefined,
    form: undefined,
    headId: undefined,
    reusableSavedRun: false,
    policyCurrent: true,
    policyFromRun: false,
    notice: undefined,
    runStale: false,
    canSave: false,
  };
  let headKey: string | undefined;
  let shownKey: string | undefined;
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
    state.notice = undefined;
    try {
      if (state.loaded) {
        await reloadSavedPolicy();
        updateCanSave();
      } else {
        const loaded = (await action({ protocol: 1, action: 'load' })) as LoadValue;
        state.policyFromRun = loaded.policy === null;
        state.loaded = structuredClone(loaded);
        state.config = structuredClone(loaded.config);
        state.cases =
          loaded.casesFromRun && loaded.cases.length === 0 ? [] : normalizeCases(loaded.cases);
        state.selected = state.cases.map((_, index) => index);
        state.trials = loaded.policy?.trials ?? 1;
        state.form = undefined;
      }
      await refreshReuse();
      state.notice = 'Loaded.';
    } catch (error) {
      state.error = errorMessage(error);
    } finally {
      state.busy = undefined;
    }
  }

  function draftKey(): string {
    return canonicalJson({
      config: state.config,
      cases: state.cases.length === 0 ? [] : normalizeCases(state.cases),
      selected: state.selected,
      trials: state.trials,
    });
  }

  function updateCanSave(): void {
    const key = state.form === undefined ? draftKey() : undefined;
    state.canSave = state.policyCurrent && headKey !== undefined && headKey === key;
    state.runStale = shownKey !== undefined && shownKey !== key;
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
      state.notice = undefined;
      updateCanSave();
      return true;
    } catch (error) {
      state.form = form;
      state.error = errorMessage(error);
      state.canSave = false;
      state.runStale = shownKey !== undefined;
      return false;
    }
  }

  async function savedRuns(): Promise<HistoryRun[]> {
    try {
      return (await readHistory([historyPath])).runs;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw error;
    }
  }

  function reusableRun(
    runs: readonly HistoryRun[],
    draft: Pick<RunDraft, 'loaded' | 'loadedCases' | 'selection' | 'trials'>,
  ): HistoryRun | undefined {
    return findReusableSavedRun(runs, {
      evalName: draft.loaded.evalName,
      savedConfig: draft.loaded.config,
      loadedCases: draft.loadedCases,
      selection: draft.selection,
      trials: draft.trials,
    });
  }

  async function refreshReuse(): Promise<void> {
    if (!state.loaded || state.form || !state.policyCurrent) {
      state.reusableSavedRun = false;
      return;
    }
    let runs: HistoryRun[];
    try {
      runs = await savedRuns();
    } catch (error) {
      state.reusableSavedRun = false;
      throw error;
    }
    const loaded = state.loaded;
    if (!loaded || state.form || !state.policyCurrent) {
      state.reusableSavedRun = false;
      return;
    }
    const selection = state.selected
      .map((index) => state.cases[index])
      .filter((row): row is JsonObject => row !== undefined);
    state.reusableSavedRun =
      reusableRun(runs, { loaded, loadedCases: loaded.cases, selection, trials: state.trials }) !==
      undefined;
  }

  function makeRunDraft(loaded: LoadValue): RunDraft {
    const config = structuredClone(state.config);
    const cases = structuredClone(state.cases);
    const selection = structuredClone(
      state.selected
        .map((index) => cases[index])
        .filter((row): row is JsonObject => row !== undefined),
    );
    return {
      loaded,
      config,
      cases,
      loadedCases: structuredClone(loaded.cases),
      selection,
      trials: state.trials,
      key: draftKey(),
    };
  }

  function discoveringRun(draft: RunDraft): boolean {
    return draft.loaded.casesFromRun === true && draft.cases.length === 0;
  }

  function run(): void {
    if (!state.loaded || state.busy) return;
    const draft = makeRunDraft(state.loaded);
    if (draft.selection.length === 0 && !discoveringRun(draft)) {
      state.error = 'Select at least one case.';
      return;
    }
    state.busy = 'run';
    stopped = false;
    expired = false;
    state.error = undefined;
    state.notice = undefined;
    shownKey = draft.key;
    state.runStale = false;
    state.events = [];
    state.runCases = discoveringRun(draft) ? [] : draft.selection;
    state.singleRunRequested = true;
    delete state.pair;
    state.canSave = false;
    state.headId = undefined;
    headKey = undefined;
    void executeRun(draft);
  }

  function recordHead(draft: RunDraft, runId: string): void {
    headKey = draft.key;
    state.headId = runId;
  }

  function runError(error: unknown): void {
    state.error = stopped ? 'Run stopped.' : errorMessage(error);
    headKey = undefined;
    state.headId = undefined;
    state.canSave = false;
  }

  async function historyRun(runId: string): Promise<HistoryRun> {
    const history = await readHistory([historyPath]);
    const found = history.runs.find((item) => item.runId === runId);
    if (!found) throw new Error('Run was not found in history');
    return found;
  }

  async function requireCompleted(runId: string): Promise<HistoryRun> {
    const completed = await historyRun(runId);
    if (!completed.completed || completed.stoppedBy !== undefined) {
      throw new Error('Run did not complete without stopping early');
    }
    return completed;
  }

  async function runSide(
    draft: RunDraft,
    config: JsonObject,
    events: PageState['events'],
  ): Promise<RunValue> {
    const discovered = discoveringRun(draft) ? new Set<string>() : undefined;
    return (await action(
      {
        protocol: 1,
        action: 'run',
        config,
        cases: draft.selection,
        allCases: draft.cases,
        trials: draft.trials,
        dir: 'eval-studio',
        ...(draft.loaded.casesFromRun && { casesFromRun: true }),
      },
      (line) => {
        if (line.type !== 'event') return;
        events.push(line.event);
        const event = line.event;
        if (
          discovered &&
          (event.type === 'CaseStarted' || event.type === 'CaseCompleted') &&
          !discovered.has(event.caseId)
        ) {
          discovered.add(event.caseId);
          state.runCases.push({ id: event.caseId });
        }
      },
    )) as RunValue;
  }

  function learnRun(draft: RunDraft, result: RunValue, events: PageState['events']): void {
    const started = events.find((event) => event.type === 'RunStarted');
    if (started && (!draft.loaded.policy || state.policyFromRun)) {
      draft.loaded.policy = started.policy;
      draft.loaded.evalName = started.evalName;
    }
    if (!(draft.loaded.casesFromRun && result.cases)) return;
    const discovery = draft.cases.length === 0;
    const previous = new Map(state.cases.map((row) => [row['id'], row]));
    const order = new Map(state.cases.map((row, index) => [row['id'], index]));
    const ran = new Set<string>();
    for (const event of events) {
      if (event.type === 'Attachment' && event.name === 'run') ran.add(event.caseId);
    }
    const selected = new Set(state.selected.map((index) => state.cases[index]?.['id']));
    const cases = normalizeCases(result.cases).map((row) => {
      const id = row['id'];
      const old = previous.get(id);
      return old && typeof id === 'string' && !ran.has(id)
        ? { ...old, ...row, input: old['input'] }
        : row;
    });
    cases.sort((a, b) => (order.get(a['id']) ?? order.size) - (order.get(b['id']) ?? order.size));
    draft.loaded.cases = structuredClone(cases);
    if (discovery) {
      draft.cases = cases;
      draft.selection = structuredClone(cases);
      draft.loadedCases = structuredClone(cases);
      draft.key = canonicalJson({
        config: draft.config,
        cases,
        selected: cases.map((_, index) => index),
        trials: draft.trials,
      });
      shownKey = draft.key;
      state.runCases = draft.selection;
    }
    state.cases = structuredClone(cases);
    state.selected = cases.flatMap((row, index) =>
      discovery || selected.has(row['id']) ? [index] : [],
    );
  }

  function appendError(error: unknown): void {
    const message = errorMessage(error);
    state.error = state.error === undefined ? message : `${state.error}\n${message}`;
  }

  async function finishRun(reuseChecked: boolean): Promise<void> {
    try {
      if (!(reuseChecked || closing)) await refreshReuse();
    } catch (error) {
      appendError(error);
    } finally {
      state.busy = undefined;
    }
  }

  async function executeRun(draft: RunDraft): Promise<void> {
    let reuseChecked = false;
    try {
      const result = await runSide(draft, draft.config, state.events);
      if (stopped) throw new Error('Run stopped.');
      await requireCompleted(result.runId);
      learnRun(draft, result, state.events);
      recordHead(draft, result.runId);
      reuseChecked = true;
      await refreshReuse();
      if (stopped) throw new Error('Run stopped.');
      state.notice = 'Run completed.';
      updateCanSave();
    } catch (error) {
      runError(error);
    } finally {
      await finishRun(reuseChecked);
    }
  }

  async function runPair(): Promise<void> {
    if (!state.loaded || state.busy) return;
    const draft = makeRunDraft(state.loaded);
    if (draft.selection.length === 0) {
      state.error = 'Select at least one case before comparing.';
      return;
    }
    const savedConfig = structuredClone(state.loaded.config);
    const pair: NonNullable<PageState['pair']> = {
      saved: { events: [], cases: draft.selection },
      draft: { events: [], cases: draft.selection },
    };
    state.busy = 'pair-saved';
    stopped = false;
    expired = false;
    state.error = undefined;
    state.notice = undefined;
    shownKey = draft.key;
    state.runStale = false;
    state.events = pair.draft.events;
    state.runCases = draft.selection;
    state.pair = pair;
    state.singleRunRequested = false;
    state.headId = undefined;
    state.canSave = false;
    headKey = undefined;
    const { promise: decided, resolve: decisionMade } = Promise.withResolvers<void>();
    void executePair(draft, savedConfig, pair, decisionMade);
    await decided;
  }

  async function savedEvents(
    saved: HistoryRun,
    selection: readonly JsonObject[],
  ): Promise<PageState['events'] | undefined> {
    const ids = new Set(selection.map((row) => row['id']));
    try {
      for await (const recorded of readRuns([saved.file], { attachments: ['run'] })) {
        const found = recorded.runs.find((item) => item.runId === saved.runId && item.complete);
        if (found) {
          return [
            ...found.events.filter((event) => !('caseId' in event) || ids.has(event.caseId)),
            ...found.attachments.filter((event) => ids.has(event.caseId)),
          ];
        }
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    return undefined;
  }

  async function runSavedSide(
    draft: RunDraft,
    savedConfig: JsonObject,
    pair: NonNullable<PageState['pair']>,
    decisionMade: () => void,
  ): Promise<HistoryRun | { refused: string }> {
    try {
      const reusable = reusableRun(await savedRuns(), draft);
      if (stopped) throw new Error('Run stopped.');
      if (reusable) {
        const events = await savedEvents(reusable, draft.selection);
        if (stopped) throw new Error('Run stopped.');
        if (events) {
          pair.saved.events = events;
          pair.saved.runId = reusable.runId;
          pair.savedSide = { runId: reusable.runId, time: reusable.time, reused: true };
          state.busy = 'pair-draft';
          decisionMade();
          return reusable;
        }
      }
      decisionMade();
      const result = await runSide(draft, savedConfig, pair.saved.events);
      pair.saved.runId = result.runId;
      const saved = await historyRun(result.runId);
      pair.savedSide = { runId: saved.runId, time: saved.time, reused: false };
      return saved;
    } catch (error) {
      decisionMade();
      return { refused: `Saved run failed: ${errorMessage(error)}` };
    }
  }

  function pairComparison(
    saved: HistoryRun | { refused: string },
    draftRun: HistoryRun,
    draft: RunDraft,
  ): StudioComparison | { refused: string } {
    if ('refused' in saved) return saved;
    const ids = new Set(draft.selection.map((row) => row['id']));
    const sameCaseSet =
      saved.cases.length === ids.size && saved.cases.every(({ caseId }) => ids.has(caseId));
    const selectionEdited =
      !sameCaseSet ||
      draft.selection.length !== draft.cases.length ||
      canonicalJson(draft.cases) !== canonicalJson(normalizeCases(draft.loadedCases));
    const cases = saved.cases.filter(({ caseId }) => ids.has(caseId));
    const selectedSaved = {
      ...saved,
      cases,
      checks: sameCaseSet ? saved.checks : [],
      dataset: { ...saved.dataset, size: saved.dataset.size - (saved.cases.length - cases.length) },
    };
    return comparePair(selectedSaved, sameCaseSet ? draftRun : { ...draftRun, checks: [] }, {
      total: draft.cases.length,
      selectionEdited,
    });
  }

  async function executePair(
    draft: RunDraft,
    savedConfig: JsonObject,
    pair: NonNullable<PageState['pair']>,
    decisionMade: () => void,
  ): Promise<void> {
    let reuseChecked = false;
    try {
      const saved = await runSavedSide(draft, savedConfig, pair, decisionMade);
      if (stopped) throw new Error('Run stopped.');
      state.busy = 'pair-draft';
      const result = await runSide(draft, draft.config, pair.draft.events);
      pair.draft.runId = result.runId;
      const draftRun = await historyRun(result.runId);
      if (stopped) throw new Error('Run stopped.');
      if (draftRun.completed && draftRun.stoppedBy === undefined) {
        learnRun(draft, result, pair.draft.events);
        recordHead(draft, result.runId);
        updateCanSave();
      }
      pair.comparison = pairComparison(saved, draftRun, draft);
      reuseChecked = true;
      await refreshReuse();
      state.notice =
        'refused' in pair.comparison ? 'Comparison unavailable.' : 'Comparison completed.';
    } catch (error) {
      const reason = stopped
        ? 'Run stopped.'
        : `Run of your changes failed: ${errorMessage(error)}`;
      state.error = reason;
      pair.comparison = { refused: reason };
    } finally {
      decisionMade();
      await finishRun(reuseChecked);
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
    if (!loaded.casesEditable) return false;
    const nextCases = normalizeCases(state.cases);
    const loadedCases = normalizeCases(loaded.cases);
    if (canonicalJson(nextCases) === canonicalJson(loadedCases)) {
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
    state.policyFromRun = loaded.policy === null;
    loaded.cases =
      loaded.casesFromRun && loaded.cases.length === 0 ? [] : normalizeCases(loaded.cases);
    if (loaded.casesFromRun && state.loaded?.casesFromRun) {
      loaded.cases = state.loaded.cases;
    }
    if (!loaded.policy && state.loaded?.policy) {
      loaded.policy = state.loaded.policy;
      loaded.evalName = state.loaded.evalName;
    }
    state.loaded = loaded;
    state.policyCurrent = true;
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
      await refreshReuse();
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
    state.notice = undefined;
    let problem: string | undefined;
    try {
      const result = await writeDraft(loaded);
      problem = await reloadAfterSave(result.wrote, result.problem);
      problem = await refreshAfterSave(problem);
      if (result.wrote && problem === undefined) state.notice = 'Saved.';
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
    reply(response, 200, 'text/html; charset=utf-8', workspaceUpdates(state));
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
    if (Buffer.byteLength(fragment) > 64 * 1024) {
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
          gridUpdates(state, url.searchParams.get('busy')),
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

  async function applyDraftAction(path: string, form: URLSearchParams): Promise<void> {
    if (!applyForm(form)) return;
    if (path === '/run') run();
    if (path === '/run-pair') await runPair();
    if (path === '/case/add') addCase();
    if (path === '/case/remove') removeCase(form);
  }

  async function draftRoute(
    request: IncomingMessage,
    path: string,
    response: ServerResponse,
  ): Promise<void> {
    const form = await readForm(request);
    if (state.busy === 'save' || ((path === '/run' || path === '/run-pair') && state.busy)) {
      reply(response, 400, 'text/plain; charset=utf-8', 'An action is already running');
      return;
    }
    if ((path === '/case/add' || path === '/case/remove') && !state.loaded?.casesEditable) {
      reply(response, 400, 'text/plain; charset=utf-8', 'Cases are read-only');
      return;
    }
    const wasRunnable = canRun(state);
    await applyDraftAction(path, form);
    try {
      await refreshReuse();
    } catch (error) {
      appendError(error);
    }
    if (path === '/draft') {
      reply(response, 200, 'text/html; charset=utf-8', draftUpdates(state, wasRunnable));
      return;
    }
    sendWorkspace(response);
  }

  async function resetRoute(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const form = await readForm(request);
    if (state.busy || !state.loaded) {
      reply(response, 400, 'text/plain; charset=utf-8', 'An action is already running');
      return;
    }
    const selected = new Set(
      formSelection(form, state.cases.length).map((index) =>
        state.loaded?.casesEditable
          ? (form.get(`case.${index}.id`) ?? state.cases[index]?.['id'])
          : state.cases[index]?.['id'],
      ),
    );
    state.config = structuredClone(state.loaded.config);
    state.cases = state.loaded.cases.length === 0 ? [] : normalizeCases(state.loaded.cases);
    state.selected = state.cases.flatMap((row, index) => (selected.has(row['id']) ? [index] : []));
    state.form = undefined;
    state.error = undefined;
    state.notice = 'Reset to saved.';
    updateCanSave();
    await refreshReuse();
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
      handleGet(request, url, response);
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
  return cases.length === 0 && !editable ? [] : normalizeCases(cases);
}

function updateCase(row: JsonObject, index: number, form: URLSearchParams): void {
  const id = form.get(`case.${index}.id`);
  if (id === null) throw new Error('Case id is missing');
  Object.assign(row, { id });
  for (const part of ['input', 'expected', 'tags']) {
    const text = form.get(`case.${index}.${part}`);
    if (text === null) throw new Error(`Case ${id}: ${part} is missing`);
    const previous = row[part];
    if (typeof previous === 'string' && part !== 'tags') {
      row[part] =
        text.replace(/\r\n?/g, '\n') === previous.replace(/\r\n?/g, '\n') ? previous : text;
    } else if (text.trim() === '' && part !== 'input') delete row[part];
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
