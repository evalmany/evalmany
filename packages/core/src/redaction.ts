import type { EventInput } from './events.js';
import { isPlainObject, plainEventText, plainJsonContainerKind } from './json.js';
import { isLogEntry, LOG_ATTACHMENT } from './logs.js';
import { observePromiseRejection } from './promises.js';
import { RUN_ATTACHMENT } from './recorder.js';
import { type Span, validateSpans } from './spans.js';
import { describeValue } from './text.js';
import type { ErrorInfo, Metadata, Score, TrialOutcome } from './types.js';
import { rejectUnknownKeys } from './validate.js';

type Start = Extract<EventInput, { type: 'RunStarted' }>;
type Attachment = Extract<EventInput, { type: 'AttachmentAdded' }>;
type Trial = Extract<EventInput, { type: 'TrialCompleted' }>;
type Case = Extract<EventInput, { type: 'CaseCompleted' }>;
type Check = Extract<EventInput, { type: 'CheckCompleted' }>;
type Diagnostic = { type: 'Diagnostic'; error: ErrorInfo };
type Redactable = Start | Attachment | Trial | Case | Check | Diagnostic;
export type CaseContext = { readonly expected?: unknown; readonly metadata?: Readonly<Metadata> };
type WritableScore = Omit<Score, 'reason' | 'data'> & { reason?: string; data?: unknown };

/** Evidence and read-only context for one record. */
export type RedactionRecord =
  | Pick<Start, 'type' | 'labels' | 'config'>
  | (Pick<Attachment, 'type' | 'value'> & {
      readonly name: string;
      readonly outcome?: TrialOutcome | 'skip';
    })
  | (Pick<Trial, 'type' | 'outcome'> & {
      readonly scores: readonly WritableScore[];
      spans?: Trial['spans'];
      metrics?: Trial['metrics'];
      error?: ErrorInfo;
      traceId?: string;
    })
  | (Pick<Case, 'type' | 'reason'> & CaseContext)
  | Pick<Check, 'type' | 'reason' | 'data'>
  | Diagnostic;

/** Replaces recorded evidence synchronously, without changing its type or structural fields. */
export type Redact = (record: RedactionRecord) => RedactionRecord;

export const REDACTION_MARKER = '[redaction failed]';
const FIELDS = {
  RunStarted: ['labels', 'config'],
  AttachmentAdded: ['value'],
  TrialCompleted: ['scores', 'spans', 'metrics', 'error', 'traceId'],
  CaseCompleted: ['reason'],
  CheckCompleted: ['reason', 'data'],
  Diagnostic: ['error'],
} as const;

type Fields = Record<string, unknown>;

export class RunRedaction {
  #failed = false;
  readonly #redact: Redact;

  constructor(redact: Redact) {
    this.#redact = redact;
  }

  get failed(): boolean {
    return this.#failed;
  }

  record<T extends Redactable>(event: T, context?: CaseContext | TrialOutcome | 'skip'): T {
    const fields = FIELDS[event.type];
    const source = event as Fields;
    try {
      const hints = recordHints(event, context);
      const input: Fields = { type: event.type, ...hints };
      for (const key of fields) if (Object.hasOwn(source, key)) input[key] = source[key];
      const copy = JSON.parse(JSON.stringify(input)) as RedactionRecord;
      const caseContext = typeof context === 'object' ? context : undefined;
      const replacement = this.#redact(
        caseContext === undefined ? copy : Object.assign(copy, caseContext),
      );
      const changed = snapshot(replacement, caseContext);
      if (
        changed['type'] !== event.type ||
        !Object.entries(hints).every(([key, value]) => changed[key] === value)
      )
        invalid();
      if (
        Object.keys(changed).some(
          (key) =>
            key !== 'type' &&
            !Object.hasOwn(hints, key) &&
            !(fields as readonly string[]).includes(key),
        )
      )
        invalid();
      validate(event, changed);
      return apply(event, fields, changed);
    } catch (error) {
      if (typeof error === 'object' && error !== null) observePromiseRejection(error);
      this.#failed = true;
      return apply(event, fields, markers(event));
    }
  }
}

function recordHints(event: Redactable, outcome: unknown): Fields {
  if (event.type === 'AttachmentAdded')
    return { name: event.name, ...(outcome !== undefined && { outcome }) };
  if (event.type === 'TrialCompleted') return { outcome: event.outcome };
  return {};
}

/** Preserve the recorded property order when a policy does not change the evidence. */
function apply<T extends Redactable>(original: T, fields: readonly string[], changed: Fields): T {
  const result = { ...original };
  const data = result as Fields;
  for (const key of fields) {
    if (Object.hasOwn(changed, key)) data[key] = changed[key];
    else delete data[key];
  }
  return result;
}

function snapshot(value: unknown, caseContext: CaseContext | undefined): Fields {
  try {
    let payload = value;
    if (caseContext !== undefined && plainJsonContainerKind(value) === 'object') {
      const properties = Object.getOwnPropertyDescriptors(value);
      for (const key of ['expected', 'metadata'] as const) {
        const replacement: unknown = properties[key]?.value;
        if (replacement !== caseContext[key]) observePromises(replacement);
        delete properties[key];
      }
      payload = Object.create(null, properties);
    }
    const copy: unknown = JSON.parse(plainEventText(payload));
    if (isPlainObject(copy)) return copy;
  } catch {
    observePromises(value);
  }
  return invalid();
}

function observePromises(root: unknown, seen = new Set<object>()): void {
  const pending = [root];
  while (pending.length > 0) {
    const value = pending.pop();
    if (
      value === null ||
      (typeof value !== 'object' && typeof value !== 'function') ||
      seen.has(value)
    )
      continue;
    seen.add(value);
    if (observePromiseRejection(value, (child) => observePromises(child, seen))) continue;
    try {
      const descriptors = Object.getOwnPropertyDescriptors(value);
      for (const key of Reflect.ownKeys(descriptors)) {
        const field = Reflect.get(descriptors, key) as PropertyDescriptor;
        if (Object.hasOwn(field, 'value')) pending.push(field.value);
      }
    } catch {
      // Do not invoke accessors or report an error from a proxy's reflection traps.
    }
  }
}

function invalid(): never {
  throw new TypeError(REDACTION_MARKER);
}

function validate(event: Redactable, changed: Fields): void {
  if (event.type === 'RunStarted') validateRun(event, changed);
  else if (event.type === 'TrialCompleted') validateTrial(event, changed);
  else if (event.type === 'AttachmentAdded') {
    if (!Object.hasOwn(changed, 'value')) invalid();
  } else if (event.type === 'Diagnostic') validateError(changed['error']);
  else optionalText(changed['reason']);
}

function validateRun(event: Start, { labels, config }: Fields): void {
  const keys = Object.keys(event.labels);
  if (
    !isPlainObject(labels) ||
    Object.keys(labels).length !== keys.length ||
    keys.some((key) => !Object.hasOwn(labels, key) || typeof labels[key] !== 'string')
  )
    invalid();
  if (event.config === undefined ? config !== undefined : !isPlainObject(config)) invalid();
}

function validateTrial(event: Trial, changed: Fields): void {
  const { scores, spans, metrics, error, traceId } = changed;
  if (spans !== undefined) changed['spans'] = validateSpans(spans, 'redact');
  if (
    metrics !== undefined &&
    (!isPlainObject(metrics) || Object.values(metrics).some((value) => typeof value !== 'number'))
  )
    invalid();
  if (error !== undefined) validateError(error);
  optionalText(traceId);
  validateScores(event.scores, scores);
  syncAssertionReason(event.scores, scores);
}

function optionalText(value: unknown): void {
  if (value !== undefined && typeof value !== 'string') invalid();
}

function validateError(error: unknown): void {
  let value = error;
  do {
    if (
      !isPlainObject(value) ||
      typeof value['name'] !== 'string' ||
      typeof value['message'] !== 'string'
    )
      invalid();
    if (Object.keys(value).some((key) => !['name', 'message', 'stack', 'cause'].includes(key)))
      invalid();
    optionalText(value['stack']);
    value = value['cause'];
  } while (value !== undefined);
}

function validateScores(
  original: readonly Score[],
  value: unknown,
): asserts value is WritableScore[] {
  if (!Array.isArray(value) || value.length !== original.length) invalid();
  for (const [index, before] of original.entries()) {
    const score: unknown = value[index];
    if (
      !(
        isPlainObject(score) &&
        (['name', 'version', 'value', 'pass'] as const).every((key) => score[key] === before[key])
      )
    )
      invalid();
    if (
      Object.keys(score).some(
        (key) => !['name', 'version', 'value', 'pass', 'reason', 'data'].includes(key),
      )
    )
      invalid();
    optionalText(score['reason']);
  }
}

/** A generated assertion reason must follow its score unless the hook replaced it explicitly. */
function syncAssertionReason(original: readonly Score[], changed: WritableScore[]): void {
  const last = original.at(-1);
  const assertion = changed.at(-1);
  if (
    last?.name !== 'assert' ||
    last.pass ||
    last.reason === undefined ||
    assertion?.reason !== last.reason
  )
    return;
  const reason = (score: Score) => `${score.name}: ${score.reason ?? `value ${score.value}`}`;
  const index = original.findIndex(
    (score) => score !== last && !score.pass && reason(score) === last.reason,
  );
  const source = changed[index];
  if (source !== undefined) assertion.reason = reason(source);
}

function markers(event: Redactable): Fields {
  switch (event.type) {
    case 'RunStarted':
      return {
        labels: Object.fromEntries(Object.keys(event.labels).map((key) => [key, REDACTION_MARKER])),
        ...(event.config !== undefined && { config: { redaction: REDACTION_MARKER } }),
      };
    case 'AttachmentAdded':
      return { value: attachmentMarker(event) };
    case 'TrialCompleted':
      return {
        scores: event.scores.map((score) => ({ ...score, ...textMarkers(score) })),
        ...(event.spans !== undefined && { spans: spanMarkers(event.spans) }),
        ...(event.metrics !== undefined && { metrics: { [REDACTION_MARKER]: 0 } }),
        ...(event.error !== undefined && { error: errorMarker(event.error) }),
        ...(event.traceId !== undefined && { traceId: '' }),
      };
    case 'CaseCompleted':
    case 'CheckCompleted':
      return textMarkers(event);
    case 'Diagnostic':
      return { error: errorMarker(event.error) };
  }
}

function textMarkers(value: { reason?: string; data?: unknown }): Fields {
  return {
    ...(value.reason !== undefined && { reason: REDACTION_MARKER }),
    ...(Object.hasOwn(value, 'data') && { data: REDACTION_MARKER }),
  };
}

function attachmentMarker({ name, value }: Attachment): unknown {
  if (name === RUN_ATTACHMENT && isPlainObject(value)) {
    return {
      ...(value['input'] !== undefined && { input: REDACTION_MARKER }),
      ...(value['output'] !== undefined && { output: REDACTION_MARKER }),
    };
  }
  if (name === LOG_ATTACHMENT && isLogEntry(value)) {
    return {
      sequence: value.sequence,
      offsetMs: value.offsetMs,
      message: REDACTION_MARKER,
      ...(value.data !== undefined && { data: REDACTION_MARKER }),
    };
  }
  return REDACTION_MARKER;
}

function spanMarkers(spans: readonly Span[]): Span[] {
  const ids = new Map<string, string>();
  return spans.map(({ spanId, parentSpanId, ...span }, index) => {
    const parent = parentSpanId === undefined ? undefined : ids.get(parentSpanId);
    const id = `redacted-${index + 1}`;
    ids.set(spanId, id);
    return {
      ...span,
      name: REDACTION_MARKER,
      spanId: id,
      attributes: { redaction: REDACTION_MARKER },
      ...(parent !== undefined && { parentSpanId: parent }),
    };
  });
}

function errorMarker(error: ErrorInfo): ErrorInfo {
  return {
    name: REDACTION_MARKER,
    message: REDACTION_MARKER,
    ...(error.stack !== undefined && { stack: REDACTION_MARKER }),
    ...(error.cause !== undefined && { cause: errorMarker(error.cause) }),
  };
}

/** Omits passing task outputs; optionally clips the remaining output text to maxChars code points. */
export function omitPassingOutputs(options: { maxChars?: number | undefined } = {}): Redact {
  rejectUnknownKeys('omitPassingOutputs', options, ['maxChars']);
  const { maxChars } = options;
  if (maxChars !== undefined && !(Number.isSafeInteger(maxChars) && maxChars >= 0)) {
    throw new RangeError(
      `maxChars must be a non-negative safe integer, got ${describeValue(maxChars)}; omit maxChars for no cap`,
    );
  }
  return (record) => {
    if (
      record.type !== 'AttachmentAdded' ||
      record.name !== RUN_ATTACHMENT ||
      !isPlainObject(record.value) ||
      !Object.hasOwn(record.value, 'output')
    )
      return record;
    const { value } = record;
    const original = value['output'];
    const output = record.outcome === 'pass' ? '[output omitted]' : capOutput(original, maxChars);
    return output === original ? record : { ...record, value: { ...value, output } };
  };
}

function capOutput(output: unknown, cap: number | undefined): unknown {
  if (cap === undefined) return output;
  const text = typeof output === 'string' ? output : JSON.stringify(output);
  if (text.length <= cap) return output;
  let length = 0;
  let end = 0;
  for (const point of text) {
    if (length < cap) end += point.length;
    length++;
  }
  return length <= cap ? output : `${text.slice(0, end)}… [original length: ${length}]`;
}
