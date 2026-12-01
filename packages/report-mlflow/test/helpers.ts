import {
  type EvalDefinition,
  type Reporter,
  type RunOptions,
  type RunResult,
  rate,
  runEval,
  type Scorer,
  type TrialkitEvent,
  tag,
} from '@trialkit/core';
import { batches, type Entry, EntryCursor, type Metric } from '../src/client.js';
import {
  type Call,
  type FakeAssessment,
  type FakeMlflow,
  type FakeRun,
  latestMetrics,
} from './fake-mlflow.js';

/** The address that every test gives the reporter, and the one request that the tests count most. */
export const host = 'http://mlflow.test';
export const LOG = '/api/2.0/mlflow/runs/log-batch';

/** A reporter that keeps the events, so that a test knows the ids and the times of a real run. */
export function recorder(): Reporter & { events: TrialkitEvent[] } {
  const events: TrialkitEvent[] = [];
  return {
    events,
    onEvent(event) {
      events.push(event);
    },
  };
}

export function eventOf<T extends TrialkitEvent['type']>(
  events: readonly TrialkitEvent[],
  type: T,
): Extract<TrialkitEvent, { type: T }> {
  const event = events.find((candidate) => candidate.type === type);
  if (!event) throw new Error(`the run has no ${type} event`);
  return event as Extract<TrialkitEvent, { type: T }>;
}

const CAPITALS: Record<string, string> = {
  France: 'Paris',
  Japan: 'Tokyo',
  Brazil: 'Brasilia',
  Peru: 'Lima',
  Italy: 'Rome',
  Chad: "N'Djamena",
};

/** What the task does in the first and the second trial of each case. */
const PLAN: Record<string, ('pass' | 'fail' | 'throw')[]> = {
  france: ['pass', 'pass'],
  japan: ['fail', 'pass'],
  brazil: ['fail', 'fail'],
  peru: ['throw'],
  rome: ['pass', 'pass'],
};

export const exact: Scorer<string, string, string> = {
  name: 'exact',
  version: '1',
  score: ({ output, evalCase }) =>
    output === evalCase.expected
      ? { value: 1, pass: true }
      : { value: 0, pass: false, reason: `expected ${evalCase.expected}, got ${output}` },
};

/** A scorer that reports the way a judge of `@trialkit/judge` does: `data.judge`. */
export const politeness: Scorer<string, string, string> = {
  name: 'politeness',
  version: 'rubric@1',
  score: () => ({
    value: 1,
    pass: true,
    reason: 'polite',
    data: {
      judge: {
        model: 'fake:judge',
        replyModel: 'fake-judge-1',
        template: 'rubric@1',
        promptHash: 'sha256:abc',
      },
    },
  }),
};

/**
 * One eval with every kind of outcome. Two trials per case, and one of them is enough:
 *
 * | case   | tags             | trials         | case outcome | trace |
 * | ------ | ---------------- | -------------- | ------------ | ----- |
 * | france | europe, easy     | pass, pass     | pass         | yes   |
 * | japan  | asia, easy       | fail, pass     | pass         | yes   |
 * | brazil | americas, hard   | fail, fail     | fail         | yes   |
 * | peru   | americas, hard   | error          | error        | yes   |
 * | rome   | europe           | pass, pass     | pass         | no    |
 * | chad   |                  | (dataset skip) | skip         | no    |
 *
 * Each trial uses 10 input and 5 output tokens, and each trace id is `tr-<case>-<trial>`. The
 * check `europe` passes, and the check `americas` ends in `error`, because `peru` did.
 */
export function capitals(): EvalDefinition<string, string, string> {
  return {
    name: 'capitals',
    dataset: {
      id: 'capitals-v1',
      cases: [
        { id: 'france', input: 'France', expected: 'Paris', tags: ['europe', 'easy'] },
        { id: 'japan', input: 'Japan', expected: 'Tokyo', tags: ['asia', 'easy'] },
        { id: 'brazil', input: 'Brazil', expected: 'Brasilia', tags: ['americas', 'hard'] },
        { id: 'peru', input: 'Peru', expected: 'Lima', tags: ['americas', 'hard'] },
        { id: 'rome', input: 'Italy', expected: 'Rome', tags: ['europe'] },
        { id: 'chad', input: 'Chad', expected: "N'Djamena", skip: 'not ready' },
      ],
    },
    task: async (country, ctx) => {
      if (ctx.caseId !== 'rome') ctx.traceId = `tr-${ctx.caseId}-${ctx.trial}`;
      ctx.addUsage({ inputTokens: 10, outputTokens: 5 });
      const step = PLAN[ctx.caseId]?.[ctx.trial - 1] ?? 'pass';
      if (step === 'throw') {
        // An HTTP error: it is about infrastructure, so the trial ends in `error`.
        throw Object.assign(new Error('upstream unavailable'), { status: 503 });
      }
      return step === 'pass' ? (CAPITALS[country] ?? '') : 'wrong';
    },
    scorers: [exact, politeness],
    trials: 2,
    verdict: { atLeast: 1 },
    earlyStop: false,
    checks: [
      rate({ name: 'europe', where: tag('europe') }).atLeast(0.9),
      rate({ name: 'americas', where: tag('americas') }).atLeast(0.5),
    ],
  };
}

export const LABELS = { model: 'fake:model', prompt: 'support@1' };

/** Runs an eval with a recorder and the given reporter. The events are those that the reporter got. */
export async function runWith(
  reporter: Reporter,
  definition: EvalDefinition<string, string, string> = capitals(),
  options: RunOptions = {},
): Promise<{ events: TrialkitEvent[]; result: RunResult }> {
  const events = recorder();
  const result = await runEval(definition, {
    labels: LABELS,
    ...options,
    reporters: [events, reporter],
  });
  return { events: events.events, result };
}

/** The calls to one endpoint, in order. */
export function callsTo(server: FakeMlflow, method: string, path: string): Call[] {
  return server.calls.filter((call) => call.method === method && call.path === path);
}

export function bodyOf(call: Call | undefined): Record<string, unknown> {
  if (!call) throw new Error('the call did not happen');
  return call.body as Record<string, unknown>;
}

/** The only run that the server has. */
export function onlyRun(server: FakeMlflow): FakeRun {
  const [run, ...more] = server.runs;
  if (!run || more.length > 0)
    throw new Error(`expected one run, the server has ${server.runs.length}`);
  return run;
}

export function runSummary(run: FakeRun) {
  return {
    tags: Object.fromEntries(run.tags),
    params: Object.fromEntries(run.params),
    metrics: latestMetrics(run),
  };
}

/** The metadata of an assessment as text, since MLflow keeps it as a map of text. */
export function metadataOf({ assessment }: FakeAssessment): Record<string, string> {
  const { metadata } = assessment;
  if (typeof metadata !== 'object' || metadata === null)
    throw new Error('the assessment has no metadata');
  return Object.fromEntries(Object.entries(metadata).map(([key, value]) => [key, String(value)]));
}

/** Decode the prepared request bodies so batching tests can compare their entries. */
export function batchParts(
  batch: { metrics?: readonly Metric[]; params?: readonly Entry[]; tags?: readonly Entry[] },
  runId: string,
) {
  return Array.from(
    batches(
      {
        ...(batch.metrics && { metrics: new EntryCursor(batch.metrics) }),
        ...(batch.params && { params: new EntryCursor(batch.params) }),
        ...(batch.tags && { tags: new EntryCursor(batch.tags) }),
      },
      runId,
    ),
    (body) => {
      const part = JSON.parse(body) as {
        run_id?: string;
        metrics?: Metric[];
        params?: Entry[];
        tags?: Entry[];
      };
      delete part.run_id;
      return part;
    },
  );
}
