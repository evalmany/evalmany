import { defineEval, fromTranscriptionFunction, runEval } from '@evalmany/core';
import { expect, it } from 'vitest';
import { turnTakingNaturalness, type VoiceEvidence, type VoiceTurn } from '../src/audio.js';
import { readFixture, scoreOf } from './helpers.js';

type Spans = [number, number][];
type Turn = {
  id: string;
  role: VoiceTurn['role'];
  startMs?: number;
  endMs?: number;
  sample?: number | null;
  spans?: Spans;
};
type Scenario = {
  id: string;
  turns?: Turn[];
  waits?: number[];
  model?: Record<string, Spans | null>;
  calls?: number[];
};
const rows = readFixture<{
  scores: (Scenario & {
    threshold?: number;
    eligible: number;
    passed: number;
    pass: boolean;
    components?: Record<string, number>;
    timingSources?: Record<string, number>;
    events: Record<string, unknown>[];
  })[];
  errors: (Scenario & { class: string })[];
  eventCap: { replies: number; delayMs: number; maxEvents: number };
}>('turn-taking-naturalness.json');

const segments = (spans: Spans) => spans.map(([startMs, endMs]) => ({ startMs, endMs }));

function timeline(row: Pick<Scenario, 'turns' | 'waits'>): VoiceEvidence {
  const turns: Turn[] =
    row.turns ??
    (row.waits ?? []).flatMap((wait, index) => {
      const start = index * 10_000;
      return [
        { id: `c${index + 1}`, role: 'caller', spans: [[start, start + 300]] },
        {
          id: `r${index + 1}`,
          role: 'assistant',
          spans: [[start + 300 + wait, start + 700 + wait]],
        },
      ];
    });
  return {
    turns: turns.map(({ sample, spans, ...turn }) => ({
      ...turn,
      ...(spans === undefined ? {} : { speechSegments: segments(spans) }),
      ...(sample === undefined
        ? {}
        : {
            audio:
              sample === null
                ? null
                : { pcm: new Uint8Array(2000).fill(sample), channels: 1, sampleRateHz: 1000 },
          }),
    })),
  };
}

function modelFor(outcomes: Scenario['model'], calls: number[]) {
  if (outcomes === undefined) return undefined;
  return fromTranscriptionFunction('local:timing', (clip) => {
    const sample = clip.pcm[0] as number;
    calls.push(sample);
    const spans = outcomes[sample];
    if (spans === undefined) throw new Error('unexpected clip');
    return {
      text: 'private recognized words',
      ...(spans === null ? {} : { segments: segments(spans) }),
      usage: { inputTokens: 7 },
    };
  });
}

it.each(rows.scores)('scores turn-taking: $id', async (row) => {
  const calls: number[] = [];
  const score = await scoreOf(
    turnTakingNaturalness({ model: modelFor(row.model, calls), threshold: row.threshold }),
    timeline(row),
  );
  expect(score.value).toBe(row.eligible ? row.passed / row.eligible : 0);
  expect(score.pass).toBe(row.pass);
  expect(score.data).toMatchObject({
    threshold: row.threshold ?? 0.5,
    eligible: row.eligible,
    passed: row.passed,
    eventCount: row.events.length,
    events: row.events,
    ...(row.components ? { componentEligible: row.components } : {}),
    ...(row.timingSources ? { timingSources: row.timingSources } : {}),
    ...(row.model ? { modelId: 'local:timing' } : {}),
  });
  expect(JSON.stringify(score)).not.toContain('private recognized words');
  expect(calls).toEqual(row.calls ?? []);
});

it.each(rows.errors)('classifies turn-taking evidence: $id', async (row) => {
  const calls: number[] = [];
  const result = await runEval(
    defineEval({
      name: 'turn-taking evidence',
      dataset: { cases: [{ id: 'call', input: 'call' }] },
      task: () => 'call',
      scorers: [
        turnTakingNaturalness({ model: modelFor(row.model, calls), output: () => timeline(row) }),
      ],
    }),
  );
  const trial = result.cases[0]?.trials[0];
  expect(trial).toMatchObject({ outcome: 'error', errorClass: row.class, scores: [] });
  expect(trial?.usage?.inputTokens).toBe(row.class === 'misuse' ? undefined : 7);
  expect(calls).toEqual(row.calls);
});

it('counts omitted flags against all eligible replies', async () => {
  const { replies, delayMs, maxEvents } = rows.eventCap;
  const result = await scoreOf(
    turnTakingNaturalness(),
    timeline({ waits: Array<number>(replies).fill(delayMs) }),
  );
  expect(result).toMatchObject({
    value: 0,
    pass: false,
    data: { eligible: replies, passed: 0, eventCount: replies },
  });
  const { events } = result.data as { events: { id: string }[] };
  expect(events.map((event) => event.id)).toEqual(
    Array.from({ length: maxEvents }, (_, i) => `r${i + 1}`),
  );
});

it.each([-0.01, 1.01, NaN, Infinity, true])('refuses threshold %s at construction', (threshold) => {
  expect(() => turnTakingNaturalness({ threshold: threshold as number })).toThrow(/threshold/);
});
