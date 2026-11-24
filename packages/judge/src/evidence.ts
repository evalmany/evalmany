import type { Span } from '@trialkit/core';
import {
  canonicalJson,
  describeValue,
  errorMessage,
  isPlainObject,
  misuseError,
  trimText,
} from '@trialkit/core/util';
import { type ConversationTurn, conversationText, readConversation } from './conversation.js';
import { readMcp } from './mcp.js';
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

/**
 * The misuse error of a problem of the evidence of a case: the trial ends in `error` before the
 * model call. `prefix` names the function and the template, `pairwiseJudge: preference@1`.
 */
export function evidenceMisuse(prefix: string, { place, rule, value }: Problem, caseId: string) {
  return misuseError(
    `${prefix}: ${place} must be ${rule} for case ${caseId}, got ${describeValue(value)}`,
  );
}

/**
 * The text of each evidence field, read in the order of the template, or the first problem. The
 * evidence is any object that has the fields, also an instance of a class. `spans` is no key of
 * the evidence: its text is the transcript of the spans that the trial recorded, and `prefix` begins
 * the message when it has none. `target` is read with `conversation`, which the template names
 * right before it.
 */
export function readEvidence(
  fields: readonly EvidenceField[],
  evidence: unknown,
  spans: readonly Span[] | undefined,
  prefix: string,
): { vars: Record<string, string> } | { problem: Problem } {
  if (!isObject(evidence)) {
    return { problem: { place: 'the evidence', rule: 'an object', value: evidence } };
  }
  const vars: Record<string, string> = {};
  let turns: readonly ConversationTurn[] | undefined;
  let target: string | undefined;
  for (const field of fields) {
    if (field === 'target') continue;
    if (field === 'conversation') {
      const read = readDialogue(evidence, fields.includes('target'));
      if ('problem' in read) return read;
      Object.assign(vars, read.vars);
      turns = read.turns;
      target = read.target;
      continue;
    }
    const text = readValue(field, evidence, spans, prefix, turns, target);
    if (typeof text !== 'string') return { problem: text };
    vars[field] = text;
  }
  return { vars };
}

/** A non-dialogue field, with conversation context only for MCP placement and target selection. */
function readValue(
  field: Exclude<EvidenceField, 'conversation' | 'target'>,
  evidence: object,
  spans: readonly Span[] | undefined,
  prefix: string,
  turns: readonly ConversationTurn[] | undefined,
  target: string | undefined,
): string | Problem {
  if (field === 'spans') return trajectoryText(prefix, spans);
  const value: unknown = Reflect.get(evidence, field);
  if (field !== 'mcp') return readField(field, value);
  const read = readMcp(value, turns, target);
  return 'reason' in read
    ? { place: 'evidence.mcp', rule: `valid MCP evidence: ${read.reason}`, value }
    : read.text;
}

/**
 * The text of `conversation` and, when the metric reads one, of `target`. The conversation ends at
 * the target turn; without a target it has every turn. The target is a JSON string, or `null` when
 * it is not given (`undefined` and `null` both mean that). The first problem is the conversation's.
 */
function readDialogue(
  evidence: object,
  withTarget: boolean,
):
  | { vars: Record<string, string>; turns: readonly ConversationTurn[]; target?: string }
  | { problem: Problem } {
  const value: unknown = Reflect.get(evidence, 'conversation');
  const read = readConversation(value);
  if ('reason' in read) {
    const rule = `a valid conversation: ${read.reason}`;
    return { problem: { place: 'evidence.conversation', rule, value } };
  }
  if (!withTarget) return { vars: { conversation: read.text }, turns: read.turns };
  const target: unknown = Reflect.get(evidence, 'target');
  if (target === undefined || target === null) {
    return { vars: { conversation: read.text, target: 'null' }, turns: read.turns };
  }
  const index = read.turns.findIndex(({ id }) => id === target);
  const turn = read.turns[index];
  if (turn?.role !== 'assistant') {
    const rule = 'the ID of an assistant turn of evidence.conversation';
    return { problem: { place: 'evidence.target', rule, value: target } };
  }
  const shown = conversationText(read.turns.slice(0, index + 1));
  return {
    vars: { conversation: shown, target: canonicalJson(target) },
    turns: read.turns,
    target: turn.id,
  };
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

/** The text of a valid field value, or its problem. */
function readField(
  field: Exclude<EvidenceField, 'spans' | 'conversation' | 'target' | 'mcp'>,
  value: unknown,
): string | Problem {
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

/** The sources as canonical JSON `[{"id":1,"text":"..."}]`: in order, blanks and duplicates kept. */
function readSources(value: unknown): string | Problem {
  if (!Array.isArray(value)) {
    return { place: 'evidence.sources', rule: 'an array of strings', value };
  }
  for (const [index, item] of value.entries()) {
    const place = `evidence.sources[${index}]`;
    if (typeof item !== 'string') return { place, rule: 'a string', value: item };
    // Canonical JSON cannot write a lone surrogate.
    if (!item.isWellFormed()) {
      return { place, rule: 'a string without a lone surrogate', value: item };
    }
  }
  return canonicalJson(value.map((text: string, index) => ({ id: index + 1, text })));
}

/**
 * The tools as canonical JSON `[{"description":"...","inputSchema":{...},"name":"..."}]`: in
 * order, duplicates kept, and no other key of a tool.
 */
function readTools(value: unknown): string | Problem {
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
  return `[${texts.join(',')}]`;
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
  for (const [index, item] of value.entries()) {
    if (typeof item !== 'string' || trimText(item) === '') {
      return {
        place: `evidence.successCriteria[${index}]`,
        rule: 'a nonblank string',
        value: item,
      };
    }
  }
  return value.map((text: string, index) => `${index + 1}. ${text}`).join('\n');
}
