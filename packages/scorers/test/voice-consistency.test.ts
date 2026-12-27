import { defineEval, fromAudioEmbeddingFunction, type Pcm16, runEval } from '@evalmany/core';
import { expect, it } from 'vitest';
import { type VoiceEvidence, type VoiceTurn, voiceConsistency } from '../src/audio.js';
import { readFixture, scoreOf } from './helpers.js';

type Turn = { id: string; sample?: number | null; role?: VoiceTurn['role']; silent?: true };
type Batch = { count?: number; turns?: Turn[]; vectors?: number[][]; width?: number };
const rows = readFixture<{
  scores: (Batch & {
    id: string;
    threshold: number;
    value: number;
    pass: boolean;
    pairCount: number;
    worstPair?: string[];
  })[];
  errors: (Batch & { id: string; class: string; badSystem?: boolean; nonfinite?: boolean })[];
}>('voice-consistency.json');

function recording(sample: number): Pcm16 {
  return { pcm: Uint8Array.of(sample, 0), channels: 1, sampleRateHz: 1000 };
}

function timeline({ turns, count }: Batch): VoiceEvidence {
  const source =
    turns ??
    Array.from({ length: count ?? 3 }, (_, i): Turn => ({ id: `r${i + 1}`, sample: i + 1 }));
  return {
    turns: source.map(({ id, role, sample, silent }) => ({
      id,
      role: role ?? 'assistant',
      ...(sample === undefined ? {} : { audio: sample === null ? null : recording(sample) }),
      ...(silent ? { speechSegments: [] } : {}),
    })),
  };
}

it.each(rows.scores)('scores voice consistency: $id', async (row) => {
  const batches: number[][] = [];
  const model = fromAudioEmbeddingFunction('local:voice', (clips) => {
    batches.push(clips.map((clip) => clip.pcm[0] as number));
    return { vectors: row.vectors ?? clips.map(() => [1, 2]) };
  });
  const scorer = voiceConsistency({ model, threshold: row.threshold });
  const result = await scoreOf(scorer, timeline(row));
  const count = row.count ?? 3;
  expect(result.value).toBeCloseTo(row.value, 12);
  expect(result.pass).toBe(row.pass);
  expect(result.data).toEqual({
    modelId: 'local:voice',
    threshold: row.threshold,
    eligible: count,
    pairCount: row.pairCount,
    ...(row.worstPair ? { worstPair: row.worstPair, cosine: result.value } : {}),
  });
  expect(batches).toEqual(count < 3 ? [] : [Array.from({ length: count }, (_, i) => i + 1)]);
});

it.each(rows.errors)('classifies consistency evidence: $id', async (row) => {
  let calls = 0;
  const model = fromAudioEmbeddingFunction('local:voice', (clips) => {
    calls++;
    const vector = Array<number>(row.width ?? 1).fill(1);
    const vectors = row.nonfinite ? [[1], [NaN], [1]] : (row.vectors ?? clips.map(() => vector));
    return { vectors, usage: { inputTokens: 7 } };
  });
  const evidence = timeline(row);
  const result = await runEval(
    defineEval({
      name: 'voice consistency errors',
      dataset: { cases: [{ id: 'call', input: 'call' }] },
      task: () => 'call',
      scorers: [
        voiceConsistency({
          model,
          threshold: 0.8,
          output: () =>
            row.badSystem
              ? {
                  turns: [
                    ...evidence.turns,
                    { id: 'bad', role: 'system', audio: Uint8Array.of(1) },
                  ],
                }
              : evidence,
        }),
      ],
    }),
  );
  const trial = result.cases[0]?.trials[0];
  expect(trial).toMatchObject({ outcome: 'error', errorClass: row.class, scores: [] });
  expect(trial?.usage?.inputTokens).toBe(row.class === 'misuse' ? undefined : 7);
  expect(calls).toBe(row.class === 'misuse' ? 0 : 1);
});

it.each([undefined, -0.01, 1.01, NaN, Infinity, true])(
  'refuses threshold %s at construction',
  (threshold) => {
    const model = fromAudioEmbeddingFunction('local:voice', () => ({ vectors: [] }));
    expect(() => voiceConsistency({ model, threshold: threshold as number })).toThrow(/threshold/);
  },
);
