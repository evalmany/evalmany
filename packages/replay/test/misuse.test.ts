import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineEval, runEval } from '@trialkit/core';
import { expect, it } from 'vitest';
import { recordingFetch, replayFetch } from '../src/index.js';
import { readCassette, writeCassette } from '../src/node/index.js';

it.each(['credential', 'body', 'cassette'] as const)(
  'classifies replay %s refusal as misuse, not quality',
  async (kind) => {
    const replay = replayFetch([]);
    const result = await runEval(
      defineEval({
        name: 'replay misuse',
        dataset: { cases: [{ id: 'one', input: '' }] },
        task: async () => {
          if (kind === 'cassette') {
            replayFetch([
              {
                request: { method: 'GET', url: 'https://model.test/' },
                responses: [{ status: 200, body: Number.POSITIVE_INFINITY }],
              },
            ]);
          }
          await replay(
            kind === 'credential' ? 'https://model.test/?token=hidden' : 'https://model.test/',
            kind === 'body' ? { method: 'POST', body: new Blob(['x']) } : undefined,
          );
          return '';
        },
        scorers: [{ name: 'ok', version: '1', score: () => ({ value: 1, pass: true }) }],
      }),
    );
    expect(result.cases[0]).toMatchObject({ outcome: 'error', failures: 0, errors: 1 });
    expect(result.cases[0]?.trials[0]).toMatchObject({ outcome: 'error', errorClass: 'misuse' });
  },
);

it('does not brand an arbitrary upstream TypeError as misuse', async () => {
  const record = recordingFetch(async () => {
    throw new TypeError('app task error');
  }, []);
  const result = await runEval(
    defineEval({
      name: 'upstream',
      dataset: { cases: [{ id: 'one', input: '' }] },
      task: async () => {
        await record('https://model.test/');
        return '';
      },
      scorers: [{ name: 'ok', version: '1', score: () => ({ value: 1, pass: true }) }],
    }),
  );
  expect(result.cases[0]).toMatchObject({ outcome: 'fail', failures: 1, errors: 0 });
});

it.each(['version', 'read-path', 'write-path', 'serialization'] as const)(
  'classifies cassette file %s validation as misuse',
  async (kind) => {
    const root = mkdtempSync(join(tmpdir(), 'replay-file-misuse-'));
    const path = join(root, 'cassette.json');
    writeCassette(path, []);
    const previous = readFileSync(path);
    let refusal: unknown;
    try {
      const result = await runEval(
        defineEval({
          name: 'cassette file misuse',
          dataset: { cases: [{ id: 'one', input: '' }] },
          task: () => {
            try {
              if (kind === 'version') {
                readCassette(
                  fileURLToPath(
                    new URL('../../../spec/fixtures/replay/version.json', import.meta.url),
                  ),
                );
              } else if (kind === 'read-path') {
                readCassette('');
              } else if (kind === 'write-path') {
                writeCassette('', []);
              } else {
                const body = { answer: 'original' };
                Object.defineProperty(body, 'toJSON', {
                  value: () => ({ answer: 'changed' }),
                });
                writeCassette(path, [
                  {
                    request: { method: 'GET', url: 'https://model.test/' },
                    responses: [{ status: 200, body }],
                  },
                ]);
              }
            } catch (error) {
              refusal = error;
              throw error;
            }
            return '';
          },
          scorers: [{ name: 'ok', version: '1', score: () => ({ value: 1, pass: true }) }],
        }),
      );
      expect(refusal).toBeInstanceOf(TypeError);
      expect(result.cases[0]).toMatchObject({ outcome: 'error', failures: 0, errors: 1 });
      expect(result.cases[0]?.trials[0]).toMatchObject({ outcome: 'error', errorClass: 'misuse' });
      expect(readFileSync(path)).toEqual(previous);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
);
