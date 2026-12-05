import type { EvalCase, ModelReply, ModelRequest, Scorer, TrialContext } from '@trialkit/core';
import { optionNames, rejectUnknownKeys } from '@trialkit/core/internal';
import {
  canonicalJson,
  describeValue,
  isPlainObject,
  misuseError,
  sha256Hex,
  trimText,
} from '@trialkit/core/util';
import { askTextModel } from './model-reply.js';
import { isModelClient } from './options.js';
import { fieldsProblem, readObject, replyUnreadable } from './reply.js';
import { visionRecipes } from './vision-recipes.js';

export type { Scorer } from '@trialkit/core';
export { MeteredResponseError } from './reply.js';

export interface TextPart {
  readonly type: 'text';
  readonly text: string;
}

export interface ImagePart {
  readonly type: 'image';
  readonly mediaType: 'image/png' | 'image/jpeg';
  readonly bytes: Uint8Array;
}

export type VisionPart = TextPart | ImagePart;

export interface VisionRequest {
  readonly system: string;
  readonly parts: readonly VisionPart[];
  readonly jsonSchema: NonNullable<ModelRequest['jsonSchema']>;
}

/** An app-owned client that sends pixels and returns a finished model reply. */
export interface VisionModelClient {
  readonly id: string;
  generate(request: VisionRequest, signal?: AbortSignal): Promise<ModelReply>;
}

export interface ContextualImageEvidence {
  readonly parts: readonly VisionPart[];
}

export interface TextToImageEvidence {
  readonly request: string;
  readonly image: ImagePart | null;
}

export interface ImageEditingEvidence {
  readonly request: string;
  readonly original: ImagePart;
  readonly edited: ImagePart | null;
}

export const imageCoherenceV1 = 'image-coherence@1';
export const imageHelpfulnessV1 = 'image-helpfulness@1';
export const imageReferenceV1 = 'image-reference@1';
export const textToImageV1 = 'text-to-image@1';
export const imageEditingV1 = 'image-editing@1';
export type ImageMetric = keyof typeof visionRecipes;

type Recipe = (typeof visionRecipes)[ImageMetric];
type EvidenceByKind = {
  contextual: ContextualImageEvidence;
  generation: TextToImageEvidence;
  editing: ImageEditingEvidence;
};
type EvidenceFor<M extends ImageMetric> = EvidenceByKind[(typeof visionRecipes)[M]['kind']];

type Options<I, O, E, M extends ImageMetric> = {
  model: VisionModelClient;
  evidence: (evalCase: EvalCase<I, E>, output: O) => EvidenceFor<NoInfer<M>>;
  name?: string | undefined;
  threshold?: number | undefined;
};

const WHO = 'imageMetricJudge';
const OPTIONS = optionNames<Options<unknown, unknown, unknown, ImageMetric>>({
  model: true,
  evidence: true,
  name: true,
  threshold: true,
});
const hash = async (value: unknown) => `sha256:${await sha256Hex(canonicalJson(value))}`;
const nonblank = (value: unknown): value is string =>
  typeof value === 'string' && value.isWellFormed() && trimText(value) !== '';

function pngHeader(bytes: Uint8Array): boolean {
  if (bytes.length < 33) return false;
  const header = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return (
    header.getUint32(0) === 0x89504e47 &&
    header.getUint32(4) === 0x0d0a1a0a &&
    header.getUint32(8) === 13 &&
    header.getUint32(12) === 0x49484452 &&
    header.getUint32(16) !== 0 &&
    header.getUint32(20) !== 0
  );
}

// SOF markers have a two-byte height and width; C4, C8 and CC are not frame headers.
function jpegFrame(marker: number): boolean {
  return marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
}

function jpegDimensions(header: DataView, offset: number, size: number): boolean {
  return size >= 8 && header.getUint16(offset + 3) !== 0 && header.getUint16(offset + 5) !== 0;
}

function jpegHeader(bytes: Uint8Array): boolean {
  if (bytes[0] !== 0xff || bytes[1] !== 0xd8) return false;
  const header = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let offset = 2;
  while (offset + 3 < bytes.length && bytes[offset++] === 0xff) {
    while (bytes[offset] === 0xff) offset++;
    const marker = bytes[offset++] ?? 0;
    if (marker === 0 || marker === 0xda || marker === 0xd9 || offset + 2 > bytes.length) break;
    const size = header.getUint16(offset);
    if (size < 2 || offset + size > bytes.length) break;
    if (jpegFrame(marker)) return jpegDimensions(header, offset, size);
    offset += size;
  }
  return false;
}

type Invalid = (place: string, rule: string) => never;

function imagePart(raw: unknown, place: string, invalid: Invalid): ImagePart {
  if (
    !isPlainObject(raw) ||
    raw['type'] !== 'image' ||
    fieldsProblem(raw, ['type', 'mediaType', 'bytes'])
  )
    return invalid(place, 'an image part with type, mediaType and bytes');
  const mediaType = raw['mediaType'];
  if (mediaType !== 'image/png' && mediaType !== 'image/jpeg')
    return invalid(`${place}.mediaType`, 'image/png or image/jpeg');
  const bytes = raw['bytes'];
  if (!ArrayBuffer.isView(bytes) || Object.prototype.toString.call(bytes) !== '[object Uint8Array]')
    return invalid(`${place}.bytes`, 'a Uint8Array');
  const view = bytes as Uint8Array;
  if (!(mediaType === 'image/png' ? pngHeader(view) : jpegHeader(view)))
    return invalid(`${place}.bytes`, `a matching ${mediaType} header with positive dimensions`);
  // Snapshot before the first await. The client cannot observe a later change by the picker owner.
  return { type: 'image', mediaType, bytes: new Uint8Array(view) };
}

function contextualRequests(raw: unknown, invalid: Invalid): VisionPart[][] {
  if (!Array.isArray(raw)) return invalid('evidence.parts', 'an array of text and image parts');
  const parts: VisionPart[] = Array.from(raw, (part: unknown, index) => {
    const place = `evidence.parts[${index}]`;
    if (isPlainObject(part) && part['type'] === 'text') {
      const text = part['text'];
      if (typeof text !== 'string' || !text.isWellFormed() || fieldsProblem(part, ['type', 'text']))
        return invalid(place, 'a text part with type and Unicode text');
      return { type: 'text', text };
    }
    return imagePart(part, place, invalid);
  });
  const requests: VisionPart[][] = [];
  for (const [index, image] of parts.entries()) {
    if (image.type !== 'image') continue;
    const before = parts[index - 1];
    const after = parts[index + 1];
    const window = before?.type === 'text' ? [before, image] : [image];
    if (after?.type === 'text') window.push(after);
    requests.push(window);
  }
  return requests;
}

const EDITING_FIELDS = ['request', 'original', 'edited'] as const;
const GENERATION_FIELDS = ['request', 'image'] as const;

function selectRequests(kind: Recipe['kind'], raw: unknown, invalid: Invalid): VisionPart[][] {
  if (!isPlainObject(raw)) return invalid('evidence', 'an object');
  if (kind === 'contextual') {
    if (fieldsProblem(raw, ['parts'])) return invalid('evidence', 'an object with only parts');
    return contextualRequests(raw['parts'], invalid);
  }
  const editing = kind === 'editing';
  const fields = editing ? EDITING_FIELDS : GENERATION_FIELDS;
  const resultKey = editing ? 'edited' : 'image';
  if (fieldsProblem(raw, fields))
    return invalid('evidence', `an object with ${fields.join(', ')} (${resultKey} may be null)`);
  const request = raw['request'];
  if (!nonblank(request)) return invalid('evidence.request', 'nonblank Unicode text');
  const original = editing ? imagePart(raw['original'], 'evidence.original', invalid) : undefined;
  if (raw[resultKey] === null) return [];
  const result = imagePart(raw[resultKey], `evidence.${resultKey}`, invalid);
  const text: TextPart = { type: 'text', text: request };
  return [original === undefined ? [text, result] : [text, original, result], [result]];
}

type Stage = Recipe['stages'][number];

interface PreparedStage {
  stage: Stage;
  jsonSchema: VisionRequest['jsonSchema'];
}

function prepareStage(stage: Stage): PreparedStage {
  const fields = ['reason', ...stage.grades];
  const jsonSchema = {
    name: `image_${stage.name}`,
    schema: {
      type: 'object',
      additionalProperties: false,
      required: fields,
      properties: {
        reason: { type: 'string' },
        ...Object.fromEntries(stage.grades.map((name) => [name, { type: 'integer' }])),
      },
    },
  };
  return { stage, jsonSchema };
}

async function assess(
  model: VisionModelClient,
  ctx: TrialContext,
  setup: PreparedStage,
  parts: VisionPart[],
) {
  const { stage, jsonSchema } = setup;
  const subject = `image ${stage.name}`;
  const reply = await askTextModel(
    model,
    { system: stage.system, parts, jsonSchema },
    ctx,
    subject,
  );
  let data: Record<string, PropertyDescriptor>;
  try {
    if (reply.json != null && !isPlainObject(reply.json))
      throw new TypeError('invalid structured output');
    data = Object.getOwnPropertyDescriptors(readObject(reply.text, reply.json, subject));
  } catch {
    throw replyUnreadable(subject, 'expected a JSON object');
  }
  const reason: unknown = data['reason']?.value;
  if (Reflect.ownKeys(data).length !== stage.grades.length + 1 || !nonblank(reason))
    throw replyUnreadable(
      subject,
      `expected only a nonblank reason and ${stage.grades.join(', ')}`,
    );
  const grades: Record<string, number> = {};
  let minimum = 10;
  for (const field of stage.grades) {
    const grade: unknown = data[field]?.value;
    if (typeof grade !== 'number' || !Number.isInteger(grade) || grade < 0 || grade > 10)
      throw replyUnreadable(subject, `${field} must be an integer from 0 to 10`);
    grades[field] = grade;
    minimum = Math.min(minimum, grade);
  }
  return { reason, minimum, snapshot: reply.model, assessment: { stage: stage.name, grades } };
}

async function gradeRequests(
  model: VisionModelClient,
  ctx: TrialContext,
  stages: readonly PreparedStage[],
  requests: readonly VisionPart[][],
  contextual: boolean,
) {
  const assessments = [];
  const replyModels = [];
  const reasons = [];
  let aggregate = contextual ? 0 : 1;
  for (const [index, parts] of requests.entries()) {
    // Contextual recipes repeat their one stage. The other recipes have one stage per request.
    const setup = stages[contextual ? 0 : index] as PreparedStage;
    const result = await assess(model, ctx, setup, parts);
    assessments.push(result.assessment);
    replyModels.push(result.snapshot);
    reasons.push(result.reason);
    aggregate = contextual ? aggregate + result.minimum : aggregate * result.minimum;
  }
  const count = requests.length;
  if (count === 0)
    return { value: 0, reason: 'No output image to grade.', assessments, replyModels };
  const value = contextual ? aggregate / (10 * count) : Math.sqrt(aggregate) / 10;
  return { value, reason: reasons.join(' '), assessments, replyModels };
}

/** Grades selected image evidence with one versioned recipe. */
export function imageMetricJudge<M extends ImageMetric, I = unknown, O = unknown, E = unknown>(
  metric: M,
  options: Options<I, O, E, M>,
): Scorer<I, O, E> {
  if (!Object.hasOwn(visionRecipes, metric))
    throw new TypeError(
      `${WHO}: metric must be a built-in image recipe, got ${describeValue(metric)}`,
    );
  if (!isPlainObject(options))
    throw new TypeError(`${WHO}: options must be an object, got ${describeValue(options)}`);
  rejectUnknownKeys(WHO, options, OPTIONS);
  const { model, evidence, name, threshold = 0.5 } = options;
  if (!(isModelClient(model) && nonblank(model.id)))
    throw new TypeError(
      `${WHO}: model must have a nonblank id and generate function, got ${describeValue(model)}`,
    );
  if (typeof evidence !== 'function')
    throw new TypeError(
      `${WHO}: evidence must be a picker function, got ${describeValue(evidence)}`,
    );
  if (name !== undefined && !nonblank(name))
    throw new TypeError(`${WHO}: name must be nonblank Unicode text, got ${describeValue(name)}`);
  if (typeof threshold !== 'number' || !(threshold >= 0 && threshold <= 1))
    throw new RangeError(
      `${WHO}: threshold must be a number from 0 to 1, got ${describeValue(threshold)}`,
    );
  const recipe = visionRecipes[metric];
  const separator = metric.indexOf('@');
  const id = metric.slice(0, separator);
  const version = metric.slice(separator + 1);
  const modelId = model.id;
  const { kind, evidenceRule } = recipe;
  const stages = recipe.stages.map(prepareStage);
  let identity:
    | Promise<{ templateHash: string; promptHash: string; settingsHash: string }>
    | undefined;
  return {
    name: name ?? id,
    version: `${version}:reply2`,
    async score({ evalCase, output, ctx }) {
      ctx.signal.throwIfAborted();
      const requests = selectRequests(kind, evidence(evalCase, output), (place, rule) => {
        throw misuseError(`${WHO}: ${metric} ${place} must be ${rule} for case ${evalCase.id}`);
      });
      const { value, reason, assessments, replyModels } = await gradeRequests(
        model,
        ctx,
        stages,
        requests,
        kind === 'contextual',
      );
      identity ??= hash(recipe).then(async (templateHash) => ({
        templateHash,
        promptHash: await hash(stages.map(({ stage }) => stage.system)),
        settingsHash: await hash({ templateHash, evidenceRule, model: modelId, threshold }),
      }));
      const hashes = await identity;
      ctx.signal.throwIfAborted();
      return {
        value,
        pass: requests.length !== 0 && value >= threshold,
        reason,
        data: {
          assessments,
          judge: {
            template: version,
            model: modelId,
            replyModels,
            evidenceRule,
            promptSource: 'built-in',
            ...hashes,
          },
        },
      };
    },
  };
}
