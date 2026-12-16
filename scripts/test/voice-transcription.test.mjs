import { readFileSync } from 'node:fs';
import {
  defineEval,
  fromAudioEmbeddingFunction,
  fromTranscriptionFunction,
  isInfrastructureError,
  runEval,
} from '@trialkit/core';
import { openaiCompatible } from '@trialkit/judge/openai';
import { recordingFetch, replayFetch } from '@trialkit/replay';
import { responseLatency } from '@trialkit/scorers/audio';
import { expect, test } from 'vitest';

const fixture = JSON.parse(
  readFileSync(new URL('../../spec/fixtures/transcription.json', import.meta.url), 'utf8'),
);
const pcm = () => ({
  pcm: Uint8Array.from(Buffer.from(fixture.pcmHex, 'hex')),
  sampleRateHz: 1000,
  channels: 1,
});
const client = (fetch) =>
  openaiCompatible({
    baseURL: fixture.baseURL,
    apiKey: fixture.apiKey,
    models: { transcription: fixture.model },
    headers: { 'x-tenant': 'local' },
    fetch,
  }).transcription;

test.each(fixture.replies)('transcription: $id', async (row) => {
  const { clipMs, wire, wireText, reply, error, usage } = row;
  const transcription = client(async () =>
    wireText === undefined ? Response.json(wire) : new Response(wireText),
  );
  expect(transcription.id).toBe(`openai:${fixture.model}`);
  const clip = pcm();
  if (clipMs !== undefined) clip.pcm = new Uint8Array(clipMs * 2);
  const pending = transcription.transcribe(clip);
  if (!error) {
    expect(await pending).toEqual(reply);
    return;
  }
  const failure = await pending.catch((cause) => cause);
  expect(isInfrastructureError(failure)).toBe(true);
  expect(failure.message).toContain(error);
  expect(failure.message).not.toContain(fixture.apiKey);
  expect(failure.usage).toEqual(usage);
});

test('records a transcription once and replays it without storing or sending the clip', async () => {
  const cassette = [];
  const { wire, reply } = fixture.replies[0];
  const record = recordingFetch(async (input, init) => {
    const request = new Request(input, init);
    expect(request.headers.get('content-type')).toBe(
      `multipart/form-data; boundary=${fixture.boundary}`,
    );
    expect(request.headers.get('x-tenant')).toBe('local');
    expect(request.headers.get('authorization')).toBe(`Bearer ${fixture.apiKey}`);
    const form = await request.formData();
    expect(form.get('model')).toBe(fixture.model);
    expect(form.get('response_format')).toBe('verbose_json');
    expect(form.get('timestamp_granularities[]')).toBe('segment');
    const file = form.get('file');
    expect(file.name).toBe('clip.wav');
    expect(Buffer.from(await file.arrayBuffer()).toString('hex')).toBe(fixture.wavHex);
    return Response.json(wire);
  }, cassette);
  expect(await client(record).transcribe(pcm())).toEqual(reply);
  await record.close();
  expect(cassette).toEqual([
    {
      request: {
        method: 'POST',
        url: `${fixture.baseURL}/audio/transcriptions`,
        bodySha256: fixture.bodySha256,
      },
      responses: [{ status: 200, body: wire }],
    },
  ]);
  const replay = client(replayFetch(cassette));
  const changed = pcm();
  changed.pcm[1] ^= 1;
  await expect(replay.transcribe(changed)).rejects.toThrow('No recording matches');
  expect(await replay.transcribe(pcm())).toEqual(reply);
});

test('charges a refusal to the trial budget without inventing a latency verdict', async () => {
  const { wire } = fixture.replies.find(({ id }) => id === 'metered refusal even with text');
  const model = client(async () => Response.json(wire));
  const result = await runEval(
    defineEval({
      name: 'latency',
      dataset: { cases: ['first', 'second'].map((id) => ({ id, input: id })) },
      task: (id) => id,
      scorers: [
        responseLatency({
          model,
          output: (id) => [{ id, callerSpeechEndMs: 5, reply: { startMs: 10, audio: pcm() } }],
        }),
      ],
    }),
    { tokenBudget: 7 },
  );
  expect(result.cases.map(({ outcome }) => outcome)).toEqual(['error', 'skip']);
  expect(result.cases[0].trials[0]).toMatchObject({
    errorClass: 'infrastructure',
    scores: [],
    usage: { inputTokens: 7 },
  });
  expect(result.summary.stoppedBy).toBe('tokenBudget');
});

test('transcription retains the original cancellation without a late reply', async () => {
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  const transcription = client(async () => {
    started.resolve();
    return release.promise;
  });
  const controller = new AbortController();
  const pending = transcription.transcribe(pcm(), controller.signal);
  await started.promise;
  const reason = new SyntaxError('transcription aborted');
  controller.abort(reason);
  release.resolve(Response.json(fixture.replies[0].wire));
  await expect(pending).rejects.toBe(reason);
});

const adapters = [
  {
    name: 'transcription',
    call: (fn, signal) => fromTranscriptionFunction('app:asr', fn).transcribe(pcm(), signal),
    reply: { text: 'recognized' },
  },
  {
    name: 'audio embedding',
    call: (fn, signal) => fromAudioEmbeddingFunction('app:voice', fn).embed([pcm()], signal),
    reply: { vectors: [[1, 0]] },
  },
];

test.each(adapters)('$name function skips an already aborted call', async ({ call, reply }) => {
  const reason = new Error('cancelled before dispatch');
  let calls = 0;
  const pending = call(() => {
    calls++;
    return reply;
  }, AbortSignal.abort(reason));
  await expect(pending).rejects.toBe(reason);
  expect(calls).toBe(0);
});

test.each(adapters)('$name function discards a late settlement', async ({ call, reply }) => {
  for (const reject of [false, true]) {
    const controller = new AbortController();
    const reason = new Error('cancelled in flight');
    const release = Promise.withResolvers();
    const pending = call(async (_audio, signal) => {
      expect(signal).toBe(controller.signal);
      await release.promise;
      if (reject) throw new Error('provider failed');
      return reply;
    }, controller.signal);
    controller.abort(reason);
    release.resolve();
    await expect(pending).rejects.toBe(reason);
  }
});
