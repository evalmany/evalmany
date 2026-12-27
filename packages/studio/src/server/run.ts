import { canonicalJson, errorMessage } from '@evalmany/core/util';
import type { HistoryRun } from 'evalmany';
import { selectedDatasetHash } from '../case-hash.js';
import type { StudioComparison } from '../comparison-result.js';
import type { FormIndex } from '../form-field.js';
import type { PageState, ViewEvent } from '../page/state.js';
import type { JsonObject, LoadValue, RunValue } from '../protocol.js';
import { normalizeCases } from '../value-diff.js';
import { type Actions, TempCleanupError } from './actions.js';
import {
  ensureFormFits,
  formCaseId,
  formCases,
  formConfig,
  formSelection,
  formTrials,
} from './forms.js';
import type { History, SavedSelection } from './history.js';
import { comparePair, completionProblem } from './saved-run.js';

interface RunSnapshot extends SavedSelection {
  config: JsonObject;
  cases: JsonObject[];
  key: string;
  inputHashes?: Record<string, string | null>;
}

/** Owns the editable snapshot and the run, pair and save transitions. */
export function createWorkspace(
  state: PageState,
  actions: Actions,
  history: History,
  historyPath: string,
) {
  const { action, interruptionMessage, requireNoInterruption } = actions;
  let headKey: string | undefined;
  let headRows = new Map<string, string>();
  let shownKey: string | undefined;
  let discoveredInputs: Record<string, string | null> | undefined;
  let discoveredVersion: { from: number; to: number } | undefined;

  async function readSaved(): Promise<LoadValue> {
    const loaded = await action({ protocol: 1, action: 'load' });
    if (!loaded.casesFromRun || loaded.cases.length !== 0) {
      loaded.cases = normalizeCases(loaded.cases);
    }
    return loaded;
  }

  async function load(): Promise<void> {
    if (state.busy || actions.closing) return;
    state.busy = 'load';
    actions.reset();
    state.error = undefined;
    state.notice = undefined;
    try {
      if (state.loaded) {
        await reloadSavedPolicy();
        updateCanSave();
      } else {
        const loaded = await readSaved();
        const trials = loaded.policy?.trials ?? 1;
        ensureFormFits(loaded.config, loaded.cases, loaded.casesEditable, trials);
        state.policyFromRun = loaded.policy === null;
        state.loaded = loaded;
        state.config = structuredClone(loaded.config);
        state.cases = [...loaded.cases];
        state.selected = loaded.cases.map((_, index) => index);
        state.trials = trials;
        state.form = undefined;
      }
      await history.savedRuns();
      requireNoInterruption();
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
      cases: state.cases,
      selected: state.selected,
      trials: state.trials,
    });
  }

  function updateCanSave(): void {
    const key = state.form === undefined ? changesKey() : undefined;
    const savedRows = new Map(state.loaded?.cases.map((row) => [row['id'], canonicalJson(row)]));
    state.unrunCases = state.loaded?.casesEditable
      ? state.cases.flatMap((row) => {
          const id = String(row['id']);
          const value = canonicalJson(row);
          return savedRows.get(id) !== value && headRows.get(id) !== value ? [id] : [];
        })
      : [];
    state.canSave =
      state.policyCurrent &&
      headKey !== undefined &&
      headKey === key &&
      state.unrunCases.length === 0;
    state.runStale = shownKey !== undefined && shownKey !== key;
  }

  function applyForm(form: FormIndex): boolean {
    if (!state.loaded) return false;
    state.version++;
    discoveredVersion = undefined;
    try {
      const config = formConfig(state.config, form);
      const cases = state.loaded.casesEditable ? formCases(state.cases, form) : state.cases;
      const selected = formSelection(form, cases.length);
      const trials = formTrials(form);
      canonicalJson(config);
      state.config = config;
      state.cases = cases;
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

  function makeRunSnapshot(loaded: LoadValue): RunSnapshot {
    const config = structuredClone(state.config);
    const cases = structuredClone(state.cases);
    const selection = state.selected
      .map((index) => cases[index])
      .filter((row): row is JsonObject => row !== undefined);
    return {
      loaded,
      config,
      cases,
      loadedCases: [...loaded.cases],
      selection,
      trials: state.trials,
      key: changesKey(),
      ...(discoveredInputs !== undefined && { inputHashes: structuredClone(discoveredInputs) }),
    };
  }

  function discoveringRun(draft: RunSnapshot): boolean {
    return draft.loaded.casesFromRun === true && draft.cases.length === 0;
  }

  function run(): void {
    if (!state.loaded || state.busy || actions.closing) return;
    const draft = makeRunSnapshot(state.loaded);
    if (draft.selection.length === 0 && !discoveringRun(draft)) {
      state.error = 'Select at least one case.';
      return;
    }
    state.busy = 'run';
    actions.reset();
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

  function recordHead(draft: RunSnapshot, completed: HistoryRun): void {
    headKey = draft.key;
    const counted = new Set(
      completed.cases.filter((item) => item.passes + item.failures > 0).map((item) => item.caseId),
    );
    headRows = new Map(
      draft.selection
        .filter((row) => counted.has(String(row['id'])))
        .map((row) => [String(row['id']), canonicalJson(row)]),
    );
    state.headId = completed.runId;
  }

  function runError(error: unknown): void {
    state.error =
      actions.stopped && !(error instanceof TempCleanupError)
        ? 'Run stopped.'
        : errorMessage(error);
    headKey = undefined;
    state.headId = undefined;
    state.canSave = false;
  }

  async function readRequestedRun(result: RunValue, config: JsonObject): Promise<HistoryRun> {
    const entry = await history.historyRun(result);
    if (entry.config === undefined || canonicalJson(entry.config) !== canonicalJson(config)) {
      throw new Error(
        'Recorded config does not match the requested config. Do not change it in run callbacks.',
      );
    }
    return entry;
  }

  async function runSide(
    draft: RunSnapshot,
    config: JsonObject,
    events: ViewEvent[],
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
        ...(draft.loaded.casesFromRun &&
          draft.inputHashes !== undefined && {
            inputHashes: draft.inputHashes,
          }),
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
    state.cases = [...cases];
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
    draft.loaded.cases = cases;
    if (discovery) {
      discoveredInputs = result.inputHashes;
      draft.cases = cases;
      draft.selection = [...cases];
      draft.loadedCases = cases;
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

  async function executeRun(draft: RunSnapshot): Promise<void> {
    try {
      const result = await runSide(draft, draft.config, state.events);
      requireNoInterruption();
      const completed = await readRequestedRun(result, draft.config);
      requireNoInterruption();
      const problem = completionProblem(completed);
      if (problem) throw new Error(problem);
      learnRun(draft, result, state.events);
      recordHead(draft, completed);
      state.notice = 'Run completed.';
      updateCanSave();
    } catch (error) {
      runError(error);
    } finally {
      state.busy = undefined;
    }
  }

  async function runPair(): Promise<void> {
    if (!state.loaded || state.busy || actions.closing) return;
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
    actions.reset();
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

  async function currentReusable(draft: RunSnapshot): Promise<HistoryRun | undefined> {
    const candidate = history.reusableRun(await history.savedRuns(), draft);
    if (!candidate) return undefined;
    const latest = await action({ protocol: 1, action: 'load' });
    if (!latest.policy || canonicalJson(latest.config) !== canonicalJson(draft.loaded.config)) {
      return undefined;
    }
    draft.loaded.evalName = latest.evalName;
    draft.loaded.policy = latest.policy;
    draft.loaded.scorers = latest.scorers;
    if (latest.labels === undefined) delete draft.loaded.labels;
    else draft.loaded.labels = latest.labels;
    const runFile = candidate.file;
    try {
      const current = (await history.historyFile(runFile)).find(
        (item) => item.runId === candidate.runId,
      );
      return current ? history.reusableRun([current], draft) : undefined;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      history.forget(runFile);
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
      requireNoInterruption();
      const events = reusable && (await history.savedEvents(reusable, draft.selection));
      requireNoInterruption();
      if (reusable && events !== undefined) {
        pair.saved.events = events;
        pair.saved.runId = reusable.runId;
        pair.savedSide = { runId: reusable.runId, time: reusable.time, reused: true };
        state.busy = 'pair-draft';
        decisionMade();
        return reusable;
      }
      if (reusable) history.forget(reusable.file);
      decisionMade();
      const result = await runSide(draft, savedConfig, pair.saved.events);
      const saved = await readRequestedRun(result, savedConfig);
      requireNoInterruption();
      pair.saved.runId = saved.runId;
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
    const selectedHash = sameCaseSet ? selectedDatasetHash(draft.selection) : undefined;
    const selectionEdited =
      !sameCaseSet ||
      saved.dataset.hash !== selectedHash ||
      draftRun.dataset.hash !== selectedHash ||
      draft.selection.length !== draft.cases.length ||
      canonicalJson(draft.cases) !== canonicalJson(draft.loadedCases);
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
    try {
      const saved = await runSavedSide(draft, savedConfig, pair, decisionMade);
      requireNoInterruption();
      state.busy = 'pair-draft';
      const result = await runSide(draft, draft.config, pair.draft.events);
      const draftRun = await readRequestedRun(result, draft.config);
      requireNoInterruption();
      pair.draft.runId = draftRun.runId;
      if (completionProblem(draftRun) === undefined) {
        learnRun(draft, result, pair.draft.events);
        recordHead(draft, draftRun);
        updateCanSave();
      }
      pair.comparison = pairComparison(saved, draftRun, draft);
      state.notice =
        'refused' in pair.comparison ? 'Comparison unavailable.' : 'Comparison completed.';
    } catch (error) {
      let reason: string;
      if (error instanceof TempCleanupError) reason = error.message;
      else if (actions.stopped) reason = 'Run stopped.';
      else reason = `Run of your changes failed: ${errorMessage(error)}`;
      state.error = reason;
      pair.comparison = { refused: reason };
    } finally {
      decisionMade();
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
    if (!loaded.casesEditable) return false;
    if (canonicalJson(state.cases) === canonicalJson(loaded.cases)) return false;
    const next = [...state.cases];
    await action({
      protocol: 1,
      action: 'save',
      target: 'cases',
      next,
      loaded: loaded.cases,
    });
    loaded.cases = next;
    return true;
  }

  async function reloadSavedPolicy(): Promise<void> {
    state.policyCurrent = false;
    history.invalidate();
    const loaded = await readSaved();
    state.policyFromRun = loaded.policy === null;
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
      if (!(actions.stopped || actions.expired) && (await saveCases(loaded))) wrote = true;
      if (actions.stopped || actions.expired) return { wrote, problem: interruptionMessage() };
    } catch (error) {
      return { wrote, problem: errorMessage(error) };
    }
    return { wrote, problem: undefined };
  }

  async function reloadAfterSave(
    wrote: boolean,
    problem: string | undefined,
  ): Promise<string | undefined> {
    if (actions.closing) return problem;
    if (actions.stopped || actions.expired) {
      state.policyCurrent = false;
      updateCanSave();
      return problem ?? interruptionMessage();
    }
    if (!wrote && problem === undefined) return problem;
    const reloadProblem = await reloadAndWarmHistory();
    if (reloadProblem === undefined) return problem;
    return problem === undefined ? reloadProblem : `${problem}\n${reloadProblem}`;
  }

  async function reloadAndWarmHistory(): Promise<string | undefined> {
    try {
      await reloadSavedPolicy();
      updateCanSave();
      await history.savedRuns();
      requireNoInterruption();
    } catch (error) {
      if (!state.policyCurrent) updateCanSave();
      const prefix = state.policyCurrent ? '' : 'Could not reload saved values: ';
      return `${prefix}${errorMessage(error)}`;
    }
    return undefined;
  }

  async function save(): Promise<void> {
    if (!state.loaded || state.busy || !state.canSave || state.form || actions.closing) return;
    const loaded = state.loaded;
    state.busy = 'save';
    actions.reset();
    state.error = undefined;
    state.notice = undefined;
    let problem: string | undefined;
    try {
      const result = await writeDraft(loaded);
      problem = await reloadAfterSave(result.wrote, result.problem);
      if (result.wrote && problem === undefined) state.notice = 'Saved.';
    } finally {
      state.error = problem;
      state.busy = undefined;
    }
  }

  function addCase(): void {
    let number = state.cases.length + 1;
    while (state.cases.some(({ id }) => id === `case-${number}`)) number++;
    state.cases.push({ id: `case-${number}`, input: null });
    state.selected.push(state.cases.length - 1);
    updateCanSave();
  }

  function removeCase(form: FormIndex): void {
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

  function reset(form: FormIndex): void {
    if (!state.loaded) return;
    const selected = new Set(
      formSelection(form, state.cases.length).map((index) => {
        const previous = state.cases[index]?.['id'];
        if (!state.loaded?.casesEditable) return previous;
        try {
          return formCaseId(form, index, previous) ?? previous;
        } catch {
          // Reset must still recover when the posted ID is not a valid JSON string.
          return previous;
        }
      }),
    );
    state.version++;
    discoveredVersion = undefined;
    state.config = structuredClone(state.loaded.config);
    state.cases = [...state.loaded.cases];
    state.selected = state.cases.flatMap((row, index) => (selected.has(row['id']) ? [index] : []));
    state.form = undefined;
    state.error = undefined;
    state.notice = 'Reset to saved.';
    updateCanSave();
  }

  return {
    load,
    run,
    runPair,
    save,
    reset,
    applyForm,
    addCase,
    removeCase,
    get discoveredVersion() {
      return discoveredVersion;
    },
  };
}

export type Workspace = ReturnType<typeof createWorkspace>;
