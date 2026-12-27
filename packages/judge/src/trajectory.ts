import type { Span } from '@evalmany/core';
import { validateSpans } from '@evalmany/core/internal';
import { canonicalJson, errorMessage, misuseError } from '@evalmany/core/util';
import { snapshotSpans } from './snapshot.js';

const ATTRIBUTES = [
  'gen_ai.operation.name',
  'gen_ai.request.model',
  'gen_ai.response.model',
  'gen_ai.system_instructions',
  'gen_ai.input.messages',
  'gen_ai.output.messages',
  'gen_ai.tool.name',
  'gen_ai.tool.call.id',
  'gen_ai.tool.call.arguments',
  'gen_ai.tool.call.result',
] as const;

/** Record order is evidence. Do not sort spans by timestamps or infer missing attributes. */
export function trajectoryText(name: string, spans: readonly Span[] | undefined): string {
  const recorded = spans === undefined ? [] : validateSpans(snapshotSpans(spans, name), name);
  if (recorded.length === 0) {
    throw misuseError(`${name}: recorded spans are required`);
  }
  try {
    return canonicalJson(recorded.map(transcriptSpan));
  } catch (cause) {
    throw misuseError(`${name}: recorded spans cannot be rendered: ${errorMessage(cause)}`, {
      cause,
    });
  }
}

function transcriptSpan({ name, spanId, parentSpanId, status, attributes }: Span): Span {
  const selected: Record<string, Span['attributes'][string]> = {};
  for (const key of ATTRIBUTES) {
    if (Object.hasOwn(attributes, key))
      selected[key] = attributes[key] as Span['attributes'][string];
  }
  const span: Span = { name, spanId, status, attributes: selected };
  if (parentSpanId !== undefined) span.parentSpanId = parentSpanId;
  return span;
}
