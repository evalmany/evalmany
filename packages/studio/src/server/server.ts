import { randomBytes, timingSafeEqual } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { html, MAX_TIMER_MS } from '@trialkit/core/internal';
import { readRuns } from '@trialkit/core/node';
import { canonicalJson, describeValue, errorMessage } from '@trialkit/core/util';
import { type HistoryRun, readHistory, readTrials, renderReport, summarizeHistory } from 'trialkit';
import { selectedDatasetHash } from '../case-hash.js';
import type { StudioComparison } from '../comparison-result.js';
import {
  canRun,
  draftUpdates,
  gridUpdates,
  type PageState,
  page,
  trajectoryPanel,
  workspaceUpdates,
} from '../page/page.js';
import { PANEL_BYTES } from '../page/trajectory.js';
import { DEFAULT_RUN_TIMEOUT_MS, RUN_GRACE_MS } from '../process.js';
import type {
  ChildLine,
  JsonObject,
  LoadValue,
  ResultValue,
  RunValue,
  StudioRequest,
} from '../protocol.js';
import { loadValue, runValue, savedValue } from '../result.js';
import { normalizeCases } from '../value-diff.js';
import { comparePair, findReusableSavedRun, stoppedText } from './saved-run.js';
import { type ActionChild, spawnAction } from './spawn.js';

const BODY_LIMIT = 16 * 1024 * 1024;
const ACTION_TIMEOUT_MS = 60_000;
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

interface RunSnapshot {
  loaded: LoadValue;
  config: JsonObject;
  loadedCases: JsonObject[];
  cases: JsonObject[];
  selection: JsonObject[];
  trials: number;
  key: string;
}

type RunActionRequest = Omit<Extract<StudioRequest, { action: 'run' }>, 'tempDir'>;
type ActionRequest = Exclude<StudioRequest, { action: 'run' }> | RunActionRequest;

class TempCleanupError extends Error {}

async function removeTempDir(tempDir: string, failure: unknown): Promise<void> {
  try {
    await rm(tempDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  } catch (error) {
    throw new TempCleanupError(
      `Could not remove temporary directory ${tempDir}: ${errorMessage(error)}`,
      { cause: failure ?? error },
    );
  }
}

export interface StudioServer {
  server: Server;
  address: string;
  token: string;
  initialLoad: Promise<string | undefined>;
  close(): Promise<void>;
}

/** Starts the local server; loading user code happens in a child after it listens. */
export async function startStudio(
  file: string,
  {
    port = 0,
    actionTimeoutMs = ACTION_TIMEOUT_MS,
  }: { port?: number; actionTimeoutMs?: number } = {},
): Promise<StudioServer> {
  const studioFile = resolve(file);
  const historyPath = resolve('eval-studio');
  const token = randomBytes(32).toString('hex');
  const tokenBytes = Buffer.from(token, 'hex');
  const reports = new Map<string, string>();
  const state: PageState = {
    loaded: undefined,
    config: {},
    cases: [],
    selected: [],
    trials: 1,
    version: 0,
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
  let activeAction: Promise<void> | undefined;
  let closeCleanupError: TempCleanupError | undefined;
  let stopped = false;
  let expired = false;
  let activeTimeoutMs = actionTimeoutMs;
  let closing = false;
  let address = '';
  let cachedRuns: HistoryRun[] | undefined;
  let discoveredVersion: { from: number; to: number } | undefined;
  let lastDraft: { tab: string; from: number; to: number } | undefined;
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

  function action(request: Extract<StudioRequest, { action: 'load' }>): Promise<LoadValue>;
  function action(request: RunActionRequest, onLine?: (line: ChildLine) => void): Promise<RunValue>;
  function action(request: Extract<StudioRequest, { action: 'save' }>): Promise<{ saved: true }>;
  function action(
    request: ActionRequest,
    onLine?: (line: ChildLine) => void,
  ): Promise<ResultValue> {
    const running = executeAction(request, onLine);
    const settled = running.then(
      () => {},
      (error: unknown) => {
        if (closing && error instanceof TempCleanupError) closeCleanupError = error;
      },
    );
    activeAction = settled;
    void settled.then(() => {
      if (activeAction === settled) activeAction = undefined;
    });
    return running;
  }

  async function executeAction(
    request: ActionRequest,
    onLine: ((line: ChildLine) => void) | undefined,
  ): Promise<ResultValue> {
    if (stopped) throw new Error(interruptionMessage());
    if (request.action !== 'run') return actionChild(request, onLine);
    const tempDir = await mkdtemp(resolve(tmpdir(), 'trialkit-studio-'));
    let failure: unknown;
    try {
      return await actionChild({ ...request, tempDir }, onLine);
    } catch (error) {
      failure = error;
      throw error;
    } finally {
      await removeTempDir(tempDir, failure);
    }
  }

  async function actionChild(
    request: StudioRequest,
    onLine: ((line: ChildLine) => void) | undefined,
  ): Promise<ResultValue> {
    if (stopped) throw new Error(interruptionMessage());
    const child = spawnAction(studioFile, request);
    currentChild = child;
    activeTimeoutMs = request.action === 'run' ? DEFAULT_RUN_TIMEOUT_MS : actionTimeoutMs;
    const expire = () => {
      expired = true;
      child.abort();
    };
    // Until a run announces its limit, this deadline bounds the import and the setup of the file.
    let deadline = setTimeout(expire, activeTimeoutMs);
    let announced = false;
    let started = false;
    const armRunDeadline = () => {
      clearTimeout(deadline);
      deadline = setTimeout(expire, Math.min(activeTimeoutMs + RUN_GRACE_MS, MAX_TIMER_MS));
    };
    const updateDeadline = (line: ChildLine) => {
      if (stopped || expired) return;
      if (line.type === 'timeout') {
        activeTimeoutMs = line.ms;
        announced = true;
        armRunDeadline();
        return;
      }
      if (line.type !== 'event' || line.event.type !== 'RunStarted' || started) return;
      started = true;
      if (announced) armRunDeadline();
    };
    try {
      const { result, problem } = await childResult(child, (line) => {
        updateDeadline(line);
        onLine?.(line);
      });
      const { code, stderr } = await child.done;
      if ((stopped || expired) && !successfulSave(request.action, result, problem, code)) {
        throw new Error(
          `${interruptionMessage()}\nChild exit code: ${code ?? 'none'}${stderr ? `\n${stderr}` : ''}`,
        );
      }
      return validatedActionValue(request.action, actionValue(result, problem, code, stderr));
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
      : `${name} timed out after ${activeTimeoutMs / 1_000} seconds.`;
  }

  function requireNoInterruption(): void {
    if (stopped || expired) throw new Error(interruptionMessage());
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
        const loaded = await action({ protocol: 1, action: 'load' });
        const cases =
          loaded.casesFromRun && loaded.cases.length === 0 ? [] : normalizeCases(loaded.cases);
        const trials = loaded.policy?.trials ?? 1;
        ensureFormFits(loaded.config, cases, loaded.casesEditable, trials);
        state.policyFromRun = loaded.policy === null;
        state.loaded = structuredClone(loaded);
        state.config = structuredClone(loaded.config);
        state.cases = cases;
        state.selected = cases.map((_, index) => index);
        state.trials = trials;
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

  function changesKey(): string {
    return canonicalJson({
      config: state.config,
      cases: state.cases.length === 0 ? [] : normalizeCases(state.cases),
      selected: state.selected,
      trials: state.trials,
    });
  }

  function updateCanSave(): void {
    const key = state.form === undefined ? changesKey() : undefined;
    state.canSave = state.policyCurrent && headKey !== undefined && headKey === key;
    state.runStale = shownKey !== undefined && shownKey !== key;
  }

  function applyForm(form: URLSearchParams): boolean {
    if (!state.loaded) return false;
    state.version++;
    discoveredVersion = undefined;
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
    if (cachedRuns !== undefined) return cachedRuns;
    try {
      cachedRuns = (await readHistory([historyPath])).runs;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      cachedRuns = [];
    }
    return cachedRuns;
  }

  function reusableRun(
    runs: readonly HistoryRun[],
    draft: Pick<RunSnapshot, 'loaded' | 'loadedCases' | 'selection' | 'trials'>,
  ): HistoryRun | undefined {
    return findReusableSavedRun(runs, {
      evalName: draft.loaded.evalName,
      savedConfig: draft.loaded.config,
      loadedCases: draft.loadedCases,
      selection: draft.selection,
      trials: draft.trials,
      policy: draft.loaded.policy,
      scorers: draft.loaded.scorers,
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

  function makeRunSnapshot(loaded: LoadValue): RunSnapshot {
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
      key: changesKey(),
    };
  }

  function discoveringRun(draft: RunSnapshot): boolean {
    return draft.loaded.casesFromRun === true && draft.cases.length === 0;
  }

  function run(): void {
    if (!state.loaded || state.busy) return;
    const draft = makeRunSnapshot(state.loaded);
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

  function recordHead(draft: RunSnapshot, runId: string): void {
    headKey = draft.key;
    state.headId = runId;
  }

  function runError(error: unknown): void {
    state.error =
      stopped && !(error instanceof TempCleanupError) ? 'Run stopped.' : errorMessage(error);
    headKey = undefined;
    state.headId = undefined;
    state.canSave = false;
  }

  async function historyFile(runFile: string): Promise<HistoryRun[]> {
    const path = relative(historyPath, runFile);
    if (
      !isAbsolute(runFile) ||
      path === '' ||
      path === '..' ||
      path.startsWith(`..${sep}`) ||
      isAbsolute(path)
    ) {
      throw new Error('Child returned a run file outside the history folder');
    }
    const history = await readHistory([runFile]);
    if (cachedRuns !== undefined) {
      cachedRuns = [...cachedRuns.filter((item) => item.file !== runFile), ...history.runs];
    }
    return history.runs;
  }

  async function historyRun(result: Pick<RunValue, 'runId' | 'file'>): Promise<HistoryRun> {
    const found = (await historyFile(result.file)).find((item) => item.runId === result.runId);
    if (!found) throw new Error('Run was not found in its history file');
    return found;
  }

  async function requireCompleted(result: RunValue): Promise<HistoryRun> {
    const completed = await historyRun(result);
    if (!completed.completed) throw new Error('Run did not complete');
    if (completed.stoppedBy !== undefined) {
      throw new Error(`Run ${stoppedText(completed.stoppedBy)}.`);
    }
    if (completed.outcomes.error > 0 || completed.errors > 0) {
      throw new Error('Run had an error case or trial');
    }
    return completed;
  }

  async function runSide(
    draft: RunSnapshot,
    config: JsonObject,
    events: PageState['events'],
  ): Promise<RunValue> {
    const discovered = discoveringRun(draft) ? new Set<string>() : undefined;
    return action(
      {
        protocol: 1,
        action: 'run',
        config,
        cases: draft.selection,
        allCases: draft.cases,
        trials: draft.trials,
        dir: historyPath,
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
    );
  }

  function storeDiscoveredRows(cases: JsonObject[], selected: number[]): void {
    if (
      canonicalJson(state.cases) !== canonicalJson(cases) ||
      canonicalJson(state.selected) !== canonicalJson(selected)
    ) {
      const from = state.version++;
      discoveredVersion = { from, to: state.version };
    }
    state.cases = structuredClone(cases);
    state.selected = selected;
  }

  function learnRun(draft: RunSnapshot, result: RunValue, events: PageState['events']): void {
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
      if (event.type === 'AttachmentAdded' && event.name === 'run') ran.add(event.caseId);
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
    const nextSelected = cases.flatMap((row, index) =>
      discovery || selected.has(row['id']) ? [index] : [],
    );
    storeDiscoveredRows(cases, nextSelected);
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

  async function executeRun(draft: RunSnapshot): Promise<void> {
    let reuseChecked = false;
    try {
      const result = await runSide(draft, draft.config, state.events);
      if (stopped) throw new Error('Run stopped.');
      await requireCompleted(result);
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
    const draft = makeRunSnapshot(state.loaded);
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

  async function currentReusable(draft: RunSnapshot): Promise<HistoryRun | undefined> {
    const candidate = reusableRun(await savedRuns(), draft);
    if (!candidate) return undefined;
    const latest = await action({ protocol: 1, action: 'load' });
    if (!latest.policy || canonicalJson(latest.config) !== canonicalJson(draft.loaded.config)) {
      return undefined;
    }
    draft.loaded.evalName = latest.evalName;
    draft.loaded.policy = latest.policy;
    draft.loaded.scorers = latest.scorers;
    const runFile = candidate.file;
    try {
      const current = (await historyFile(runFile)).find((item) => item.runId === candidate.runId);
      return current ? reusableRun([current], draft) : undefined;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      cachedRuns = cachedRuns?.filter((item) => item.file !== runFile);
      return undefined;
    }
  }

  async function runSavedSide(
    draft: RunSnapshot,
    savedConfig: JsonObject,
    pair: NonNullable<PageState['pair']>,
    decisionMade: () => void,
  ): Promise<HistoryRun | { refused: string }> {
    try {
      const reusable = await currentReusable(draft);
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
      const saved = await historyRun(result);
      pair.savedSide = { runId: saved.runId, time: saved.time, reused: false };
      return saved;
    } catch (error) {
      if (error instanceof TempCleanupError) throw error;
      decisionMade();
      return { refused: `Saved run failed: ${errorMessage(error)}` };
    }
  }

  function pairComparison(
    saved: HistoryRun | { refused: string },
    draftRun: HistoryRun,
    draft: RunSnapshot,
  ): StudioComparison | { refused: string } {
    if ('refused' in saved) return saved;
    const ids = new Set(draft.selection.map((row) => row['id']));
    const sameCaseSet =
      saved.cases.length === ids.size && saved.cases.every(({ caseId }) => ids.has(caseId));
    const selectionEdited =
      !sameCaseSet ||
      saved.dataset.hash !== selectedDatasetHash(draft.selection) ||
      draftRun.dataset.hash !== selectedDatasetHash(draft.selection) ||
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
    draft: RunSnapshot,
    savedConfig: JsonObject,
    pair: NonNullable<PageState['pair']>,
    decisionMade: () => void,
  ): Promise<void> {
    let reuseChecked = false;
    try {
      const saved = await runSavedSide(draft, savedConfig, pair, decisionMade);
      requireNoInterruption();
      state.busy = 'pair-draft';
      const result = await runSide(draft, draft.config, pair.draft.events);
      pair.draft.runId = result.runId;
      const draftRun = await historyRun(result);
      requireNoInterruption();
      if (
        draftRun.completed &&
        draftRun.stoppedBy === undefined &&
        draftRun.outcomes.error === 0 &&
        draftRun.errors === 0
      ) {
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
      let reason: string;
      if (error instanceof TempCleanupError) reason = error.message;
      else if (stopped) reason = 'Run stopped.';
      else reason = `Run of your changes failed: ${errorMessage(error)}`;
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
    cachedRuns = undefined;
    const loaded = await action({ protocol: 1, action: 'load' });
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
      request.headers.origin === address && request.headers['sec-fetch-site'] === 'same-origin'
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
            discoveredVersion !== undefined &&
              state.version === discoveredVersion.to &&
              url.searchParams.get('version') === String(discoveredVersion.from),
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

  async function saveRoute(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const form = await readForm(request);
    if (state.busy || !state.loaded) {
      reply(response, 400, 'text/plain; charset=utf-8', 'An action is already running');
      return;
    }
    if (!currentForm(form, response)) return;
    if (applyForm(form) && state.canSave) void save();
    sendWorkspace(response);
  }

  async function applyDraftAction(
    request: IncomingMessage,
    path: string,
    form: URLSearchParams,
  ): Promise<number> {
    const previous = state.version;
    if (path !== '/draft') lastDraft = undefined;
    const applied = applyForm(form);
    const version = state.version;
    if (path === '/draft') rememberDraft(request, previous, version);
    if (!applied) return version;
    if (path === '/run') run();
    if (path === '/run-pair') await runPair();
    if (path === '/case/add') addCase();
    if (path === '/case/remove') removeCase(form);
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
    const form = await readForm(request);
    if (state.busy === 'save' || ((path === '/run' || path === '/run-pair') && state.busy)) {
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
      await refreshReuse();
    } catch (error) {
      appendError(error);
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
    const form = await readForm(request);
    if (state.busy || !state.loaded) {
      reply(response, 400, 'text/plain; charset=utf-8', 'An action is already running');
      return;
    }
    const tab = request.headers['x-studio-tab'];
    if (!currentForm(form, response, typeof tab === 'string' && tab !== '' ? tab : undefined))
      return;
    const selected = new Set(
      formSelection(form, state.cases.length).map((index) =>
        state.loaded?.casesEditable
          ? (form.get(`case.${index}.id`) ?? state.cases[index]?.['id'])
          : state.cases[index]?.['id'],
      ),
    );
    lastDraft = undefined;
    state.version++;
    discoveredVersion = undefined;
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
  const initialLoad = load().then(() => state.error);
  return {
    server,
    address,
    token,
    initialLoad,
    async close() {
      closing = true;
      if (state.busy) stopped = true;
      const closed = Promise.withResolvers<void>();
      server.close((error) => (error ? closed.reject(error) : closed.resolve()));
      const pendingAction = activeAction;
      currentChild?.abort();
      if (currentChild) await currentChild.done;
      if (pendingAction) await pendingAction;
      await closed.promise;
      if (closeCleanupError) throw closeCleanupError;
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
function successfulSave(
  action: StudioRequest['action'],
  result: Extract<ChildLine, { type: 'result' }> | undefined,
  problem: unknown,
  code: number | null,
): boolean {
  return action === 'save' && !problem && code === 0 && result?.ok === true;
}

function validatedActionValue(action: StudioRequest['action'], value: ResultValue): ResultValue {
  if (action === 'load') return loadValue(value);
  if (action === 'run') return runValue(value);
  return savedValue(value);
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

/** Refuse a loaded form that the browser cannot post within the request limit. */
function ensureFormFits(
  config: JsonObject,
  cases: readonly JsonObject[],
  editable: boolean,
  trials: number,
): void {
  let bytes = 128; // Version and clicked-button fields.
  const add = (name: string, value: string) => {
    const normalized = value.replace(/\r\n|\r|\n/g, '\r\n');
    bytes += new URLSearchParams([[name, normalized]]).toString().length + 1;
    if (bytes > BODY_LIMIT) throw new Error('Loaded data produces a form larger than 16 MiB');
  };
  for (const [index, value] of Object.values(config).entries()) {
    const text = configFormText(value);
    if (text !== undefined) add(`config.${index}`, text);
  }
  add('trials', String(trials));
  for (const [index, row] of cases.entries()) {
    add('selected', String(index));
    if (!editable) continue;
    add(`case.${index}.id`, String(row['id'] ?? ''));
    for (const part of ['input', 'expected', 'tags']) {
      add(`case.${index}.${part}`, caseFormText(part, row[part]));
    }
  }
}

function configFormText(value: unknown): string | undefined {
  if (typeof value === 'boolean') return value ? 'on' : undefined;
  if (typeof value === 'string' || typeof value === 'number') return String(value);
  return JSON.stringify(value, null, 2) ?? '';
}

function caseFormText(part: string, value: unknown): string {
  if (typeof value === 'string' && part !== 'tags') return value;
  return JSON.stringify(value, null, 2) ?? '';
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
