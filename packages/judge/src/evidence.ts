import type { EvalCase, Span } from '@evalmany/core';
import {
  canonicalJson,
  describeValue,
  errorMessage,
  isPlainObject,
  misuseError,
  trimText,
} from '@evalmany/core/util';
import {
  ConversationProblem,
  type ConversationTurn,
  checkedConversationTurns,
  conversationValue,
} from './conversation.js';
import { copyMcpSnapshot, readMcp } from './mcp.js';
import {
  dataProperty,
  JsonSnapshot,
  NO_SNAPSHOT,
  requirePlainObject,
  SnapshotProblem,
} from './snapshot.js';
import type { EvidenceField } from './template.js';
import { trajectoryText } from './trajectory.js';

/** The rule that turns evidence into prompt text. The score records it, so `settingsHash` covers it. */
export const EVIDENCE_RULE = 'fields@1';

/**
 * The evidence that a metric judge reads. A field that is `undefined` is misuse at run time (the
 * trial ends in `error`), not a type error, so that a picker can pass on what a case lacks.
 */
export type Loose<Ev> = { [K in keyof Ev]: Ev[K] | undefined };

/** What is wrong with a part of the evidence. */
export interface Problem {
  place: string;
  rule: string;
  value: unknown;
}

/** A target can alias a turn. Report a non-scalar's kind without reading its contents. */
function showTarget(value: unknown): string {
  if (typeof value === 'function') return 'a function';
  if (value === null || typeof value !== 'object') return describeValue(value);
  try {
    return Array.isArray(value) ? 'an array' : 'an object';
  } catch {
    return 'an object';
  }
}

/**
 * The misuse error of a problem of the evidence of a case: the trial ends in `error` before the
 * model call. `prefix` names the function and the template, `pairwiseJudge: preference@1`.
 */
export function evidenceMisuse(prefix: string, problem: Problem, caseId: string) {
  const { place, rule, value } = problem;
  let detail = '';
  if (value === undefined) detail = '; the value is missing';
  else if (value !== NO_SNAPSHOT) {
    const shown = place === 'evidence.target' ? showTarget : describeValue;
    detail = `, got ${shown(value)}`;
  }
  return misuseError(`${prefix}: ${place} must be ${rule} for case ${caseId}${detail}`);
}

type Part = string | { value: unknown; text?: string };
type Evidence = Record<string, Part>;
type EvidenceReader = (field: EvidenceField) => unknown;

/** Share selection and reference preflight between both metric clients. */
export function prepareEvidence(
  prefix: string,
  fields: readonly EvidenceField[],
  pick: ((evalCase: EvalCase<unknown, unknown>, output: unknown) => unknown) | undefined,
) {
  const needsReference = pick !== undefined && fields.includes('reference');
  const plain = fields.includes('conversation') || fields.includes('mcp');
  return (
    evalCase: EvalCase<unknown, unknown>,
    output: unknown,
    spans: readonly Span[] | undefined,
  ) => {
    if (needsReference && evalCase.expected == null)
      throw misuseError(
        `${prefix}: evidence.reference needs an expected value for case ${evalCase.id}; the value is missing`,
      );
    const evidence = pick === undefined ? output : pick(evalCase, output);
    if (plain) return readPlainEvidence(fields, evidence, spans, prefix, evalCase.id);
    if (!isObject(evidence)) {
      throw evidenceMisuse(
        prefix,
        { place: 'the evidence', rule: 'an object', value: evidence },
        evalCase.id,
      );
    }
    return readEvidence(
      fields,
      (field) => Reflect.get(evidence, field),
      spans,
      prefix,
      evalCase.id,
    );
  };
}

export function renderEvidence(evidence: Evidence): Record<string, string> {
  const parts: Record<string, string> = {};
  for (const [field, part] of Object.entries(evidence)) {
    parts[field] = typeof part === 'string' ? part : (part.text ?? canonicalJson(part.value));
  }
  return parts;
}

export function decisionState(evidence: Evidence, rubric: string): Record<string, unknown> {
  const state: Record<string, unknown> = { rubric };
  for (const [field, part] of Object.entries(evidence)) {
    const value = typeof part === 'string' ? part : part.value;
    state[field] = field === 'mcp' ? copyMcpSnapshot(value) : value;
  }
  return state;
}

/** Framed JSON checks already encode tools and spans. Decode only when their values are needed. */
function checkedJson(text: string): Part {
  return {
    text,
    get value(): unknown {
      return JSON.parse(text);
    },
  };
}

function readPlainEvidence(
  fields: readonly EvidenceField[],
  evidence: unknown,
  spans: readonly Span[] | undefined,
  prefix: string,
  caseId: string,
): Evidence {
  try {
    requirePlainObject(evidence, 'evidence');
    const get: EvidenceReader = (field) => dataProperty(evidence, field, 'evidence', true);
    return readEvidence(fields, get, spans, prefix, caseId, new JsonSnapshot());
  } catch (error) {
    if (!(error instanceof SnapshotProblem)) throw error;
    throw misuseError(`${prefix}: ${error.message} for case ${caseId}`);
  }
}

function readEvidence(
  fields: readonly EvidenceField[],
  get: EvidenceReader,
  spans: readonly Span[] | undefined,
  prefix: string,
  caseId: string,
  reader?: JsonSnapshot,
): Evidence {
  const parts: Evidence = {};
  let turns: readonly ConversationTurn[] | undefined;
  let target: string | undefined;
  for (const field of fields) {
    if (field === 'target') continue;
    if (field === 'conversation') {
      const withTarget = fields.includes('target');
      const read = readDialogue(get, withTarget, prefix, caseId, reader);
      turns = read.turns;
      target = read.target;
      parts['conversation'] = { value: conversationValue(turns, read.end) };
      if (withTarget) parts['target'] = { value: target ?? null };
      continue;
    }
    const part = readValue(field, get, spans, prefix, turns, target, reader);
    if (typeof part !== 'string' && 'place' in part) throw evidenceMisuse(prefix, part, caseId);
    parts[field] = part;
  }
  return parts;
}

function readValue(
  field: Exclude<EvidenceField, 'conversation' | 'target'>,
  get: EvidenceReader,
  spans: readonly Span[] | undefined,
  prefix: string,
  turns: readonly ConversationTurn[] | undefined,
  target: string | undefined,
  reader: JsonSnapshot | undefined,
): Part | Problem {
  if (field === 'spans') return checkedJson(trajectoryText(prefix, spans));
  if (field !== 'mcp') return readField(field, get(field));
  const read = readMcp(get(field), turns, target, reader);
  return 'reason' in read
    ? { place: 'evidence.mcp', rule: `valid MCP evidence: ${read.reason}`, value: read.snapshot }
    : read;
}

/** Validate all turns before checking an optional assistant target and selecting its prefix. */
function readDialogue(
  get: EvidenceReader,
  withTarget: boolean,
  prefix: string,
  caseId: string,
  reader: JsonSnapshot | undefined,
): { turns: readonly ConversationTurn[]; target?: string; end?: number } {
  const value = get('conversation');
  let turns: readonly ConversationTurn[];
  try {
    turns = checkedConversationTurns(value, reader);
  } catch (error) {
    if (!(error instanceof ConversationProblem)) throw error;
    const rule = `a valid conversation: ${error.message}`;
    throw evidenceMisuse(
      prefix,
      { place: 'evidence.conversation', rule, value: error.snapshot },
      caseId,
    );
  }
  const target = withTarget ? get('target') : undefined;
  if (target == null) return { turns };
  const index = typeof target === 'string' ? turns.findIndex(({ id }) => id === target) : -1;
  const turn = turns[index];
  if (turn?.role !== 'assistant') {
    const rule = 'the ID of an assistant turn of evidence.conversation';
    throw evidenceMisuse(prefix, { place: 'evidence.target', rule, value: target }, caseId);
  }
  return { turns, target: turn.id, end: index + 1 };
}

/** An object that is not an array, also an instance of a class. */
export function isObject(value: unknown): value is object {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** The text at `place` when it is a string that is not blank (ECMAScript whitespace), or its problem. */
export function nonblankText(place: string, value: unknown): string | Problem {
  return typeof value === 'string' && trimText(value) !== ''
    ? value
    : { place, rule: 'a nonblank string', value };
}

/** The text at `place` when it is a string, blank or not, or its problem. */
export function anyText(place: string, value: unknown): string | Problem {
  return typeof value === 'string' ? value : { place, rule: 'a string', value };
}

/** The value of a valid field, or its problem. */
function readField(
  field: Exclude<EvidenceField, 'spans' | 'conversation' | 'target' | 'mcp'>,
  value: unknown,
): Part | Problem {
  switch (field) {
    case 'request':
    case 'reference':
    case 'planSpanId':
      return nonblankText(`evidence.${field}`, value);
    case 'answer':
    case 'responseA':
    case 'responseB':
    case 'plan':
      return anyText(`evidence.${field}`, value);
    case 'sources':
      return readSources(value);
    case 'tools':
      return readTools(value);
    case 'successCriteria':
      return readCriteria(value);
  }
}

/** Numbered sources, in order, with blanks and duplicates kept. */
function readSources(value: unknown): Part | Problem {
  if (!Array.isArray(value)) {
    return { place: 'evidence.sources', rule: 'an array of strings', value };
  }
  const sources = [];
  for (const [index, item] of value.entries()) {
    const place = `evidence.sources[${index}]`;
    if (typeof item !== 'string') return { place, rule: 'a string', value: item };
    // Canonical JSON cannot write a lone surrogate.
    if (!item.isWellFormed()) {
      return { place, rule: 'a string without a lone surrogate', value: item };
    }
    sources.push({ id: index + 1, text: item });
  }
  return { value: sources };
}

/**
 * The tools as canonical JSON `[{"description":"...","inputSchema":{...},"name":"..."}]`: in
 * order, duplicates kept, and no other key of a tool.
 */
function readTools(value: unknown): Part | Problem {
  if (!Array.isArray(value)) {
    return {
      place: 'evidence.tools',
      rule: 'an array of { name, description, inputSchema }',
      value,
    };
  }
  const texts: string[] = [];
  for (const [index, tool] of value.entries()) {
    const text = readTool(`evidence.tools[${index}]`, tool);
    if (typeof text !== 'string') return text;
    texts.push(text);
  }
  return checkedJson(`[${texts.join(',')}]`);
}

/** One tool as canonical JSON, or its first problem: the item, `name`, `description`, `inputSchema`. */
function readTool(place: string, tool: unknown): string | Problem {
  if (!isObject(tool)) return { place, rule: 'an object', value: tool };
  const name: unknown = Reflect.get(tool, 'name');
  const description: unknown = Reflect.get(tool, 'description');
  const inputSchema: unknown = Reflect.get(tool, 'inputSchema');
  const problem =
    toolTextProblem(`${place}.name`, name, true) ??
    toolTextProblem(`${place}.description`, description, false);
  if (problem !== undefined) return problem;
  const schemaPlace = `${place}.inputSchema`;
  if (!isPlainObject(inputSchema)) {
    return { place: schemaPlace, rule: 'a JSON object', value: inputSchema };
  }
  // Both texts are well formed, so only the schema can be something that canonical JSON refuses.
  try {
    return canonicalJson({ name, description, inputSchema });
  } catch (error) {
    return { place: schemaPlace, rule: schemaRule(error), value: inputSchema };
  }
}

/** What is wrong with a text of a tool: not a string, blank where it may not be, or a lone surrogate. */
function toolTextProblem(place: string, value: unknown, nonblank: boolean): Problem | undefined {
  if (typeof value !== 'string' || (nonblank && trimText(value) === '')) {
    return { place, rule: nonblank ? 'a nonblank string' : 'a string', value };
  }
  // Canonical JSON cannot write a lone surrogate.
  return value.isWellFormed()
    ? undefined
    : { place, rule: 'a string without a lone surrogate', value };
}

/**
 * The rule that a schema breaks when canonical JSON cannot write it, from the reason of the error.
 * The words are the same in Python. Any other reason, such as a cycle, is only `a JSON object`.
 */
function schemaRule(error: unknown): string {
  const reason = errorMessage(error);
  if (reason.endsWith('is not valid JSON')) return 'a JSON object with finite numbers';
  if (reason.endsWith('a string has a lone surrogate')) {
    return 'a JSON object without a lone surrogate';
  }
  // The tool is the first level, so the schema has the other 499 that the writer allows.
  if (reason.includes('nested deeper than')) return 'a JSON object of at most 499 levels';
  return 'a JSON object';
}

/** The success criteria as a numbered list, one line each: `1. first`. The text of each is kept. */
function readCriteria(value: unknown): string | Problem {
  if (!(Array.isArray(value) && value.length > 0)) {
    return { place: 'evidence.successCriteria', rule: 'a nonempty array of strings', value };
  }
  const lines: string[] = [];
  for (const [index, item] of value.entries()) {
    if (typeof item !== 'string' || trimText(item) === '') {
      return {
        place: `evidence.successCriteria[${index}]`,
        rule: 'a nonblank string',
        value: item,
      };
    }
    lines.push(`${index + 1}. ${item}`);
  }
  return lines.join('\n');
}
