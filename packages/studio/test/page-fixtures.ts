// Fixtures for the page tests: a page state, run events, spans and a comparison.

import type { Span, TrialCompleted, TrialkitEvent } from '@trialkit/core';
import { JSDOM } from 'jsdom';
import type { Comparison, EvalComparison } from 'trialkit';
import type { StudioComparison } from '../src/comparison-result.js';
import type { PageState, RunView } from '../src/page/state.js';
import type { JsonObject } from '../src/protocol.js';

/** Text that runs script or changes the page when a fragment does not escape it. */
export const hostile = '<script>alert(1)</script>" hx-get="/steal" </textarea>';

/** The value, or a failure that names what is missing (the tests may not use `!`). */
export function present<T>(value: T | null | undefined, what: string): T {
  if (value === null || value === undefined) throw new Error(`${what} is missing`);
  return value;
}

/** Parses markup so assertions do not depend on tag names or attribute order. */
export function fragment(markup: string): DocumentFragment {
  return JSDOM.fragment(markup);
}

export function row(id: string, input: unknown = id, extra: JsonObject = {}): JsonObject {
  return { id, input, ...extra };
}

/** A loaded studio with two cases, both selected, and no run. */
export function pageState(overrides: Partial<PageState> = {}): PageState {
  const cases = [row('a', 'first'), row('b', { text: 'second' })];
  return {
    loaded: {
      evalName: 'triage',
      config: { prompt: 'saved', retries: 1 },
      cases,
      casesEditable: true,
      policy: { trials: 1, verdict: 'all', earlyStop: true, errorRetries: 1 },
      scorers: [],
    },
    config: { prompt: 'saved', retries: 1 },
    cases: structuredClone(cases),
    selected: [0, 1],
    trials: 2,
    version: 0,
    events: [],
    runCases: [],
    busy: undefined,
    error: undefined,
    notice: undefined,
    form: undefined,
    headId: undefined,
    singleRunRequested: false,
    policyCurrent: true,
    policyFromRun: false,
    reusableSavedRun: false,
    canSave: false,
    runStale: false,
    ...overrides,
  };
}

/** A test file that lists its own cases: it has none and no policy before its first run. */
export function discoveryState(overrides: Partial<PageState> = {}): PageState {
  const state = pageState({ cases: [], selected: [], ...overrides });
  const loaded = present(state.loaded, 'loaded');
  return { ...state, loaded: { ...loaded, cases: [], casesFromRun: true, policy: null } };
}

const envelope = { schemaVersion: 1, time: '2026-01-01T00:00:00.000Z' } as const;

export function started(runId: string, caseId: string, trial: number): TrialkitEvent {
  return { ...envelope, type: 'TrialStarted', runId, caseId, trial };
}

/** The `run` attachment that a task's output arrives in. */
function ran(runId: string, caseId: string, trial: number, output: unknown): TrialkitEvent {
  const value = { input: caseId, output };
  return { ...envelope, type: 'AttachmentAdded', runId, caseId, trial, name: 'run', value };
}

export function completed(
  runId: string,
  caseId: string,
  trial: number,
  outcome: TrialCompleted['outcome'],
  extra: Partial<TrialCompleted> = {},
): TrialCompleted {
  const scores = [
    { name: 'exact', version: '1', value: Number(outcome === 'pass'), pass: outcome === 'pass' },
  ];
  return {
    ...envelope,
    type: 'TrialCompleted',
    runId,
    caseId,
    trial,
    outcome,
    scores,
    durationMs: 1,
    ...extra,
  };
}

/** The events of one finished trial, as a run sends them. */
export function finished(
  runId: string,
  caseId: string,
  trial: number,
  outcome: TrialCompleted['outcome'],
  extra: Partial<TrialCompleted> & { output?: unknown } = {},
): TrialkitEvent[] {
  const { output = `${caseId} output`, ...rest } = extra;
  return [
    started(runId, caseId, trial),
    ran(runId, caseId, trial, output),
    completed(runId, caseId, trial, outcome, rest),
  ];
}

export function view(
  runId: string | undefined,
  cases: JsonObject[],
  events: TrialkitEvent[],
): RunView<TrialkitEvent> {
  return { cases, events, runId };
}

let spanNumber = 0;

export function span(
  name: string,
  attributes: Record<string, unknown> = {},
  extra: Partial<Span> = {},
): Span {
  spanNumber += 1;
  return {
    name,
    spanId: `s${spanNumber}`,
    attributes: attributes as Span['attributes'],
    status: 'ok',
    ...extra,
  };
}

export function toolSpan(
  name: string,
  args?: unknown,
  result?: unknown,
  extra: Partial<Span> = {},
): Span {
  return span(
    `execute_tool ${name}`,
    {
      'gen_ai.operation.name': 'execute_tool',
      'gen_ai.tool.name': name,
      ...(args !== undefined && { 'gen_ai.tool.call.arguments': args }),
      ...(result !== undefined && { 'gen_ai.tool.call.result': result }),
    },
    extra,
  );
}

export function modelSpan(model: string, extra: Partial<Span> = {}): Span {
  return span(
    `chat ${model}`,
    { 'gen_ai.operation.name': 'chat', 'gen_ai.request.model': model },
    extra,
  );
}

interface FlipSpec {
  caseId: string;
  kind: string;
  base: string;
  head: string;
}

/**
 * A comparison with the fields that the page reads. The tests of the comparison text use real runs
 * (`compare-history.ts`); this one makes texts that no real run makes, for the tests of escaping
 * and of the flip marks.
 */
export function comparisonOf(
  flips: FlipSpec[],
  failure: EvalComparison['failure'] = null,
  gateFlips: unknown = ['regression'],
): StudioComparison {
  const rates = { base: null, head: null, change: null };
  const errors: EvalComparison['errors'] = (failure?.errored ?? []).map((name) => ({
    kind: 'case',
    name,
    errorClass: 'unclassified',
    message: 'message not recorded',
  }));
  const categories: Comparison['failureCategories'] = [];
  if (failure) {
    if (failure.cases.length || failure.checks.length || failure.trialPassRate)
      categories.push('quality-regression');
    if (errors.length) categories.push('errors-unclassified');
    if (
      failure.removed?.length ||
      failure.partial ||
      failure.stoppedEarly ||
      failure.coverage ||
      failure.missingChecks?.length
    )
      categories.push('coverage');
    if (failure.cost) categories.push('cost');
  }
  const result = {
    comparison: {
      by: [],
      gate: { flips: gateFlips, rate: true },
      failed: categories.length > 0,
      failureCategories: categories,
      notCompared: [],
      evals: [
        {
          flips: flips.map(({ caseId, kind, base, head }) => ({
            caseId,
            kind,
            base: { outcome: base },
            head: { outcome: head },
          })),
          rates: { cases: rates, trials: rates },
          failure,
          failureCategories: categories,
          errors,
        },
      ],
    },
    compared: 1,
    total: 1,
    verdict: true,
  };
  return result as unknown as StudioComparison;
}

/** A comparison whose every text is hostile. */
export function hostileComparison(): StudioComparison {
  const regression = {
    cases: [hostile],
    errored: [hostile],
    removed: [hostile],
    partial: { ran: 1, size: 2 },
    checks: [hostile],
    trialPassRate: true,
    stoppedEarly: true,
  };
  const flips = [{ caseId: hostile, kind: 'flipped', base: hostile, head: hostile }];
  return comparisonOf(flips, regression, [hostile]);
}
