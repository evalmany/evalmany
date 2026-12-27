import { defineEval, fromTranscriptionFunction, runEval, type SpeechSegment } from '@evalmany/core';
import { expect, it } from 'vitest';
import {
  abruptCutoff,
  agentResponsiveness,
  audioDropout,
  audioGlitch,
  audioIntegrity,
  audioLoop,
  deadStream,
  heldTone,
  type Pcm16,
  type VoiceEvidence,
  type VoiceTurn,
  voiceReliability,
} from '../src/audio.js';
import { readVoiceEvidence } from '../src/voice-evidence.js';
import { energyWindows } from '../src/voice-signal.js';
import { readFixture, scoreOf } from './helpers.js';

type Clip = Omit<Pcm16, 'pcm'> & { runs: [number, number[][]][] };
type FixtureTurn = Omit<VoiceTurn, 'audio'> & { clip?: string; audio?: null };
const fixture = readFixture<{
  clips: Record<string, Clip & { energy: number[] }>;
  timelines: {
    name: string;
    input: { turns?: FixtureTurn[] };
    error?: string;
    ids?: string[];
  }[];
}>('voice-evidence.json');

function pcmOf({ channels, sampleRateHz, runs }: Clip): Pcm16 {
  const pcm = new Uint8Array(
    runs.reduce((bytes, [count, pattern]) => bytes + count * pattern.length * channels * 2, 0),
  );
  const view = new DataView(pcm.buffer);
  let offset = 0;
  for (const [count, pattern] of runs) {
    for (let i = 0; i < count; i++) {
      for (const frame of pattern) {
        for (const sample of frame) {
          view.setInt16(offset, sample, true);
          offset += 2;
        }
      }
    }
  }
  return { channels, sampleRateHz, pcm };
}

function timelineTurns(rows: FixtureTurn[], clips: Record<string, Clip>): VoiceTurn[] {
  return rows.map(({ clip, ...turn }) => {
    if (clip === undefined) return turn;
    const row = clips[clip];
    if (row === undefined) throw new Error(`Missing clip: ${clip}`);
    return { ...turn, audio: pcmOf(row) };
  });
}

it.each(fixture.timelines)('reads timeline: $name', ({ input, error, ids }) => {
  const turns = input.turns && timelineTurns(input.turns, fixture.clips);
  const read = () => readVoiceEvidence({ ...input, turns });
  if (error) expect(read).toThrow(error);
  else expect(read().turns.map(({ id }) => id)).toEqual(ids);
});

it('bounds timeline traversal with a single checked length read', () => {
  const stored = Array.from({ length: 1001 }, (_, i) => ({ id: `r${i}`, role: 'assistant' }));
  let reads = 0;
  const turns = new Proxy(stored, {
    get(target, key, receiver) {
      if (key === 'length') return reads++ === 0 ? 0 : target.length;
      return Reflect.get(target, key, receiver);
    },
  });
  expect(readVoiceEvidence({ turns }).turns).toEqual([]);
  expect(reads).toBe(1);
});

it.each([-1, 0.5, NaN, '1', 1001])('rejects unchecked timeline length %s', (length) => {
  const turns = new Proxy([], {
    get(target, key, receiver) {
      return key === 'length' ? length : Reflect.get(target, key, receiver);
    },
  });
  expect(() => readVoiceEvidence({ turns })).toThrow('at most 1000 entries');
});

it.each(Object.entries(fixture.clips))('classifies energy windows: %s', (_, clip) => {
  expect([...energyWindows(pcmOf(clip))]).toEqual(clip.energy);
});

const detectors = {
  'dead-stream': deadStream,
  dropout: audioDropout,
  'held-tone': heldTone,
  'abrupt-cutoff': abruptCutoff,
  loop: audioLoop,
};
const defects = readFixture<{
  clips: Record<string, Clip>;
  cases: {
    name: string;
    scorer: keyof typeof detectors;
    turns: FixtureTurn[];
    callEndReason?: NonNullable<VoiceEvidence['callEndReason']>;
    eligible: number;
    event?: unknown;
  }[];
}>('voice-defects.json');

it.each(defects.cases)('checks $scorer: $name', async (row) => {
  const scorer = detectors[row.scorer]();
  expect(scorer.version).toBe('1');
  const turns = timelineTurns(row.turns, defects.clips);
  const output =
    row.callEndReason === undefined ? { turns } : { turns, callEndReason: row.callEndReason };
  const events = row.event === undefined ? [] : [row.event];
  const passed = row.eligible - events.length;
  const pass = row.eligible > 0 && passed === row.eligible;
  const score = await scoreOf(scorer, output);
  expect(score).toMatchObject({
    value: row.eligible === 0 ? 0 : passed / row.eligible,
    pass,
  });
  expect(score).toHaveProperty('data', {
    eligible: row.eligible,
    passed,
    eventCount: events.length,
    componentEligible: { [row.scorer]: row.eligible },
    events,
  });
});

it.each([0, 80])(
  'reads the actual tail when a PCM subarray supplies %i alternate bytes',
  async (length) => {
    const bytes = new Uint8Array(200);
    bytes.fill(16, 120);
    const pcm = new Uint8Array(bytes.buffer, 0, 120);
    Object.defineProperty(pcm, 'subarray', {
      value: () => new Uint8Array(bytes.buffer, 120, length),
    });
    const audio = { pcm, channels: 1 as const, sampleRateHz: 1000 };
    const evidence: VoiceEvidence = {
      callEndReason: 'unexpected',
      turns: [{ id: 'r', role: 'assistant', audio }],
    };
    expect(await scoreOf(abruptCutoff(), evidence)).toMatchObject({
      pass: true,
      data: { eligible: 1, eventCount: 0 },
    });
  },
);

it('ignores PCM properties that point outside the actual byte view', async () => {
  const bytes = new Uint8Array(240);
  bytes.fill(16, 120);
  const pcm = new Uint8Array(bytes.buffer, 0, 120);
  Object.defineProperty(pcm, 'byteOffset', { value: 120 });
  const score = await scoreOf(abruptCutoff(), {
    callEndReason: 'unexpected',
    turns: [{ id: 'r', role: 'assistant', audio: { pcm, channels: 1, sampleRateHz: 1000 } }],
  });
  expect(score).toMatchObject({ pass: true, data: { eligible: 1, eventCount: 0 } });
});

type CompositeData = {
  eligible: number;
  passed: number;
  componentEligible: Record<string, number>;
  events: unknown[];
};
const composites = readFixture<{
  clips: Record<string, Clip>;
  cases: {
    name: string;
    input: { turns: FixtureTurn[]; callEndReason?: NonNullable<VoiceEvidence['callEndReason']> };
    glitch: CompositeData;
    integrity: CompositeData;
  }[];
}>('voice-composites.json');

it.each(composites.cases)('scores both composites: $name', async (row) => {
  const { input } = row;
  const evidence = {
    ...input,
    turns: timelineTurns(input.turns, { ...defects.clips, ...composites.clips }),
  };
  const pairs = [
    [audioGlitch(), row.glitch, 'audio-glitch'],
    [audioIntegrity(), row.integrity, 'audio-integrity'],
  ] as const;
  for (const [scorer, data, name] of pairs) {
    const { eligible, passed } = data;
    expect(scorer.name).toBe(name);
    expect(scorer.version).toBe('1');
    expect(await scoreOf(scorer, evidence)).toEqual({
      value: eligible > 0 ? passed / eligible : 0,
      pass: eligible > 0 && eligible === passed,
      reason: `${passed}/${eligible} replies clear of ${name}`,
      data: { ...data, eventCount: data.events.length },
    });
  }
});

it('bounds event data without dropping assessed replies', async () => {
  const turns = timelineTurns(
    Array.from({ length: 40 }, (_, i) => ({ id: `r${i}`, role: 'assistant', clip: 'zero' })),
    defects.clips,
  );
  for (const scorer of [audioGlitch(), audioIntegrity()]) {
    const result = await scoreOf(scorer, { turns });
    expect(result).toMatchObject({
      pass: false,
      data: { eligible: 40, passed: 0, eventCount: 40 },
    });
    const { events } = result.data as { events: { id: string }[] };
    expect(events.map(({ id }) => id)).toEqual(turns.slice(0, 32).map(({ id }) => id));
  }
});

it('separates malformed evidence from no delivery and unmeasured replies', async () => {
  const result = await runEval(
    defineEval({
      name: 'voice deliveries',
      dataset: {
        cases: [
          { id: 'bad-wav', input: 'bad' },
          { id: 'no-delivery', input: 'silent' },
          { id: 'unmeasured', input: 'unmeasured' },
        ],
      },
      task: (id) => ({ id }),
      scorers: [
        audioIntegrity({
          name: 'delivery',
          output: ({ id }: { id: string }): VoiceEvidence => {
            let audio: Uint8Array | null | undefined;
            if (id === 'bad') audio = Uint8Array.of(1);
            else if (id === 'silent') audio = null;
            return {
              turns: [{ role: 'assistant', id, ...(audio === undefined ? {} : { audio }) }],
            };
          },
        }),
      ],
    }),
  );
  expect(result.cases.map(({ outcome }) => outcome)).toEqual(['error', 'fail', 'fail']);
  expect(result.cases[0]?.trials[0]?.errorClass).toBe('misuse');
  expect(result.cases[1]?.trials[0]?.scores[0]).toMatchObject({
    name: 'delivery',
    data: { events: [{ id: 'silent', code: 'silent-reply' }] },
  });
  expect(result.cases[1]?.trials[0]?.attachments).toEqual([
    { name: 'run', value: { input: 'silent', output: { id: 'silent' } } },
  ]);
});

const exchangeScorers = [agentResponsiveness, voiceReliability] as const;
const responsiveComponents = {
  'missing-answer': 0,
  'silent-reply': 0,
  'unexpected-call-end': 0,
  reprompt: 0,
};
const integrityComponents = { 'abrupt-cutoff': 0, loop: 0, dropout: 0, clipping: 0 };
const exchanges = readFixture<{
  clips: Record<string, Clip>;
  eventCap: { exchanges: number; maxEvents: number; gapMs: number };
  cases: {
    name: string;
    input: {
      turns: FixtureTurn[];
      callEndMs?: number;
      callEndReason?: VoiceEvidence['callEndReason'];
    };
    eligible: number;
    passed: number;
    reliabilityPassed?: number;
    componentEligible: Record<string, number>;
    integrityEligible?: Record<string, number>;
    events: unknown[];
    reliabilityEvents?: unknown[];
  }[];
}>('voice-exchanges.json');

it.each(exchanges.cases)('scores exchanges: $name', async (row) => {
  const clips = { ...defects.clips, ...exchanges.clips };
  const evidence = { ...row.input, turns: timelineTurns(row.input.turns, clips) };
  for (const factory of exchangeScorers) {
    const check = factory();
    const reliable = factory === voiceReliability;
    const { eligible } = row;
    const passed = (reliable ? row.reliabilityPassed : undefined) ?? row.passed;
    const events = (reliable ? row.reliabilityEvents : undefined) ?? row.events;
    const name = reliable ? 'voice-reliability' : 'agent-responsiveness';
    expect(check.name).toBe(name);
    expect(check.version).toBe('1');
    expect(await scoreOf(check, evidence)).toEqual({
      value: eligible > 0 ? passed / eligible : 0,
      pass: eligible > 0 && passed === eligible,
      reason: `${passed}/${eligible} exchanges clear of ${name}`,
      data: {
        eligible,
        passed,
        componentEligible: {
          ...responsiveComponents,
          ...(reliable ? { ...integrityComponents, ...row.integrityEligible } : {}),
          ...row.componentEligible,
        },
        eventCount: events.length,
        events,
      },
    });
  }
});

const timings = readFixture<{
  clips: Record<string, Clip>;
  integrityOptions: { typescript: string }[];
  invalidIntervals: { name: string; segments: SpeechSegment[]; repeat?: number }[];
  exchanges: {
    name: string;
    input: { turns: FixtureTurn[]; callEndMs?: number };
    model?: SpeechSegment[][];
    pass: boolean;
    eligible: number;
    events: unknown[];
    measuredWaits?: number;
    reliability?: { eligible: number; events: unknown[] };
  }[];
}>('voice-timing.json');

it.each(timings.exchanges)('scores speech evidence: $name', async (row) => {
  const evidence = { ...row.input, turns: timelineTurns(row.input.turns, timings.clips) };
  for (const factory of exchangeScorers) {
    let calls = 0;
    const outcomes = row.model;
    const options =
      outcomes === undefined
        ? {}
        : {
            model: fromTranscriptionFunction('local:intervals', () => {
              const segments = outcomes[calls++];
              if (segments === undefined) throw new Error('unexpected transcription');
              return { text: 'not part of the report', segments };
            }),
          };
    const want = (factory === voiceReliability ? row.reliability : undefined) ?? row;
    const result = await scoreOf(factory(options), evidence);
    expect(result).toMatchObject({
      pass: row.pass,
      data: { eligible: want.eligible, events: want.events },
    });
    if (row.measuredWaits !== undefined) {
      expect(result.data).toMatchObject({
        componentEligible: { 'missing-answer': row.measuredWaits },
      });
    }
    expect(calls).toBe(outcomes?.length ?? 0);
  }
});

it.each(timings.integrityOptions)('rejects $typescript for Audio Integrity', async (row) => {
  const option = row.typescript;
  const value =
    option === 'model'
      ? fromTranscriptionFunction('local:asr', () => ({ text: '', segments: [] }))
      : [];
  const result = await runEval(
    defineEval({
      name: 'audio integrity options',
      dataset: { cases: [{ id: 'case', input: option }] },
      task: (key) => {
        audioIntegrity({ [key]: value } as never);
        return { turns: [] };
      },
      scorers: [audioIntegrity()],
    }),
  );
  const trial = result.cases[0]?.trials[0];
  expect(trial).toMatchObject({ outcome: 'error', errorClass: 'misuse' });
  expect(trial?.error?.message).toContain(option);
});

it.each(timings.invalidIntervals)('rejects invalid speech: $name', async (row) => {
  const segments =
    row.repeat === undefined
      ? row.segments
      : Array.from({ length: row.repeat }, () => row.segments).flat();
  const clip = timings.clips['loud'] as Clip;
  for (const supplied of [true, false]) {
    let calls = 0;
    const model = fromTranscriptionFunction('local:asr', () => {
      calls++;
      return { text: 'recognized', segments, usage: { inputTokens: 7 } };
    });
    const audio = pcmOf(clip);
    const caller = { id: 'caller', role: 'caller' as const, audio, startMs: 0 };
    const reply = { id: 'reply', role: 'assistant' as const, audio, startMs: 100 };
    const turns: VoiceTurn[] = supplied
      ? [
          caller,
          {
            ...reply,
            speechSegments: segments.map(({ startMs, endMs }) => ({
              startMs: 100 + startMs,
              endMs: 100 + endMs,
            })),
          },
        ]
      : [{ ...caller, speechSegments: [{ startMs: 0, endMs: 100 }] }, reply];
    const result = await runEval(
      defineEval({
        name: 'invalid speech',
        dataset: { cases: [{ id: 'case', input: 'call' }] },
        task: (id) => id,
        scorers: [agentResponsiveness({ model, output: () => ({ turns }) })],
      }),
    );
    const trial = result.cases[0]?.trials[0];
    expect(trial).toMatchObject({
      outcome: 'error',
      errorClass: supplied ? 'misuse' : 'infrastructure',
      scores: [],
    });
    expect(trial?.error?.message).toMatch(/segments/i);
    if (supplied) expect(trial?.usage).toBeUndefined();
    else expect(trial?.usage).toMatchObject({ inputTokens: 7 });
    expect(calls).toBe(supplied ? 0 : 1);
  }
});

it('caps missing-answer events without dropping exchanges', async () => {
  const { exchanges: count, maxEvents, gapMs } = exchanges.eventCap;
  const turns: VoiceTurn[] = Array.from({ length: count + 1 }, (_, i) => ({
    id: `c${i}`,
    role: 'caller',
    startMs: i * gapMs,
    endMs: i * gapMs + 1,
    speechSegments: [{ startMs: i * gapMs, endMs: i * gapMs + 1 }],
  }));
  for (const factory of exchangeScorers) {
    expect(await scoreOf(factory(), { turns })).toMatchObject({
      value: 0,
      pass: false,
      data: {
        eligible: count,
        passed: 0,
        componentEligible: { 'missing-answer': count },
        eventCount: count,
        events: Array.from({ length: maxEvents }, (_, i) => ({
          code: 'missing-answer',
          id: `c${i}`,
          startMs: i * gapMs + 1,
          endMs: (i + 1) * gapMs,
        })),
      },
    });
  }
});

it.each([1024, 1025])('bounds reprompt normalization at %i UTF-16 code units', async (length) => {
  const transcript = '🎧'.repeat(512) + 'x'.repeat(length - 1024);
  const evidence: VoiceEvidence = {
    turns: [
      { id: 'c1', role: 'caller', endMs: 1, transcript },
      { id: 'c2', role: 'caller', startMs: 1, transcript },
    ],
  };
  for (const factory of exchangeScorers) {
    expect(await scoreOf(factory(), evidence)).toMatchObject({
      value: 0,
      pass: false,
      data: { eventCount: length === 1024 ? 1 : 0 },
    });
  }
});

it.each(exchangeScorers)('caps exchange events and reports picker misuse', async (factory) => {
  const turns: VoiceTurn[] = [];
  for (let i = 0; i < 40; i++) {
    turns.push(
      { id: `c${i}`, role: 'caller', transcript: 'do not log this' },
      { id: `a${i}`, role: 'assistant', audio: null },
    );
  }
  const result = await runEval(
    defineEval({
      name: 'voice exchanges',
      dataset: {
        cases: [
          { id: 'bad', input: true },
          { id: 'silent', input: false },
        ],
      },
      task: (bad) => ({ bad }),
      scorers: [
        factory({
          name: 'delivery',
          output: ({ bad }: { bad: boolean }) => ({
            turns: bad ? [{ id: 'opening', role: 'assistant', audio: Uint8Array.of(1) }] : turns,
          }),
        }),
      ],
    }),
  );
  expect(result.cases.map(({ outcome }) => outcome)).toEqual(['error', 'fail']);
  expect(result.cases[0]?.trials[0]?.errorClass).toBe('misuse');
  const trial = result.cases[1]?.trials[0];
  expect(trial?.attachments).toEqual([
    { name: 'run', value: { input: false, output: { bad: false } } },
  ]);
  expect(trial?.scores[0]).toMatchObject({
    name: 'delivery',
    data: {
      eligible: 40,
      passed: 0,
      eventCount: 40,
      events: Array.from({ length: 32 }, (_, i) => ({
        code: 'silent-reply',
        id: `a${i}`,
        exchangeId: `c${i}`,
      })),
    },
  });
});
