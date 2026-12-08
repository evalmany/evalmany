import { readFileSync } from 'node:fs';
import Anthropic from '@anthropic-ai/sdk';
import { defineEval, isInfrastructureError, type ModelReply, runEval } from '@trialkit/core';
import { canonicalJson, sha256Hex } from '@trialkit/core/util';
import { expect, it } from 'vitest';
import {
  type ContextualImageEvidence,
  type ImageEditingEvidence,
  type ImagePart,
  imageCoherenceV1,
  imageEditingV1,
  type imageHelpfulnessV1,
  imageMetricJudge,
  type imageReferenceV1,
  MeteredResponseError,
  type TextToImageEvidence,
  textToImageV1,
  type VisionModelClient,
  type VisionPart,
  type VisionRequest,
} from '../src/vision.js';
import { fakeFetch, jsonResponse, onlyRequest } from './fake-fetch.js';
import { aCase, fakeContext, rejection } from './helpers.js';

type Part = string | { image: string };
type Evidence =
  | { parts: Part[] }
  | { request: string; image: string | null }
  | { request: string; original: string; edited: string | null };
type Metric =
  | typeof imageCoherenceV1
  | typeof imageHelpfulnessV1
  | typeof imageReferenceV1
  | typeof textToImageV1
  | typeof imageEditingV1;
interface FixtureCall {
  stage: string;
  parts: Part[];
  grades: Record<string, number>;
}
interface FixtureCase {
  id: string;
  metric: Metric;
  evidence: Evidence;
  calls: FixtureCall[];
  threshold?: number;
  value: number;
  pass: boolean;
}

function spec<T>(path: string): T {
  return JSON.parse(readFileSync(new URL(`../../../spec/${path}`, import.meta.url), 'utf8')) as T;
}
const { cases, images, invalidReplies } = spec<{
  cases: FixtureCase[];
  images: Record<string, { mediaType: ImagePart['mediaType']; base64: string }>;
  invalidReplies: Partial<ModelReply>[];
}>('fixtures/image-metrics.json');
const recipes = spec<
  Record<
    Metric,
    {
      evidenceRule: string;
      stages: { name: string; grades: string[]; system: string }[];
    }
  >
>('judge-templates/vision/recipes.v1.json');
const hash = async (value: unknown) => `sha256:${await sha256Hex(canonicalJson(value))}`;
const evalCase = aCase('case', 'asset-key', 'private expected');

function image(key: string): ImagePart {
  const asset = images[key];
  if (!asset) throw new Error(`unknown test image ${key}`);
  return {
    type: 'image',
    mediaType: asset.mediaType,
    bytes: Uint8Array.from(atob(asset.base64), (ch) => ch.charCodeAt(0)),
  };
}
function part(item: Part): VisionPart {
  return typeof item === 'string' ? { type: 'text', text: item } : image(item.image);
}
function evidence(
  row: Evidence,
): ContextualImageEvidence | TextToImageEvidence | ImageEditingEvidence {
  if ('parts' in row) return { parts: row.parts.map(part) };
  if ('original' in row) {
    return {
      request: row.request,
      original: image(row.original),
      edited: row.edited === null ? null : image(row.edited),
    };
  }
  return { request: row.request, image: row.image === null ? null : image(row.image) };
}

it.each(cases)('runs $id', async (row) => {
  const recipe = recipes[row.metric];
  const snapshots: string[] = [];
  const ctx = fakeContext();
  const requests: VisionRequest[] = [];
  const model: VisionModelClient = {
    id: 'fake:vision',
    async generate(request, signal) {
      expect(signal).toBe(ctx.signal);
      const index = requests.push(request) - 1;
      const call = row.calls[index];
      if (!call) throw new Error('unexpected vision call');
      const snapshot = `vision-snapshot-${index}`;
      snapshots.push(snapshot);
      const json = { reason: `assessed ${call.stage}`, ...call.grades };
      return {
        text: index % 2 === 0 ? '' : `\`\`\`json\n${JSON.stringify(json)}\n\`\`\``,
        model: snapshot,
        ...(index % 2 === 0 ? { json } : {}),
        usage: { inputTokens: 2, outputTokens: 1 },
      };
    },
  };
  const judge = imageMetricJudge(row.metric, {
    model,
    evidence: () => evidence(row.evidence),
    threshold: row.threshold,
  });
  const score = await judge.score({ evalCase, output: 'asset-key', ctx });
  expect(judge.version).toBe('1:reply3');
  expect(score).toMatchObject({ value: row.value, pass: row.pass });
  expect(requests).toEqual(
    row.calls.map((call) => {
      const stage = recipe.stages.find(({ name }) => call.stage === name);
      if (!stage) throw new Error(`unknown stage ${call.stage}`);
      return {
        system: stage.system,
        parts: call.parts.map(part),
        jsonSchema: {
          name: `image_${call.stage}`,
          schema: {
            type: 'object',
            additionalProperties: false,
            properties: {
              reason: { type: 'string' },
              ...Object.fromEntries(stage.grades.map((name) => [name, { type: 'integer' }])),
            },
            required: ['reason', ...stage.grades],
          },
        },
      };
    }),
  );
  const templateHash = await hash(recipe);
  expect(score.data).toEqual({
    assessments: row.calls.map(({ stage, grades }) => ({ stage, grades })),
    judge: {
      template: '1',
      model: 'fake:vision',
      replyModels: snapshots,
      evidenceRule: recipe.evidenceRule,
      promptSource: 'built-in',
      templateHash,
      promptHash: await hash(recipe.stages.map(({ system }) => system)),
      settingsHash: await hash({
        templateHash,
        evidenceRule: recipe.evidenceRule,
        model: 'fake:vision',
        threshold: row.threshold ?? 0.5,
      }),
    },
  });
  expect(ctx.usage).toEqual(row.calls.map(() => ({ inputTokens: 2, outputTokens: 1 })));
});

it('gives every request its own reply schema and accepts only the recipe fields', async () => {
  const seen: string[] = [];
  const widen = ({ jsonSchema }: VisionRequest) => {
    jsonSchema.schema['required'] = ['reason', 'grade', 'extra'];
    jsonSchema.schema['properties'] = { extra: { type: 'integer' } };
  };
  const judge = imageMetricJudge(imageCoherenceV1, {
    evidence: () => ({ parts: [image('red'), image('blue')] }),
    model: {
      id: 'fake:vision',
      async generate(request) {
        seen.push(JSON.stringify(request.jsonSchema));
        widen(request);
        return { text: '', model: 'snapshot', json: { reason: 'ok', grade: 9 } };
      },
    },
  });
  await judge.score({ evalCase, output: 'asset-key', ctx: fakeContext() });
  expect(seen).toHaveLength(2);
  expect(seen[1]).toBe(seen[0]);

  const widened = imageMetricJudge(imageCoherenceV1, {
    evidence: () => ({ parts: [image('red')] }),
    model: {
      id: 'fake:vision',
      async generate(request) {
        widen(request);
        return { text: '', model: 'snapshot', json: { reason: 'ok', grade: 9, extra: 1 } };
      },
    },
  });
  await expect(
    widened.score({ evalCase, output: 'asset-key', ctx: fakeContext() }),
  ).rejects.toSatisfy(isInfrastructureError);
});

it.each(invalidReplies)('rejects invalid vision reply %j and records usage', async (reply) => {
  const ctx = fakeContext();
  const model = {
    id: 'fake:vision',
    async generate() {
      return { text: '', model: 'snapshot', usage: { inputTokens: 2 }, ...reply };
    },
  };
  const judge = imageMetricJudge(imageCoherenceV1, {
    model,
    evidence: () => ({ parts: [image('red')] }),
  });
  await expect(judge.score({ evalCase, output: 'asset-key', ctx })).rejects.toSatisfy(
    isInfrastructureError,
  );
  expect(ctx.usage).toEqual([{ inputTokens: 2 }]);
});

it('keeps model errors out of quality rates and does not call a later assessment', async () => {
  const cause = new TypeError('provider rejected the media');
  let calls = 0;
  interface Output {
    prompt: string;
    asset: string;
  }
  const judge = imageMetricJudge(textToImageV1, {
    model: {
      id: 'fake:vision',
      async generate() {
        calls++;
        throw cause;
      },
    },
    evidence: (_, output: Output) => ({ request: output.prompt, image: image(output.asset) }),
  });
  const run = await runEval(
    defineEval({
      name: 'image',
      dataset: { cases: [evalCase] },
      task: () => ({ prompt: 'a square', asset: 'red' }),
      scorers: [judge],
    }),
  );
  expect(run.cases[0]?.outcome).toBe('error');
  expect(calls).toBe(1);
  const error = await rejection(
    Promise.resolve(
      judge.score({ evalCase, output: { prompt: 'a square', asset: 'red' }, ctx: fakeContext() }),
    ),
  );
  expect(error).toHaveProperty('cause', cause);
});

it('validates the entire evidence before sending any image and reports misuse', async () => {
  const judge = imageMetricJudge(imageCoherenceV1, {
    model: {
      id: 'fake:vision',
      async generate() {
        throw new Error('must not send an image');
      },
    },
    evidence: () => ({ parts: [image('red'), { ...image('blue'), mediaType: 'image/jpeg' }] }),
  });
  const run = await runEval(
    defineEval({
      name: 'image',
      dataset: { cases: [evalCase] },
      task: (key) => key,
      scorers: [judge],
    }),
  );
  expect(run.cases[0]?.trials[0]).toMatchObject({
    outcome: 'error',
    errorClass: 'misuse',
    scores: [],
  });
});

it('snapshots pixels and leaves provider dimensions and byte limits to the client', async () => {
  const bytes = new Uint8Array(4_000_000);
  bytes.set(image('red').bytes);
  new DataView(bytes.buffer).setUint32(16, 100_000);
  const media: ImagePart = { type: 'image', mediaType: 'image/png', bytes };
  let calls = 0;
  const judge = imageMetricJudge(textToImageV1, {
    model: {
      id: 'fake:vision',
      async generate(request) {
        const received = request.parts.at(-1);
        expect(received?.type).toBe('image');
        if (received?.type !== 'image') throw new Error('expected pixels');
        expect(received.bytes.length).toBe(4_000_000);
        expect(new DataView(received.bytes.buffer).getUint32(16)).toBe(100_000);
        bytes.fill(0);
        const grades =
          calls++ === 0 ? { content: 10, constraints: 10 } : { composition: 10, artifacts: 10 };
        return { text: '', json: { reason: 'checked', ...grades }, model: 'snapshot' };
      },
    },
    evidence: () => ({ request: 'a square', image: media }),
  });
  await expect(
    judge.score({ evalCase, output: 'asset-key', ctx: fakeContext() }),
  ).resolves.toMatchObject({ value: 1, pass: true });
  expect(calls).toBe(2);
});

it.each([false, true])(
  'records an editing quality verdict or a metered reply error (invalid=%s)',
  async (invalid) => {
    let calls = 0;
    const judge = imageMetricJudge(imageEditingV1, {
      model: {
        id: 'fake:vision',
        async generate() {
          let json: Record<string, unknown>;
          if (calls++ === 0)
            json = { reason: 'The edit missed its target.', editFidelity: 2, preservation: 10 };
          else
            json = invalid
              ? { reason: 'Incomplete.' }
              : { reason: 'Clear image.', composition: 5, artifacts: 6 };
          return { text: '', model: 'snapshot', json, usage: { inputTokens: 2 } };
        },
      },
      evidence: () => ({
        request: 'Change red to blue.',
        original: image('red'),
        edited: image('blue'),
      }),
    });
    const run = await runEval(
      defineEval({
        name: 'image',
        dataset: { cases: [evalCase] },
        task: (key) => key,
        scorers: [judge],
      }),
    );
    const trial = run.cases[0]?.trials[0];
    expect(calls).toBe(2);
    expect(trial?.usage?.inputTokens).toBe(4);
    if (invalid) {
      expect(trial).toMatchObject({ outcome: 'error', errorClass: 'infrastructure', scores: [] });
    } else {
      expect(trial).toMatchObject({
        outcome: 'fail',
        scores: [{ value: Math.sqrt(10) / 10, pass: false }],
      });
    }
  },
);

it('an absent edit still needs a valid original', async () => {
  const judge = imageMetricJudge(imageEditingV1, {
    model: {
      id: 'fake:vision',
      async generate() {
        throw new Error('must not send an image');
      },
    },
    evidence: () => ({
      request: 'Change red to blue.',
      original: { ...image('red'), bytes: new Uint8Array(0) },
      edited: null,
    }),
  });
  await expect(judge.score({ evalCase, output: 'asset-key', ctx: fakeContext() })).rejects.toThrow(
    /evidence\.original\.bytes/,
  );
});

it('does not execute accessors in a structured grade reply', async () => {
  let reasonReads = 0;
  const judge = imageMetricJudge(imageCoherenceV1, {
    model: {
      id: 'fake:vision',
      async generate() {
        return {
          text: '{"reason":"fine","grade":10}',
          model: 'snapshot',
          json: {
            grade: 10,
            get reason(): string {
              reasonReads++;
              return 'fine';
            },
          },
        };
      },
    },
    evidence: () => ({ parts: [image('red')] }),
  });
  await expect(
    judge.score({ evalCase, output: 'asset-key', ctx: fakeContext() }),
  ).rejects.toSatisfy(isInfrastructureError);
  expect(reasonReads).toBe(0);
});

it('rejects detached image bytes before the model call', async () => {
  const bytes = new Uint8Array(image('red').bytes);
  structuredClone(bytes, { transfer: [bytes.buffer] });
  const judge = imageMetricJudge(imageCoherenceV1, {
    model: {
      id: 'fake:vision',
      async generate() {
        throw new Error('must not send an image');
      },
    },
    evidence: () => ({ parts: [{ ...image('red'), bytes }] }),
  });
  await expect(judge.score({ evalCase, output: 'asset-key', ctx: fakeContext() })).rejects.toThrow(
    /evidence\.parts\[0\]\.bytes/,
  );
});

it('charges an application refusal once and stops the next trial at the token budget', async () => {
  const cause = new Error('provider refused the image');
  let calls = 0;
  const judge = imageMetricJudge(imageCoherenceV1, {
    model: {
      id: 'fake:vision',
      async generate() {
        calls++;
        throw new MeteredResponseError(cause, { inputTokens: 7, outputTokens: 3 });
      },
    },
    evidence: () => ({ parts: [image('red')] }),
  });
  const run = await runEval(
    defineEval({
      name: 'image',
      dataset: { cases: [evalCase, { ...evalCase, id: 'next' }] },
      task: (key) => key,
      scorers: [judge],
    }),
    { tokenBudget: 10 },
  );
  expect(calls).toBe(1);
  expect(run.cases.map(({ outcome }) => outcome)).toEqual(['error', 'skip']);
  expect(run.cases[0]?.trials[0]).toMatchObject({ errorClass: 'infrastructure', scores: [] });
  expect(run.summary).toMatchObject({
    stoppedBy: 'tokenBudget',
    usage: { inputTokens: 7, outputTokens: 3 },
  });
  const error = await rejection(
    Promise.resolve(judge.score({ evalCase, output: 'asset-key', ctx: fakeContext() })),
  );
  expect(error).toHaveProperty('cause.cause.cause', cause);
});

it('hands the vision schema and ordered image parts to Claude unchanged', async () => {
  const model = 'claude-sonnet-4-6';
  const { fetch, requests } = fakeFetch(() =>
    jsonResponse({
      id: 'msg_fixture',
      type: 'message',
      role: 'assistant',
      model,
      stop_reason: 'end_turn',
      content: [{ type: 'text', text: '{"reason":"The image fits.","grade":8}' }],
    }),
  );
  const client = new Anthropic({ apiKey: 'fake', fetch, maxRetries: 0 });
  const judge = imageMetricJudge(imageCoherenceV1, {
    model: {
      id: `anthropic:${model}`,
      async generate(request, signal) {
        const result = await client.messages.create(
          {
            model,
            max_tokens: 128,
            system: request.system,
            messages: [
              {
                role: 'user',
                content: request.parts.map((media) =>
                  media.type === 'text'
                    ? media
                    : {
                        type: 'image' as const,
                        source: {
                          type: 'base64' as const,
                          media_type: media.mediaType,
                          data: Buffer.from(media.bytes).toString('base64'),
                        },
                      },
                ),
              },
            ],
            output_config: { format: { type: 'json_schema', schema: request.jsonSchema.schema } },
          },
          { signal },
        );
        const block = result.content[0];
        if (result.stop_reason !== 'end_turn' || block?.type !== 'text')
          throw new Error('not a finished grade');
        return { text: block.text, model: result.model };
      },
    },
    evidence: () => ({ parts: [{ type: 'text', text: 'Red square.' }, image('red')] }),
  });
  expect(await judge.score({ evalCase, output: 'asset-key', ctx: fakeContext() })).toMatchObject({
    value: 0.8,
    pass: true,
  });
  expect(onlyRequest(requests).body).toMatchObject({
    messages: [
      {
        role: 'user',
        content: [
          { type: 'text', text: 'Red square.' },
          {
            type: 'image',
            source: { type: 'base64', media_type: 'image/png', data: images['red']?.base64 },
          },
        ],
      },
    ],
    output_config: { format: { type: 'json_schema' } },
  });
  expect(onlyRequest(requests).body).toHaveProperty('output_config.format.schema', {
    type: 'object',
    additionalProperties: false,
    required: ['reason', 'grade'],
    properties: { reason: { type: 'string' }, grade: { type: 'integer' } },
  });
});
