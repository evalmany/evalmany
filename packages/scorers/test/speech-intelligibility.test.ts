import { defineEval, fromTranscriptionFunction, type Pcm16, runEval } from '@evalmany/core';
import { expect, it } from 'vitest';
import { speechIntelligibility } from '../src/audio.js';
import { readFixture, scoreOf } from './helpers.js';

type Evidence = { audio?: string; reference?: string; text: string | number; id: string };
const rows = readFixture<{
  asyncPickers: ('output' | 'expected')[];
  scores: (Evidence & {
    maxWer?: number;
    referenceWords: number;
    recognizedWords: number;
    edits: number;
    wer: number;
    value: number;
    pass: boolean;
  })[];
  errors: (Evidence & { referenceRepeat?: number; textRepeat?: number; class: string })[];
}>('voice-intelligibility.json');

function recording(kind?: string): Pcm16 | Uint8Array | null {
  if (kind === 'none') return null;
  if (kind === 'bad') return Uint8Array.of(0);
  return { pcm: Uint8Array.of(kind === 'zero' ? 0 : 1, 0), channels: 1, sampleRateHz: 1000 };
}

it.each(rows.scores)('measures recognition: $id', async (row) => {
  let calls = 0;
  const model = fromTranscriptionFunction('local:asr', (clip) => {
    calls++;
    expect(clip.pcm).toEqual(Uint8Array.of(1, 0));
    return { text: row.text as string };
  });
  const scorer = speechIntelligibility({ model, maxWer: row.maxWer });
  const result = await scoreOf(scorer, recording(row.audio), row.reference);
  expect({ value: result.value, pass: result.pass, data: result.data }).toEqual({
    value: row.value,
    pass: row.pass,
    data: {
      modelId: model.id,
      maxWer: row.maxWer ?? 0.2,
      referenceWords: row.referenceWords,
      recognizedWords: row.recognizedWords,
      edits: row.edits,
      wer: row.wer,
    },
  });
  expect(calls).toBe(row.audio === undefined ? 1 : 0);
});

it.each(rows.errors)('classifies missing or invalid evidence: $id', async (row) => {
  let calls = 0;
  const text = typeof row.text === 'string' ? row.text.repeat(row.textRepeat ?? 1) : row.text;
  const model = fromTranscriptionFunction('local:asr', () => {
    calls++;
    return { text: text as string, usage: { inputTokens: 7 } };
  });
  const expected = row.reference?.repeat(row.referenceRepeat ?? 1);
  const result = await runEval(
    defineEval({
      name: 'word error',
      dataset: { cases: [{ id: 'reply', input: 'clip', expected }] },
      task: (clipId) => clipId,
      scorers: [speechIntelligibility({ model, output: () => recording(row.audio) })],
    }),
  );
  const trial = result.cases[0]?.trials[0];
  expect(trial).toMatchObject({ outcome: 'error', errorClass: row.class, scores: [] });
  if (row.class === 'misuse') expect(trial?.usage).toBeUndefined();
  else expect(trial?.usage?.inputTokens).toBe(7);
  expect(calls).toBe(row.class === 'misuse' ? 0 : 1);
});

it.each([-0.01, 1, Number.NaN, Infinity, true])('refuses maxWer %s at construction', (maxWer) => {
  const model = fromTranscriptionFunction('local:asr', () => ({ text: 'yes' }));
  expect(() => speechIntelligibility({ model, maxWer: maxWer as number })).toThrow('maxWer');
});

it.each(rows.asyncPickers)('refuses a declared async %s picker before a trial', (option) => {
  const model = fromTranscriptionFunction('local:asr', () => ({ text: 'yes' }));
  const lookup = async () => 'lookup';
  expect(() => speechIntelligibility({ model, [option]: lookup })).toThrow(
    `${option} must be a plain function, not an async function`,
  );
});

it('selects private clips and references by ID without recording them', async () => {
  const model = fromTranscriptionFunction('local:asr', () => ({
    text: 'private recognized',
    usage: { inputTokens: 7 },
  }));
  const results = await runEval(
    defineEval({
      name: 'private clip',
      dataset: { cases: [{ id: 'reply', input: 'clip', expected: { id: 'script' } }] },
      task: (id) => ({ id }),
      scorers: [
        speechIntelligibility({
          model,
          output: ({ id }: { id: string }) => (id === 'clip' ? recording() : undefined),
          expected: ({ id }: { id: string }) => (id === 'script' ? 'private intended' : undefined),
        }),
      ],
    }),
  );
  const trial = results.cases[0]?.trials[0];
  expect(trial).toMatchObject({ outcome: 'fail', usage: { inputTokens: 7 } });
  expect(trial?.scores[0]).toMatchObject({ data: { edits: 1, wer: 0.5 } });
  expect(JSON.stringify(trial)).not.toMatch(/private (intended|recognized)/u);
});
