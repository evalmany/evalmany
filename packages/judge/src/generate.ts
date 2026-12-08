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
  optionNames,
  rejectUnknownKeys,
  requireText,
  validateSignal,
} from '@trialkit/core/internal';
import {
  canonicalJson,
  describeValue,
  errorMessage,
  isPlainObject,
  sha256Hex,
} from '@trialkit/core/util';
import { casesV1 } from './generation-templates.js';
import { readPortUsage } from './model-reply.js';
import { isModelClient, temperatureOption } from './options.js';
import {
  fieldsProblem,
  modelCallFailed,
  readObject,
  readTextEnvelope,
  readTextField,
  replyUnreadable,
} from './reply.js';
import { renderTemplate } from './template.js';

// `generateCases` takes and returns these types of core, which is a peer. The re-export lets an app
// that does not list core name them, for example in the declaration of a function that returns the
// rows (otherwise TS2883).
export type { EvalCase, TokenUsage } from '@trialkit/core';

/** A text that the model bases cases on. */
export interface SourceDocument {
  /** A non-empty string, unique in the source. The model sees it. */
  id: string;
  /** A non-empty string. */
  text: string;
}

/**
 * What the model bases the cases on: exactly one of these. The model sees only the `input` and the
 * `expected` value of each seed case, the id and the text of each document, or the description.
 */
export type CaseSource =
  | { cases: readonly EvalCase<unknown, unknown>[]; documents?: never; description?: never }
  | { documents: readonly SourceDocument[]; cases?: never; description?: never }
  | { description: string; cases?: never; documents?: never };

export interface GenerateCasesOptions {
  /** The model that drafts the cases. Each row records its `id`. */
  model: ModelClient;
  /**
   * `{ cases }` (seed cases to imitate), `{ documents }` (texts that the cases are about) or
   * `{ description }` (what the cases look like, also the form of `input` and `expected`). Each is
   * non-empty. Seed cases never come back as rows.
   */
  source: CaseSource;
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

const OPTIONS = optionNames<GenerateCasesOptions>({
  model: true,
  source: true,
  count: true,
  existing: true,
  seed: true,
  maxOutputTokens: true,
  temperature: true,
  requestTimeoutMs: true,
  signal: true,
});

export interface GeneratedCases {
  /**
   * The new cases, in reply order. Each has the id `generated-<sha256 of its input>`, the tag
   * `generated` and the metadata `generated`, `generation.model`, `generation.replyModel`,
   * `generation.template`, `generation.seed`, `generation.sourceHash` and `generation.promptHash`.
   */
  rows: EvalCase<unknown, unknown>[];
  /** How many candidates were dropped because they repeated an existing case or an earlier one. */
  discarded: number;
  /** Checked port usage, without rounding or zero-filling counts. Absent when unreported. */
  usage?: TokenUsage;
}

const WHO = 'generateCases';
const SUBJECT = 'case generation';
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

type Row = EvalCase<unknown, unknown>;

/** The ids and the canonical inputs of the cases that a new row must not repeat. */
interface Taken {
  ids: Set<string>;
  inputs: Set<string>;
}

/** The options after the checks. `source` is what the model sees of the source. */
interface Settings {
  model: ModelClient;
  source: Record<string, unknown>;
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
  sourceHash: string;
  promptHash: string;
}

/** One case that the reply holds, before the checks of a case. */
type Candidate = {
  input: unknown;
  expected: unknown;
};

/**
 * Asks a model once for `count` new cases, and returns them as rows to review. A person reads and
 * edits the draft (`writeCases` in `@trialkit/cases/write` makes the file), then copies the cases
 * that they approve into the dataset. The references that the model writes are not ground truth.
 *
 * It calls `model.generate` once: no retries, no cache, no refill of dropped candidates. Options
 * that are not valid throw a `TypeError` or a `RangeError` before the call. A call that fails, a
 * reply that is not exactly `{ "cases": [{ "input", "expected" }] }` with `count` valid cases, and a
 * reply without a new case throw an infrastructure error (see `infrastructureError`), and no case
 * is returned. Failed calls can still cost money; `maxOutputTokens` and `requestTimeoutMs` are not
 * a hard limit on cost.
 */
export async function generateCases(options: GenerateCasesOptions): Promise<GeneratedCases> {
  const settings = checkOptions(options);
  settings.signal?.throwIfAborted();
  const prompt = await renderPrompt(settings);
  settings.signal?.throwIfAborted();
  const reply = await askModel(
    settings.model,
    prompt.request,
    settings.requestTimeoutMs,
    settings.signal,
  );
  return readReply(reply, settings, prompt);
}

/** Checks the options in the order of their documentation: the first problem wins. */
function checkOptions(options: unknown): Settings {
  if (!isPlainObject(options)) {
    throw new TypeError(`${WHO}: options must be an object, got ${describeValue(options)}`);
  }
  rejectUnknownKeys(WHO, options, OPTIONS);
  const { model, source, count, temperature } = options;
  const { existing = [], seed = 0, maxOutputTokens = DEFAULT_MAX_OUTPUT_TOKENS } = options;
  const { requestTimeoutMs = DEFAULT_TIMEOUT_MS } = options;
  const { signal } = options;
  if (!isModelClient(model)) {
    throw new TypeError(
      `${WHO}: model must be a ModelClient (an id and a generate function), got ${describeValue(model)}`,
    );
  }
  const { shown, seeds } = readSource(source);
  // The properties are checked in this order.
  return {
    model,
    source: shown,
    count: integerOption('count', count, 1, MAX_COUNT),
    taken: takenBy([...existingCases(existing), ...seeds]),
    seed: integerOption('seed', seed, 0, MAX_SEED),
    maxOutputTokens: integerOption('maxOutputTokens', maxOutputTokens, 1, MAX_OUTPUT_TOKENS),
    temperature: temperatureOption(WHO, temperature),
    requestTimeoutMs: timeoutOption(requestTimeoutMs),
    signal: checkedSignal(signal),
  };
}

/** The signal is the last option checked, after the request deadline. */
function checkedSignal(signal: unknown): AbortSignal | undefined {
  try {
    validateSignal(signal);
  } catch (cause) {
    throw new TypeError(`${WHO}: ${errorMessage(cause)}`, { cause });
  }
  return signal == null ? undefined : (signal as AbortSignal);
}

/** The exactly one of `cases`, `documents` and `description`, as the model sees it. */
function readSource(source: unknown): { shown: Record<string, unknown>; seeds: Row[] } {
  if (isPlainObject(source) && Object.keys(source).length === 1) {
    const { cases, documents, description } = source;
    if (Object.hasOwn(source, 'cases')) {
      const seeds = casesFromRows(cases, { source: 'source.cases' });
      const shown = seeds.map(({ input, expected }) => ({ input, expected: expected ?? null }));
      return { shown: { cases: shown }, seeds };
    }
    if (Object.hasOwn(source, 'documents')) {
      return { shown: { documents: readDocuments(documents) }, seeds: [] };
    }
    if (Object.hasOwn(source, 'description')) {
      requireText(`${WHO}: source.description`, description);
      return { shown: { description }, seeds: [] };
    }
  }
  throw new TypeError(
    `${WHO}: source must have exactly one of "cases", "documents" or "description", got ${describeValue(source)}`,
  );
}

function readDocuments(documents: unknown): SourceDocument[] {
  if (!(Array.isArray(documents) && documents.length > 0)) {
    throw new TypeError(
      `${WHO}: source.documents must be a non-empty array of { id, text }, got ${describeValue(documents)}`,
    );
  }
  const ids = new Set<string>();
  return documents.map((document: unknown, index) => {
    const path = `source.documents[${index}]`;
    if (!isPlainObject(document)) {
      throw new TypeError(`${WHO}: ${path} must be an object, got ${describeValue(document)}`);
    }
    const problem = fieldsProblem(document, ['id', 'text']);
    if (problem !== undefined) throw new TypeError(`${WHO}: ${path}: ${problem}`);
    const { id, text } = document;
    requireText(`${WHO}: ${path}.id`, id);
    requireText(`${WHO}: ${path}.text`, text);
    if (ids.has(id)) throw new TypeError(`${WHO}: two documents have the id ${describeValue(id)}`);
    ids.add(id);
    return { id, text };
  });
}

function existingCases(existing: unknown): Row[] {
  if (!Array.isArray(existing)) {
    throw new TypeError(
      `${WHO}: existing must be an array of cases, got ${describeValue(existing)}`,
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

function integerOption(name: string, value: unknown, min: number, max: number): number {
  if (typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max) {
    return value;
  }
  throw new RangeError(
    `${WHO}: ${name} must be an integer from ${min} to ${max}, got ${describeValue(value)}`,
  );
}

function timeoutOption(value: unknown): number {
  if (typeof value === 'number' && value > 0 && value <= MAX_TIMER_MS) return value;
  throw new RangeError(
    `${WHO}: requestTimeoutMs must be a number above 0 and at most ${MAX_TIMER_MS}, got ${describeValue(value)}`,
  );
}

/**
 * Renders the prompts, and hashes what the model sees. `sourceHash` is the hash of the canonical
 * JSON of the source, and `promptHash` the hash of the canonical JSON of the two messages.
 */
async function renderPrompt(settings: Settings): Promise<Prompt> {
  const source = sourceText(settings.source);
  const { system, user } = renderTemplate(casesV1, {
    count: String(settings.count),
    seed: String(settings.seed),
    source,
  });
  const bytes = utf8Length(system) + utf8Length(user);
  if (bytes > MAX_BYTES) {
    throw new RangeError(
      `${WHO}: the rendered prompt has ${bytes} bytes, and the limit is ${MAX_BYTES}. Use a shorter source`,
    );
  }
  const messages = [
    { role: 'system' as const, content: system },
    { role: 'user' as const, content: user },
  ];
  const { maxOutputTokens, temperature } = settings;
  return {
    request: {
      messages,
      jsonSchema: { name: casesV1.id, schema: casesV1.schema },
      maxOutputTokens,
      ...(temperature !== undefined && { temperature }),
    },
    sourceHash: `sha256:${await sha256Hex(source)}`,
    promptHash: `sha256:${await sha256Hex(canonicalJson(messages))}`,
  };
}

/** The canonical JSON of the source. A text that has a lone surrogate has none. */
function sourceText(source: Record<string, unknown>): string {
  try {
    return canonicalJson(source);
  } catch (error) {
    const reason = errorMessage(error).replace(/^canonicalJson: /, '');
    throw new TypeError(`${WHO}: the source is not text that JSON can hold: ${reason}`);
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
async function askModel(
  model: ModelClient,
  request: ModelRequest,
  timeoutMs: number,
  signal: AbortSignal | undefined,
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
    throw modelCallFailed(SUBJECT, error);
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
  const { text, model } = readTextEnvelope(reply, SUBJECT);
  const candidates = replyCandidates(reply, text, settings.count);
  const rows = checkRows(candidates, provenance(settings, prompt, model));
  const usage = readPortUsage(reply, SUBJECT);
  const kept = await withoutRepeats(rows, settings.taken);
  if (kept.length === 0) {
    throw infrastructureError(
      `${SUBJECT} produced no new case: all ${rows.length} candidates repeat an existing case or an earlier candidate`,
    );
  }
  return {
    rows: kept,
    discarded: rows.length - kept.length,
    ...(usage && { usage }),
  };
}

function unreadable(detail: string, cause?: unknown): Error {
  const preview =
    detail.length > MAX_REPLY_DETAIL
      ? `${detail.slice(0, MAX_REPLY_DETAIL).toWellFormed()}…`
      : detail;
  return replyUnreadable(SUBJECT, preview, cause);
}

/** The cases of the reply: exactly `{ cases }`, with `count` items of exactly `{ input, expected }`. */
function readCandidates(object: Record<string, unknown>, count: number): Candidate[] {
  const problem = fieldsProblem(object, ['cases']);
  if (problem !== undefined) throw unreadable(problem);
  const { cases } = object;
  if (!Array.isArray(cases)) {
    throw unreadable(`"cases" must be an array, got ${describeValue(cases)}`);
  }
  if (cases.length !== count) {
    throw unreadable(`"cases" must have exactly ${count} items, got ${cases.length}`);
  }
  return cases.map((item: unknown, index) => candidateAt(item, index));
}

/**
 * Checks the text and structured output against independent limits. The structured object wins
 * over text, and only the candidate values that passed its byte check can reach the draft.
 */
function replyCandidates(reply: ModelReply, text: string, count: number): Candidate[] {
  if (utf8Length(text) > MAX_BYTES) {
    throw unreadable(`the reply text has more than ${MAX_BYTES} bytes`);
  }
  const json = readTextField(reply, 'json', SUBJECT);
  let structured: string | undefined;
  if (json !== undefined) {
    try {
      structured = canonicalJson(json);
    } catch (error) {
      throw unreadable(`the structured output is not JSON: ${errorMessage(error)}`, error);
    }
    if (utf8Length(structured) > MAX_BYTES) {
      throw unreadable(`the structured output has more than ${MAX_BYTES} bytes`);
    }
  }
  const payload = structured?.startsWith('{') ? structured : text;
  return readCandidates(readObject(payload, undefined, SUBJECT), count);
}

function candidateAt(item: unknown, index: number): Candidate {
  if (!isPlainObject(item)) {
    throw unreadable(`cases[${index}] must be an object, got ${describeValue(item)}`);
  }
  const problem = fieldsProblem(item, ['input', 'expected']);
  if (problem !== undefined) throw unreadable(`cases[${index}]: ${problem}`);
  return item as Candidate;
}

/** What every row records about the call that made it. */
function provenance(settings: Settings, prompt: Prompt, replyModel: string): Metadata {
  return {
    generated: true,
    'generation.model': settings.model.id,
    'generation.replyModel': replyModel,
    'generation.template': `${casesV1.id}@${casesV1.version}`,
    'generation.seed': settings.seed,
    'generation.sourceHash': prompt.sourceHash,
    'generation.promptHash': prompt.promptHash,
  };
}

/**
 * Validates every candidate with the rule of `casesFromRows`. A candidate gets its id from its
 * input only after the check, because a candidate that repeats an input would repeat its id and
 * fail the check. Until then the id is the number of the candidate. A draft must also fit in a case
 * file, so it must not have more levels than a case file may have.
 */
function checkRows(candidates: readonly Candidate[], metadata: Metadata): Row[] {
  const rows = candidates.map(({ input, expected }, index) => ({
    id: String(index + 1),
    input,
    ...(expected != null && { expected }),
    tags: [TAG],
    metadata: { ...metadata },
  }));
  let checked: Row[];
  try {
    checked = casesFromRows(rows, { source: 'cases' });
  } catch (error) {
    throw unreadable(errorMessage(error), error);
  }
  for (const [index, row] of checked.entries()) {
    if (caseRowTooDeep(row)) {
      throw unreadable(`cases: row ${index + 1}: nested deeper than ${MAX_CASE_FILE_DEPTH} levels`);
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
