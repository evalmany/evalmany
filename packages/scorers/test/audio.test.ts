import { defineEval, fromTranscriptionFunction, runEval, type SpeechSegment } from '@trialkit/core';
import { MeteredResponseError } from '@trialkit/core/internal';
import { expect, it, vi } from 'vitest';
import {
  type AudioClippingOptions,
  type AudioReply,
  audioClipping,
  deadStream,
  type Pcm16,
  parseWav,
  responseLatency,
  type VoiceEvidence,
} from '../src/audio.js';
import { readFixture, scoreOf } from './helpers.js';

type Clip = Omit<Pcm16, 'pcm'> & { runs: [count: number, frame: number[]][] };
type ClipRef = { id: string } & ({ clip: string } | { wav: number });

const fixture = readFixture<{
  wav: ({ name: string; hex: string } & (
    | { error: string }
    | { channels: number; sampleRateHz: number; pcmHex: string }
  ))[];
  clips: Record<string, Clip>;
  clipping: { version: string; replies: ClipRef[]; events: unknown[] };
  latency: {
    version: string;
    exchanges: (ClipRef & {
      callerSpeechEndMs: number;
      startMs: number;
      speechSegments: SpeechSegment[];
    })[];
    events: unknown[];
  };
}>('audio.json');

function fromHex(value: string): Uint8Array {
  return Uint8Array.from(Buffer.from(value, 'hex'));
}

function fromRuns({ runs, channels, sampleRateHz }: Clip): Pcm16 {
  const pcm = new Uint8Array(runs.reduce((size, [count]) => size + count * channels * 2, 0));
  const view = new DataView(pcm.buffer);
  let offset = 0;
  for (const [count, frame] of runs) {
    for (let index = 0; index < count; index++) {
      for (const value of frame) {
        view.setInt16(offset, value, true);
        offset += 2;
      }
    }
  }
  return { pcm, channels, sampleRateHz };
}

function audioOf(row: ClipRef): Pcm16 | Uint8Array {
  if ('clip' in row) {
    const clip = fixture.clips[row.clip];
    if (!clip) throw new Error(`Missing PCM fixture: ${row.clip}`);
    return fromRuns(clip);
  }
  const wav = fixture.wav[row.wav];
  if (!wav) throw new Error(`Missing WAV fixture: ${row.wav}`);
  return fromHex(wav.hex);
}

it.each(fixture.wav)('reads WAV: $name', (row) => {
  const source = new Uint8Array(row.hex.length / 2 + 2);
  source.set(fromHex(row.hex), 1);
  const wav = source.subarray(1, -1);
  if ('error' in row) {
    expect(() => parseWav(wav)).toThrow(row.error);
  } else {
    const decoded = parseWav(wav);
    expect(decoded).toEqual({
      channels: row.channels,
      sampleRateHz: row.sampleRateHz,
      pcm: fromHex(row.pcmHex),
    });
    expect(decoded.pcm.buffer).toBe(source.buffer);
  }
});

it('scores clipping runs and near-rail controls', async () => {
  const scorer = audioClipping();
  expect(scorer.version).toBe(fixture.clipping.version);
  const replies = fixture.clipping.replies.map((row) => ({ id: row.id, audio: audioOf(row) }));
  expect(await scoreOf(scorer, replies)).toEqual({
    value: 1 / 3,
    pass: false,
    reason: '1/3 replies without clipping',
    data: {
      eligible: 3,
      passed: 1,
      eventCount: 4,
      events: fixture.clipping.events,
      minRunFrames: 3,
    },
  });
  const other = audioClipping({ minRunFrames: 4 });
  expect(other.version).toBe('1:minRunFrames=4');
  expect(await scoreOf(other, replies)).toMatchObject({ value: 1, pass: true });
});

it('scores latency from speech timing and reports observed no speech', async () => {
  const scorer = responseLatency();
  expect(scorer.version).toBe(fixture.latency.version);
  const exchanges = fixture.latency.exchanges.map((row) => ({
    id: row.id,
    callerSpeechEndMs: row.callerSpeechEndMs,
    reply: { startMs: row.startMs, audio: audioOf(row), speechSegments: row.speechSegments },
  }));
  expect(await scoreOf(scorer, exchanges)).toEqual({
    value: 0.5,
    pass: false,
    reason: '2/4 exchanges within latency limit and not silent',
    data: {
      eligible: 4,
      passed: 2,
      eventCount: 2,
      events: fixture.latency.events,
      maxLatencyMs: 1000,
    },
  });
  const atNewLimit = responseLatency({ maxLatencyMs: 1001 });
  expect(atNewLimit.version).toBe('1:maxLatencyMs=1001');
  expect(await scoreOf(atNewLimit, exchanges)).toMatchObject({ value: 0.75, pass: false });
});

it('uses the model instead of signal onset and omits unknown timings from eligibility', async () => {
  const audio = fromRuns({ channels: 1, sampleRateHz: 1000, runs: [[2000, [1024]]] });
  const observations = [{ id: 'reply', callerSpeechEndMs: 100, reply: { startMs: 200, audio } }];
  expect(await scoreOf(responseLatency(), observations)).toMatchObject({
    value: 0,
    pass: false,
    data: { eligible: 0, events: [] },
  });
  const transcript = 'not part of the report';
  const model = fromTranscriptionFunction('local:timings', () => ({
    text: transcript,
    segments: [{ startMs: 1000, endMs: 1500 }],
  }));
  const score = await scoreOf(responseLatency({ model }), observations);
  expect(JSON.stringify(score)).not.toContain(transcript);
  expect(score).toMatchObject({
    value: 0,
    pass: false,
    data: {
      eligible: 1,
      events: [{ code: 'late-response', id: 'reply', endMs: 1200, latencyMs: 1100 }],
    },
  });
});

const { lateSettlements } = readFixture<{ lateSettlements: ('return' | 'reject')[] }>(
  'voice-timing.json',
);

it.each(['picker', ...lateSettlements])(
  'does not dispatch or charge after the %s phase expires',
  async (phase) => {
    let now = 0;
    const clock = vi.spyOn(performance, 'now').mockImplementation(() => now);
    const audio = fromRuns({ channels: 1, sampleRateHz: 1000, runs: [[20, [1024]]] });
    let calls = 0;
    const model = fromTranscriptionFunction('local:asr', () => {
      calls++;
      now = 51;
      const usage = { inputTokens: 7 };
      if (phase === 'reject') throw new MeteredResponseError(new Error('refused'), usage);
      return { text: 'recognized', segments: [{ startMs: 0, endMs: 1 }], usage };
    });
    try {
      const result = await runEval(
        defineEval({
          name: 'speech dispatch deadline',
          dataset: { cases: [{ id: 'case', input: 'call' }] },
          task: (id) => id,
          scorers: [
            responseLatency({
              model,
              output: () => {
                if (phase === 'picker') now = 51;
                return ['first', 'second'].map((id) => ({
                  id,
                  callerSpeechEndMs: 0,
                  reply: { startMs: 1, audio },
                }));
              },
            }),
          ],
        }),
        { trialTimeoutMs: 50 },
      );
      const trial = result.cases[0]?.trials[0];
      expect(trial).toMatchObject({ outcome: 'error', scores: [] });
      expect(trial?.error?.message).toMatch(/timed out/);
      expect(trial?.usage).toBeUndefined();
      expect(calls).toBe(phase === 'picker' ? 0 : 1);
    } finally {
      clock.mockRestore();
    }
  },
);

it('caps reported events without changing counts or failing to validate later evidence', async () => {
  const audio = fromRuns({ channels: 1, sampleRateHz: 1000, runs: [[3, [32767]]] });
  const replies = Array.from({ length: 40 }, (_, index) => ({ id: `reply-${index}`, audio }));
  const scorer = audioClipping();
  const score = await scoreOf(scorer, replies);
  expect(score).toMatchObject({
    pass: false,
    data: { eligible: 40, passed: 0, eventCount: 40, events: expect.any(Array) },
  });
  const { events } = score.data as { events: { id: string }[] };
  expect(events.map(({ id }) => id)).toEqual(replies.slice(0, 32).map(({ id }) => id));
  await expect(scoreOf(scorer, [...replies, { id: 'reply-0', audio }])).rejects.toThrow('unique');
});

it('keeps malformed evidence separate from a failing quality score', async () => {
  const bad = new Uint8Array([1, 2]);
  const result = await runEval(
    defineEval({
      name: 'audio',
      dataset: {
        cases: [
          { id: 'bad-wav', input: true },
          { id: 'clipped', input: false },
        ],
      },
      task: (invalid) => ({
        replies: [{ id: 'r', audio: invalid ? bad : audioOf({ id: 'r', wav: 0 }) }],
      }),
      scorers: [audioClipping({ output: (raw: { replies: AudioReply[] }) => raw.replies })],
    }),
  );
  expect(result.cases.map(({ outcome }) => outcome)).toEqual(['error', 'fail']);
  expect(result.cases[0]?.trials[0]?.scores).toEqual([]);
  expect(result.cases[1]?.trials[0]?.scores[0]).toMatchObject({
    version: fixture.clipping.version,
  });
});

it.each(['pcm', 'wav'] as const)('classifies detached %s as misuse', async (format) => {
  const wav = fixture.wav[0];
  if (wav === undefined) throw new Error('Missing WAV fixture');
  const bytes = new Uint8Array(fromHex(wav.hex));
  structuredClone(bytes.buffer, { transfer: [bytes.buffer] });
  const audio: Pcm16 | Uint8Array =
    format === 'wav' ? bytes : { pcm: bytes, channels: 1, sampleRateHz: 1000 };
  const result = await runEval(
    defineEval({
      name: 'detached audio',
      dataset: { cases: [{ id: 'r', input: 'r' }] },
      task: (id) => id,
      scorers: [audioClipping({ output: (id: string) => [{ id, audio }] })],
    }),
  );
  expect(result.cases[0]?.outcome).toBe('error');
  expect(result.cases[0]?.trials[0]).toMatchObject({ errorClass: 'misuse', scores: [] });
});

it.each(['pcm', 'wav'] as const)(
  'scores the admitted %s bytes after the caller changes them',
  async (format) => {
    const row = fixture.wav[0];
    if (!(row && 'pcmHex' in row)) throw new Error('Missing WAV fixture');
    const bytes = fromHex(format === 'wav' ? row.hex : row.pcmHex);
    const audio: Pcm16 | Uint8Array =
      format === 'wav' ? bytes : { pcm: bytes, channels: 1, sampleRateHz: 1000 };
    const evidence: VoiceEvidence = {
      turns: [
        { id: 'r', role: 'assistant', audio },
        {
          id: 'later',
          get role(): 'caller' {
            bytes.fill(0, -row.pcmHex.length / 2);
            return 'caller';
          },
        },
      ],
    };
    expect(await scoreOf(deadStream(), evidence)).toMatchObject({
      pass: true,
      data: { eligible: 1, eventCount: 0 },
    });
  },
);

function wavOfSize(size: number): Uint8Array {
  const wav = new Uint8Array(size);
  const view = new DataView(wav.buffer);
  view.setUint32(0, 0x5249_4646);
  view.setUint32(4, size - 8, true);
  view.setUint32(8, 0x5741_5645);
  view.setUint32(12, 0x666d_7420);
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, 1000, true);
  view.setUint32(28, 2000, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  view.setUint32(36, 0x6461_7461);
  view.setUint32(40, size - 44, true);
  return wav;
}

it('accepts a WAV of exactly 8 MiB and rejects 1 byte more', () => {
  const limit = 8 * 1024 * 1024;
  expect(parseWav(wavOfSize(limit)).pcm.length).toBe(limit - 44);
  expect(() => parseWav(wavOfSize(limit + 1))).toThrow('WAV: expected 12 bytes to 8 MiB');
});

it.each([
  [1, true],
  [192_000, true],
  [0, false],
  [192_001, false],
])('sample rate %i is accepted: %s', async (sampleRateHz, accepted) => {
  const evidence = [
    { id: 'r', audio: { pcm: new Uint8Array(2), channels: 1 as const, sampleRateHz } },
  ];
  const result = scoreOf(audioClipping(), evidence);
  if (accepted) expect(await result).toMatchObject({ pass: true });
  else await expect(result).rejects.toThrow('sampleRateHz must be an integer from 1 to 192000');
});

it('rejects empty evidence, partial frames, and an unplaceable reply', async () => {
  await expect(scoreOf(audioClipping(), [])).rejects.toThrow('1 to 1000');
  const bad = { pcm: new Uint8Array(2), channels: 2 as const, sampleRateHz: 1000 };
  const audio = { ...bad, channels: 1 as const };
  await expect(scoreOf(audioClipping(), [{ id: 'bad', audio: bad }])).rejects.toThrow(
    'complete frames',
  );
  await expect(
    scoreOf(responseLatency(), [
      { id: 'x', callerSpeechEndMs: 0, reply: { startMs: Number.MAX_SAFE_INTEGER, audio } },
    ]),
  ).rejects.toThrow('clip end');
});

it('caps total bytes across otherwise valid clips', async () => {
  const pcm = new Uint8Array(4 * 1024 * 1024);
  pcm[0] = 1;
  const audio = { channels: 1 as const, sampleRateHz: 1000, pcm };
  const exchanges = Array.from({ length: 3 }, (_, i) => ({
    id: `exchange-${i}`,
    callerSpeechEndMs: 0,
    reply: { startMs: 0, audio, speechSegments: [{ startMs: 0, endMs: 1 }] },
  }));
  const scorer = responseLatency();
  expect(await scoreOf(scorer, exchanges.slice(0, 2))).toMatchObject({ pass: true });
  await expect(scoreOf(scorer, exchanges)).rejects.toThrow('at most 8 MiB');
});

it('validates output, name, limits and unknown options at creation', () => {
  for (const invalid of [NaN, Infinity, 1.5, -1, Number.MAX_SAFE_INTEGER + 1]) {
    expect(() => audioClipping({ minRunFrames: invalid })).toThrow('minRunFrames');
    expect(() => responseLatency({ maxLatencyMs: invalid })).toThrow('maxLatencyMs');
  }
  expect(() => audioClipping({ minRunFrames: 0 })).toThrow('minRunFrames');
  const output = 1 as unknown as () => [];
  expect(() => audioClipping({ output })).toThrow(
    'audioClipping: output must be a function, got 1',
  );
  expect(() => responseLatency({ output })).toThrow(
    'responseLatency: output must be a function, got 1',
  );
  expect(() => audioClipping({ evidence: () => [] } as AudioClippingOptions<unknown>)).toThrow(
    '"evidence" is not an option',
  );
});

it('does not read then when it refuses malformed audio output', async () => {
  let thenReads = 0;
  const notAudio = Object.defineProperty({}, 'then', {
    get() {
      thenReads++;
      throw new Error('not audio');
    },
  });
  const result = await runEval(
    defineEval({
      name: 'malformed audio output',
      dataset: { cases: [{ id: 'r', input: null }] },
      task: () => 'clip-1',
      scorers: [audioClipping({ output: () => notAudio as AudioReply[] })],
    }),
  );
  expect(thenReads).toBe(0);
  expect(result.cases[0]?.outcome).toBe('error');
  expect(result.cases[0]?.trials[0]).toMatchObject({ errorClass: 'misuse', scores: [] });
});
