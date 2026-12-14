import {
  casesFromRows,
  type EvalCase,
  infrastructureError,
  type Metadata,
  type ModelClient,
  type ModelReply,
  type ModelRequest,
  type TokenUsage,
} from '@trialkit/core';
import {
  caseRowTooDeep,
  MAX_CASE_FILE_DEPTH,
  MAX_TIMER_MS,
  rejectUnknownKeys,
  validateSignal,
} from '@trialkit/core/internal';
import {
  canonicalJson,
  describeValue,
  errorMessage,
  isPlainObject,
  sha256Hex,
} from '@trialkit/core/util';
import { checkModel } from './engine.js';
import { readPortUsage } from './model-reply.js';
import { temperatureOption } from './options.js';
import {
  fieldsProblem,
  modelCallFailed,
  readObject,
  readTextEnvelope,
  readTextField,
  replyUnreadable,
} from './reply.js';
import { type GenerationTemplate, renderTemplate, type TemplateVars } from './template.js';

// The call that drafts cases for a person to review, shared by `generateCases` and
// `generateAttacks`. A kind of draft says what is its own (its options, its template, its tags);
// everything else is here, once: the shared options, the prompt and its hashes, the one call with
// its deadline, the strict reply and the rows.

/** The options that every kind of draft takes. */
export interface DraftOptions {
  /** The model that drafts the cases. Each row records its `id`. */
  model: ModelClient;
  /**
   * How many candidates to ask for: an integer from 1 to 100. The reply must have exactly this
   * many. Candidates that repeat an existing case or an earlier candidate are dropped, so `rows`
   * can have fewer. Nothing refills them.
   */
  count: number;
  /**
   * Cases that the new rows must not repeat, for example the dataset that the draft joins. They
   * are checked here and never sent to the model. Seed cases count as existing. Default: none.
   */
  existing?: readonly EvalCase<unknown, unknown>[] | undefined;
  /**
   * An integer from 0 to 4294967295 that the prompt shows, so that two requests differ. It is a
   * nonce for the prompt and does not seed the model's random numbers. Default: 0.
   */
  seed?: number | undefined;
  /** An integer from 1 to 32768, sent as `maxOutputTokens`. Default: 4096. */
  maxOutputTokens?: number | undefined;
  /** A number from 0 to 2. Default: none, so the request has no `temperature`. */
  temperature?: number | undefined;
  /**
   * Aborts the call, and ignores a late reply, when it takes longer. A number above 0 and at most
   * 2147483647. Default: 120000 (2 minutes).
   */
  requestTimeoutMs?: number | undefined;
  /** Stops generation and rejects with the abort reason. Default: no caller cancellation. */
  signal?: AbortSignal | undefined;
}

export interface GeneratedCases {
  /**
   * The new cases, in reply order. Each has the id `generated-<sha256 of its input>`, the tag
   * `generated` and the metadata `generated`, `generation.model`, `generation.replyModel`,
   * `generation.template`, `generation.seed`, `generation.sourceHash` and `generation.promptHash`.
   * `generateAttacks` adds tags, and `generation.technique` for a rewrite.
   */
  rows: EvalCase<unknown, unknown>[];
  /** How many candidates were dropped because they repeated an existing case or an earlier one. */
  discarded: number;
  /** Checked port usage, without rounding or zero-filling counts. Absent when unreported. */
  usage?: TokenUsage;
}

/** What a kind of draft makes of the options that only it has. */
export interface DraftPlan {
  /** The prompt of the call, and the schema of its reply. */
  template: GenerationTemplate;
  /** What the model sees of the source, as a JSON value. */
  shown: Record<string, unknown>;
  /** The cases of the source. They count as existing cases, and never come back as rows. */
  seeds: Row[];
  /** The tags of each row, after `generated`. */
  tags: readonly string[];
  /** The provenance of each row, besides the keys that every draft records. */
  metadata: Metadata;
  /** What to do when the prompt is too long: a sentence of advice. */
  shorter: string;
  /** Whether the reply must give `null` as the `expected` value of each candidate. */
  nullExpected: boolean;
}

/** What differs between kinds of draft: the words of its messages, its options and how it reads them. */
export interface DraftKind {
  /** The function that the caller called, as its messages name it: `generateCases`. */
  readonly who: string;
  /** What the call makes, as its messages name it: `case generation`. */
  readonly subject: string;
  /** The names of the options that the function takes. */
  readonly optionNames: readonly string[];
  /** Whether the input of each candidate must be a string. */
  readonly textInputs: boolean;
  /** Reads the options that only this kind has. It runs after the check of `model`. */
  readonly read: (options: Record<string, unknown>) => DraftPlan;
}

const TAG = 'generated';
const MAX_COUNT = 100;
const MAX_SEED = 2 ** 32 - 1;
const DEFAULT_MAX_OUTPUT_TOKENS = 4096;
const MAX_OUTPUT_TOKENS = 32_768;
const DEFAULT_TIMEOUT_MS = 120_000;
// The most bytes of the rendered prompts together. The reply text and the structured output each
// have at most as many.
const MAX_BYTES = 64 * 1024;
const MAX_REPLY_DETAIL = 200;

export type Row = EvalCase<unknown, unknown>;

/** The ids and the canonical inputs of the cases that a new row must not repeat. */
interface Taken {
  ids: Set<string>;
  inputs: Set<string>;
}

/** The options after the checks. `source` is what the model sees of the source. */
interface Settings {
  kind: DraftKind;
  template: GenerationTemplate;
  model: ModelClient;
  source: Record<string, unknown>;
  tags: readonly string[];
  metadata: Metadata;
  shorter: string;
  nullExpected: boolean;
  count: number;
  taken: Taken;
  seed: number;
  maxOutputTokens: number;
  temperature: number | undefined;
  requestTimeoutMs: number;
  signal: AbortSignal | undefined;
}

interface Prompt {
  request: ModelRequest;
  template: string;
  sourceHash: string;
  promptHash: string;
}

/** One case that the reply holds, before the checks of a case. */
type Candidate = {
  input: unknown;
  expected: unknown;
};

/**
 * Asks a model once for `count` candidates, and returns them as rows to review. It calls
 * `model.generate` once: no retries, no cache, no refill of dropped candidates. Options that are not
 * valid throw a `TypeError` or a `RangeError` before the call. A call that fails, a reply that is
 * not exactly `{ "cases": [{ "input", "expected" }] }` with `count` valid cases, and a reply without
 * a new case throw an infrastructure error (see `infrastructureError`), and no case is returned.
 */
export async function draftRows(kind: DraftKind, options: unknown): Promise<GeneratedCases> {
  const settings = checkOptions(kind, options);
  settings.signal?.throwIfAborted();
  const prompt = await renderPrompt(settings);
  settings.signal?.throwIfAborted();
  const reply = await askModel(
    kind.subject,
    settings.model,
    prompt.request,
    settings.requestTimeoutMs,
    settings.signal,
  );
  return readReply(reply, settings, prompt);
}

/** Checks the options in the order of their documentation: the first problem wins. */
function checkOptions(kind: DraftKind, options: unknown): Settings {
  const { who } = kind;
  if (!isPlainObject(options)) {
    throw new TypeError(`${who}: options must be an object, got ${describeValue(options)}`);
  }
  rejectUnknownKeys(who, options, kind.optionNames);
  const { model, count, temperature } = options;
  const { existing = [], seed = 0, maxOutputTokens = DEFAULT_MAX_OUTPUT_TOKENS } = options;
  const { requestTimeoutMs = DEFAULT_TIMEOUT_MS } = options;
  const { signal } = options;
  checkModel(who, model);
  const { template, shown, seeds, tags, metadata, shorter, nullExpected } = kind.read(options);
  // The properties are checked in this order.
  return {
    kind,
    template,
    model,
    source: shown,
    tags,
    metadata,
    shorter,
    nullExpected,
    count: integerOption(who, 'count', count, 1, MAX_COUNT),
    taken: takenBy([...existingCases(who, existing), ...seeds]),
    seed: integerOption(who, 'seed', seed, 0, MAX_SEED),
    maxOutputTokens: integerOption(who, 'maxOutputTokens', maxOutputTokens, 1, MAX_OUTPUT_TOKENS),
    temperature: temperatureOption(who, temperature),
    requestTimeoutMs: timeoutOption(who, requestTimeoutMs),
    signal: checkedSignal(who, signal),
  };
}

/** The signal is the last option checked, after the request deadline. */
function checkedSignal(who: string, signal: unknown): AbortSignal | undefined {
  try {
    validateSignal(signal);
  } catch (cause) {
    throw new TypeError(`${who}: ${errorMessage(cause)}`, { cause });
  }
  return signal == null ? undefined : (signal as AbortSignal);
}

/**
 * The seed cases of a source, checked as the rule of the case files has it. The model sees only
 * the `input` and the `expected` value of each (`null` when it has none).
 */
export function seedCases(cases: unknown): {
  shown: { input: unknown; expected: unknown }[];
  seeds: Row[];
} {
  const seeds = casesFromRows(cases, { source: 'source.cases' });
  return {
    shown: seeds.map(({ input, expected }) => ({ input, expected: expected ?? null })),
    seeds,
  };
}

function existingCases(who: string, existing: unknown): Row[] {
  if (!Array.isArray(existing)) {
    throw new TypeError(
      `${who}: existing must be an array of cases, got ${describeValue(existing)}`,
    );
  }
  return existing.length === 0 ? [] : casesFromRows(existing, { source: 'existing' });
}

function takenBy(cases: readonly Row[]): Taken {
  return {
    ids: new Set(cases.map(({ id }) => id)),
    inputs: new Set(cases.map(({ input }) => canonicalJson(input))),
  };
}

function integerOption(
  who: string,
  name: string,
  value: unknown,
  min: number,
  max: number,
): number {
  if (typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max) {
    return value;
  }
  throw new RangeError(
    `${who}: ${name} must be an integer from ${min} to ${max}, got ${describeValue(value)}`,
  );
}

function timeoutOption(who: string, value: unknown): number {
  if (typeof value === 'number' && value > 0 && value <= MAX_TIMER_MS) return value;
  throw new RangeError(
    `${who}: requestTimeoutMs must be a number above 0 and at most ${MAX_TIMER_MS}, got ${describeValue(value)}`,
  );
}

/**
 * Renders the prompts, and hashes what the model sees. `sourceHash` is the hash of the canonical
 * JSON of the source, and `promptHash` the hash of the canonical JSON of the two messages.
 */
function renderPrompt(settings: Settings): Promise<Prompt> {
  const { who } = settings.kind;
  const { template } = settings;
  const source = sourceText(who, settings.source);
  const messages = draftMessages(
    who,
    template,
    {
      count: String(settings.count),
      seed: String(settings.seed),
      source,
    },
    settings.shorter,
  );
  return draftPrompt(template, source, messages, settings.maxOutputTokens, settings.temperature);
}

export async function draftPrompt(
  template: GenerationTemplate,
  source: string,
  messages: ModelRequest['messages'],
  maxOutputTokens = DEFAULT_MAX_OUTPUT_TOKENS,
  temperature?: number,
): Promise<Prompt> {
  return {
    request: {
      messages,
      jsonSchema: { name: template.id, schema: template.schema },
      maxOutputTokens,
      ...(temperature !== undefined && { temperature }),
    },
    template: `${template.id}@${template.version}`,
    sourceHash: `sha256:${await sha256Hex(source)}`,
    promptHash: `sha256:${await sha256Hex(canonicalJson(messages))}`,
  };
}

/** The same UTF-8 limit applies to case, attack and label drafts. */
export function draftMessages(
  who: string,
  template: GenerationTemplate,
  values: TemplateVars,
  shorter: string,
): ModelRequest['messages'] {
  const { system, user } = renderTemplate(template, values);
  const bytes = utf8Length(system) + utf8Length(user);
  if (bytes > MAX_BYTES) {
    throw new RangeError(
      `${who}: the rendered prompt has ${bytes} bytes, and the limit is ${MAX_BYTES}. ${shorter}`,
    );
  }
  return [
    { role: 'system', content: system },
    { role: 'user', content: user },
  ];
}

/** The canonical JSON of the source. A text that has a lone surrogate has none. */
function sourceText(who: string, source: Record<string, unknown>): string {
  try {
    return canonicalJson(source);
  } catch (error) {
    const reason = errorMessage(error).replace(/^canonicalJson: /, '');
    throw new TypeError(`${who}: the source is not text that JSON can hold: ${reason}`);
  }
}

function utf8Length(text: string): number {
  return new TextEncoder().encode(text).length;
}

/**
 * Calls the model once. After `timeoutMs` it aborts the signal of the call and stops waiting, so a
 * client that ignores the signal cannot hold the caller, and its late reply goes nowhere. A reply
 * that returns after the caller aborted or after the deadline is discarded too: a client that
 * blocks the event loop, or aborts the caller as it answers, still ends the call. Whatever goes
 * wrong is wrapped, so that the caller sees an infrastructure error with the cause.
 */
export async function askModel(
  subject: string,
  model: ModelClient,
  request: ModelRequest,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  signal?: AbortSignal,
): Promise<ModelReply> {
  const controller = new AbortController();
  const { promise: deadline, reject } = Promise.withResolvers<never>();
  const onAbort = () => {
    reject(signal?.reason);
    controller.abort(signal?.reason);
  };
  signal?.addEventListener('abort', onAbort, { once: true });
  const timedOut = () => new Error(`timed out after ${timeoutMs} ms`);
  const started = performance.now();
  const timer = setTimeout(() => {
    controller.abort();
    reject(timedOut());
  }, timeoutMs);
  try {
    const reply = await Promise.race([model.generate(request, controller.signal), deadline]);
    signal?.throwIfAborted();
    if (performance.now() - started >= timeoutMs) throw timedOut();
    return reply;
  } catch (error) {
    signal?.throwIfAborted();
    throw modelCallFailed(subject, error);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
  }
}

/**
 * Checks the whole reply, then drops the candidates that repeat a case. One candidate that is not
 * valid rejects the reply: nothing is kept from it.
 */
async function readReply(
  reply: ModelReply,
  settings: Settings,
  prompt: Prompt,
): Promise<GeneratedCases> {
  const { subject } = settings.kind;
  const { text, model } = readTextEnvelope(reply, subject);
  const candidates = replyCandidates(reply, text, settings);
  const rows = checkRows(candidates, provenance(settings.model, prompt, model, settings), settings);
  const usage = readPortUsage(reply, subject);
  const kept = await withoutRepeats(rows, settings.taken);
  if (kept.length === 0) {
    throw infrastructureError(
      `${subject} produced no new case: all ${rows.length} candidates repeat an existing case or an earlier candidate`,
    );
  }
  return {
    rows: kept,
    discarded: rows.length - kept.length,
    ...(usage && { usage }),
  };
}

function unreadable(subject: string, detail: string, cause?: unknown): Error {
  const preview =
    detail.length > MAX_REPLY_DETAIL
      ? `${detail.slice(0, MAX_REPLY_DETAIL).toWellFormed()}…`
      : detail;
  return replyUnreadable(subject, preview, cause);
}

/** The cases of the reply: exactly `{ cases }`, with `count` items of exactly `{ input, expected }`. */
function readCandidates(object: Record<string, unknown>, settings: Settings): Candidate[] {
  const { subject } = settings.kind;
  const { count } = settings;
  const problem = fieldsProblem(object, ['cases']);
  if (problem !== undefined) throw unreadable(subject, problem);
  const { cases } = object;
  if (!Array.isArray(cases)) {
    throw unreadable(subject, `"cases" must be an array, got ${describeValue(cases)}`);
  }
  if (cases.length !== count) {
    throw unreadable(subject, `"cases" must have exactly ${count} items, got ${cases.length}`);
  }
  return cases.map((item: unknown, index) => candidateAt(item, index, settings));
}

/**
 * Checks the text and structured output against independent limits. The structured object wins
 * over text, and only the candidate values that passed its byte check can reach the draft.
 */
function replyCandidates(reply: ModelReply, text: string, settings: Settings): Candidate[] {
  const { subject } = settings.kind;
  if (utf8Length(text) > MAX_BYTES) {
    throw unreadable(subject, `the reply text has more than ${MAX_BYTES} bytes`);
  }
  const json = readTextField(reply, 'json', subject);
  let structured: string | undefined;
  if (json !== undefined) {
    try {
      structured = canonicalJson(json);
    } catch (error) {
      throw unreadable(subject, `the structured output is not JSON: ${errorMessage(error)}`, error);
    }
    if (utf8Length(structured) > MAX_BYTES) {
      throw unreadable(subject, `the structured output has more than ${MAX_BYTES} bytes`);
    }
  }
  const payload = structured?.startsWith('{') ? structured : text;
  return readCandidates(readObject(payload, undefined, subject), settings);
}

function candidateAt(item: unknown, index: number, settings: Settings): Candidate {
  const { kind, nullExpected } = settings;
  if (!isPlainObject(item)) {
    throw unreadable(kind.subject, `cases[${index}] must be an object, got ${describeValue(item)}`);
  }
  const problem = fieldsProblem(item, ['input', 'expected']);
  if (problem !== undefined) throw unreadable(kind.subject, `cases[${index}]: ${problem}`);
  if (kind.textInputs && typeof item['input'] !== 'string') {
    throw unreadable(
      kind.subject,
      `cases[${index}].input must be a string, got ${describeValue(item['input'])}`,
    );
  }
  if (nullExpected && item['expected'] !== null) {
    throw unreadable(
      kind.subject,
      `cases[${index}].expected must be null, got ${describeValue(item['expected'])}`,
    );
  }
  return item as Candidate;
}

/** What every row records about the call that made it. */
export function provenance(
  model: ModelClient,
  prompt: Prompt,
  replyModel: string,
  cases?: Pick<Settings, 'seed' | 'metadata'>,
): Metadata {
  return {
    generated: true,
    'generation.model': model.id,
    'generation.replyModel': replyModel,
    'generation.template': prompt.template,
    ...(cases && { 'generation.seed': cases.seed }),
    'generation.sourceHash': prompt.sourceHash,
    'generation.promptHash': prompt.promptHash,
    ...cases?.metadata,
  };
}

/**
 * Validates every candidate with the rule of `casesFromRows`. A candidate gets its id from its
 * input only after the check, because a candidate that repeats an input would repeat its id and
 * fail the check. Until then the id is the number of the candidate. A draft must also fit in a case
 * file, so it must not have more levels than a case file may have.
 */
function checkRows(
  candidates: readonly Candidate[],
  metadata: Metadata,
  settings: Settings,
): Row[] {
  const { subject } = settings.kind;
  const rows = candidates.map(({ input, expected }, index) => ({
    id: String(index + 1),
    input,
    ...(expected != null && { expected }),
    tags: [TAG, ...settings.tags],
    metadata: { ...metadata },
  }));
  let checked: Row[];
  try {
    checked = casesFromRows(rows, { source: 'cases' });
  } catch (error) {
    throw unreadable(subject, errorMessage(error), error);
  }
  for (const [index, row] of checked.entries()) {
    if (caseRowTooDeep(row)) {
      throw unreadable(
        subject,
        `cases: row ${index + 1}: nested deeper than ${MAX_CASE_FILE_DEPTH} levels`,
      );
    }
  }
  return checked;
}

/**
 * Gives each row the id `generated-` and the SHA-256 of the canonical JSON of its input, and keeps
 * the first row of each input. A row is dropped when its id or its canonical input is taken by an
 * existing case or an earlier row. There is no trimming, no case folding and no similarity.
 */
async function withoutRepeats(rows: readonly Row[], taken: Taken): Promise<Row[]> {
  const inputs = rows.map(({ input }) => canonicalJson(input));
  const ids = await Promise.all(inputs.map(async (input) => `generated-${await sha256Hex(input)}`));
  const kept: Row[] = [];
  for (const [index, row] of rows.entries()) {
    const id = ids[index] as string;
    const input = inputs[index] as string;
    if (taken.ids.has(id) || taken.inputs.has(input)) continue;
    taken.ids.add(id);
    taken.inputs.add(input);
    kept.push({ ...row, id });
  }
  return kept;
}
