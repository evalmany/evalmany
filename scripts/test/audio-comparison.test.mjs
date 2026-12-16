import { join } from 'node:path';
import { runEval } from '@trialkit/core';
import { jsonlFile } from '@trialkit/core/node';
import { audioClipping, responseLatency } from '@trialkit/scorers/audio';
import { expect, test } from 'vitest';
import { compareRuns, readHistory } from '../../packages/cli/dist/esm/index.js';
import { scratchFolders } from './helpers.mjs';

const scratch = scratchFolders();

test('reports audio detector limits as scorer version changes', async () => {
  const root = scratch('trialkit-audio-');
  const audio = { pcm: Uint8Array.of(1, 0), channels: 1, sampleRateHz: 1000 };
  const clips = new Map([['clip-1', audio]]);
  async function history(folder, minRunFrames, maxLatencyMs) {
    const dir = join(root, folder);
    const result = await runEval(
      {
        name: 'recorded-reply',
        dataset: { cases: [{ id: 'call', input: null }] },
        task: () => 'clip-1',
        scorers: [
          audioClipping({
            output: (id) => {
              const clip = clips.get(id);
              return clip ? [{ id, audio: clip }] : [];
            },
            minRunFrames,
          }),
          responseLatency({
            output: (id) => {
              const clip = clips.get(id);
              return clip
                ? [
                    {
                      id,
                      callerSpeechEndMs: 100,
                      reply: {
                        startMs: 200,
                        audio: clip,
                        speechSegments: [{ startMs: 200, endMs: 201 }],
                      },
                    },
                  ]
                : [];
            },
            maxLatencyMs,
          }),
        ],
      },
      { reporters: [jsonlFile({ dir })] },
    );
    expect(result.summary.ok).toBe(true);
    expect(result.cases[0]?.trials[0]?.attachments).toEqual([
      { name: 'run', value: { input: null, output: 'clip-1' } },
    ]);
    return (await readHistory([dir])).runs;
  }

  const base = await history('base');
  const same = await history('same', 3, 1000);
  const changed = await history('changed', 2, 800);
  expect(compareRuns(base, same).evals[0]?.differences).toEqual([]);
  expect(compareRuns(base, changed).evals[0]?.differences).toEqual([
    {
      kind: 'scorer',
      name: 'audio-clipping version',
      base: '1:minRunFrames=3',
      head: '1:minRunFrames=2',
    },
    {
      kind: 'scorer',
      name: 'response-latency version',
      base: '1:maxLatencyMs=1000',
      head: '1:maxLatencyMs=800',
    },
  ]);
});
