import { createHash } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { canonicalJson } from '@evalmany/core/util';
import { type Sides, withClock } from './compare-history.js';
import { COMPLETED_SUMMARY, record } from './history.js';

/** A system prompt as a support team keeps it: long, with line breaks and markup characters. */
export const SYSTEM_PROMPT = [
  'You triage support tickets for Acme Pay.',
  'Classify each ticket as billing, refund or general, and rate its priority from 1 (urgent) to 4.',
  'Rules:',
  '- A chargeback or a double charge is billing, priority 1 or 2.',
  '- Never repeat an internal <ticket-id> or the e-mail address of a customer.',
  '- Answer only with JSON that follows the response schema.',
  'When the ticket has several problems, rate the most urgent one and name it in the summary.',
].join('\n');

/** The response schema of production: nested objects, a list and a flag. */
export const PRODUCTION_SCHEMA = {
  type: 'object',
  properties: {
    category: { type: 'string', enum: ['billing', 'refund', 'general'] },
    priority: { type: 'integer', minimum: 1, maximum: 4 },
  },
  required: ['category', 'priority'],
  additionalProperties: false,
};

/** What production runs: the model, the effort, two prompts, a nested response schema and sampling. */
export const PRODUCTION: Record<string, unknown> = {
  model: 'gpt-5.2',
  effort: 'low',
  systemPrompt: SYSTEM_PROMPT,
  firstPrompt: 'Classify this ticket:\n\n{{ticket}}',
  responseSchema: PRODUCTION_SCHEMA,
  sampling: { temperature: 0.2, topP: 1 },
  stop: ['###'],
};

/** The system prompt of the candidate: one more rule. */
export const CANDIDATE_PROMPT = `${SYSTEM_PROMPT}\nWhen a customer asks for money back, prefer refund over general.`;

/** The schema of the candidate: one more category. */
export const CANDIDATE_SCHEMA = {
  ...PRODUCTION_SCHEMA,
  properties: {
    ...PRODUCTION_SCHEMA.properties,
    category: { type: 'string', enum: ['billing', 'refund', 'shipping', 'general'] },
  },
};

/**
 * What a person wants to ship: another model and effort, one more rule in the system prompt, one
 * more category, a warmer sampling, and an output limit. It has no `stop`.
 */
export const CANDIDATE: Record<string, unknown> = {
  model: 'gpt-5.3',
  effort: 'high',
  systemPrompt: CANDIDATE_PROMPT,
  firstPrompt: 'Classify this ticket:\n\n{{ticket}}',
  responseSchema: CANDIDATE_SCHEMA,
  sampling: { temperature: 0.7, topP: 1 },
  maxOutputTokens: 400,
};

/** The same config with its fields in the reverse order: it has the same hash. */
export function reversed(config: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(config).reverse());
}

/** `sha256:` and the hash of the canonical JSON of the config, as `RunStarted` records it. */
export function configHashOf(config: Record<string, unknown>): string {
  return `sha256:${createHash('sha256').update(canonicalJson(config), 'utf8').digest('hex')}`;
}

/** `sha256:` and 12 hex digits of the hash of a text, then `…`: how the reports show a long value. */
export function shortHashOf(text: string): string {
  return `${`sha256:${createHash('sha256').update(text, 'utf8').digest('hex')}`.slice(0, 19)}…`;
}

const PASS = ['pass', 'pass', 'pass'] as const;
const FAIL = ['fail', 'fail', 'fail'] as const;
const TAGS = { b: ['regression'] };

/** The ids of the runs of `writeConfigHistory`. */
export interface ConfigHistoryIds {
  /** From before the config was recorded. */
  old: string;
  /** A run of a config that has no `effort`. */
  legacy: string;
  /** Two runs of production: the second one has the fields of the config in another order. */
  prod1: string;
  prod2: string;
  /** Production with another effort: it shares the model with production. */
  shared: string;
  /** Two runs of the candidate. The second one fails case b, which has the tag `regression`. */
  cand1: string;
  cand2: string;
}

/**
 * Writes one directory with the history of an app that keeps its config in a database and has no
 * `model` label: the runs of one eval, `triage`, with other configs. `old` has no config and
 * `legacy` has two fields. Production ran twice, a config with another effort once, and the
 * candidate twice. Only the runs of production and of the candidate have a label, `env`.
 */
export async function writeConfigHistory(
  dir: string,
): Promise<{ dir: string; ids: ConfigHistoryIds }> {
  return withClock(async () => {
    const run = (time: string, script: Record<string, readonly ('pass' | 'fail')[]>, rest = {}) =>
      record(dir, { time, labels: {}, script, tags: TAGS, evalName: 'triage', ...rest });
    const cases = { a: PASS, b: PASS, c: PASS, d: PASS };
    const ids: ConfigHistoryIds = {
      old: await run('2026-09-20T10:00:00.000Z', cases),
      legacy: await run('2026-09-25T10:00:00.000Z', cases, {
        config: { model: 'gpt-4.1', systemPrompt: 'Classify the ticket.' },
      }),
      prod1: await run('2026-10-01T10:00:00.000Z', cases, {
        config: PRODUCTION,
        labels: { env: 'prod' },
      }),
      prod2: await run('2026-10-02T10:00:00.000Z', cases, {
        config: reversed(PRODUCTION),
        labels: { env: 'prod' },
      }),
      shared: await run('2026-10-02T12:00:00.000Z', cases, {
        config: { ...PRODUCTION, effort: 'high' },
      }),
      cand1: await run('2026-10-03T10:00:00.000Z', cases, {
        config: CANDIDATE,
        labels: { env: 'staging' },
      }),
      cand2: await run(
        '2026-10-04T10:00:00.000Z',
        { ...cases, b: FAIL },
        { config: CANDIDATE, labels: { env: 'staging' } },
      ),
    };
    return { dir, ids };
  });
}

/** The ids of the runs of `writeConfigSides`. */
export interface ConfigSidesIds {
  /** Production in base and the candidate in head. In head, case b fails. */
  changed: { base: string; head: string };
  /** The same, and head has one more case: the dataset differs too. */
  grown: { base: string; head: string };
  /** Base has no config. Head has the candidate. */
  adopted: { base: string; head: string };
  /** Base has production. Head has no config. */
  dropped: { base: string; head: string };
  /** Production in both, with the fields in another order in head. */
  unchanged: { base: string; head: string };
}

/**
 * Writes two directories with one run per side of five evals, all labeled with the same `model`, so
 * that the runs pair. The evals differ in what changed: see `ConfigSidesIds`.
 */
export async function writeConfigSides(dir: string): Promise<Sides & { ids: ConfigSidesIds }> {
  const base = join(dir, 'base');
  const head = join(dir, 'head');
  return withClock(async () => {
    const labels = { model: 'openai:gpt-5.2' };
    const pair = async (
      evalName: string,
      before: Record<string, unknown> | undefined,
      after: Record<string, unknown> | undefined,
      headScript: Record<string, readonly ('pass' | 'fail')[]>,
    ) => ({
      base: await record(base, {
        time: '2026-10-02T10:00:00.000Z',
        labels,
        evalName,
        tags: TAGS,
        script: { a: PASS, b: PASS, c: PASS },
        ...(before && { config: before }),
      }),
      head: await record(head, {
        time: '2026-10-03T10:00:00.000Z',
        labels,
        evalName,
        tags: TAGS,
        script: headScript,
        ...(after && { config: after }),
      }),
    });
    const same = { a: PASS, b: PASS, c: PASS };
    return {
      base,
      head,
      ids: {
        changed: await pair('changed', PRODUCTION, CANDIDATE, { ...same, b: FAIL }),
        grown: await pair('grown', PRODUCTION, CANDIDATE, { ...same, d: PASS }),
        adopted: await pair('adopted', undefined, CANDIDATE, same),
        dropped: await pair('dropped', PRODUCTION, undefined, same),
        unchanged: await pair('unchanged', PRODUCTION, reversed(PRODUCTION), same),
      },
    };
  });
}

/**
 * Writes the file of a run that has no case: `RunStarted` with the given fields added to it, and
 * `RunCompleted`. The fields may be invalid on purpose.
 */
export async function writeStarted(
  file: string,
  started: Record<string, unknown>,
  runId = 'r1',
): Promise<void> {
  const event = { schemaVersion: 1, runId, time: '2026-10-01T00:00:00.000Z' };
  const lines = [
    {
      ...event,
      type: 'RunStarted',
      evalName: 'e',
      dataset: { id: 'd', hash: `sha256:${'0'.repeat(64)}`, size: 0 },
      library: { name: '@evalmany/core', version: '0.0.0' },
      policy: { trials: 1, verdict: 'all', earlyStop: true, errorRetries: 0 },
      labels: {},
      ...started,
    },
    { ...event, type: 'RunCompleted', summary: COMPLETED_SUMMARY },
  ];
  await writeFile(file, lines.map((line) => JSON.stringify(line)).join('\n'));
}
