// A replay with the real `openai` client of an app. A request that the cassette does not hold gets a
// 404 response. The SDK throws an error with the status 404, and core sorts an HTTP error status
// (400 to 599) as infrastructure, so a miss ends a case in `error`, never in `fail`: in a task, in a
// scorer and in a judge alike. Only the HTTP call stays in the process: no network, no key, no fee.
import { defineEval, isInfrastructureError, runEval } from '@trialkit/core';
import OpenAI from 'openai';
import { describe, expect, it } from 'vitest';
import { type Cassette, recordingFetch, replayFetch } from '../src/index.js';
import { fakeFetch, json } from './helpers.js';

const HINT = 'Run `pnpm record` to record again.';
const RECORDED = 'a ticket that was recorded';
const UNRECORDED = 'a ticket nobody recorded';

/** A chat completion, as the OpenAI API sends it. */
function completion(content: string) {
  return {
    id: 'chatcmpl-1',
    object: 'chat.completion',
    created: 0,
    model: 'fake-model',
    choices: [
      { index: 0, finish_reason: 'stop', message: { role: 'assistant', content, refusal: null } },
    ],
    usage: { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4 },
  };
}

/** The client of the app, on a `fetch` that stays in the process. */
function clientOn(fetch: typeof globalThis.fetch): OpenAI {
  return new OpenAI({ apiKey: 'replay', baseURL: 'https://replay.invalid/v1', fetch });
}

function askModel(client: OpenAI, ticket: string, signal?: AbortSignal) {
  return client.chat.completions.create(
    { model: 'fake-model', messages: [{ role: 'user', content: ticket }] },
    { signal },
  );
}

/** A cassette that holds the one request of `RECORDED`, recorded from a fake server. */
async function recorded(): Promise<Cassette> {
  const cassette: Cassette = [];
  const server = fakeFetch(() => json(completion('billing')));
  await askModel(clientOn(recordingFetch(server, cassette)), RECORDED);
  return cassette;
}

describe('replayFetch with the openai client', () => {
  it('answers the request that the cassette holds', async () => {
    const reply = await askModel(clientOn(replayFetch(await recorded())), RECORDED);

    expect(reply.choices[0]?.message.content).toBe('billing');
  });

  it('makes the client throw an error with the status 404 for a request that it does not hold, and core knows it as infrastructure', async () => {
    const client = clientOn(replayFetch(await recorded(), { hint: HINT }));

    const error = await askModel(client, UNRECORDED).catch((thrown: unknown) => thrown);

    expect(error).toBeInstanceOf(OpenAI.NotFoundError);
    expect(error).toMatchObject({ status: 404 });
    expect((error as Error).message).toContain(HINT);
    expect(isInfrastructureError(error)).toBe(true);
  });

  it('ends a case in error, not in fail, when the task asks for a request that it does not hold', async () => {
    const client = clientOn(replayFetch(await recorded(), { hint: HINT }));
    const result = await runEval(
      defineEval({
        name: 'replay miss',
        dataset: {
          id: 'tickets',
          cases: [
            { id: 'recorded', input: RECORDED, expected: 'billing' },
            { id: 'unrecorded', input: UNRECORDED, expected: 'billing' },
          ],
        },
        task: async (ticket, { signal }) =>
          (await askModel(client, ticket, signal)).choices[0]?.message.content ?? '',
        scorers: [
          {
            name: 'category',
            version: '1',
            score: ({ output, evalCase }) => ({
              value: Number(output === evalCase.expected),
              pass: output === evalCase.expected,
            }),
          },
        ],
      }),
    );

    expect(result.cases.map(({ caseId, outcome }) => [caseId, outcome])).toEqual([
      ['recorded', 'pass'],
      ['unrecorded', 'error'],
    ]);
    expect(result.cases[1]).toMatchObject({ passes: 0, failures: 0, errors: 1 });
    expect(result.cases[1]?.reason).toContain('404');
    expect(result.summary.ok).toBe(false);
  });
});

describe('recordingFetch save failures with OpenAI retries', () => {
  for (const mode of ['record', 'auto'] as const) {
    for (const streaming of [false, true]) {
      for (const asynchronous of [false, true]) {
        it(`${mode}, stream=${streaming}, async save=${asynchronous}: fails closed`, async () => {
          const cause = new Error('local cassette write failed');
          let upstream = 0;
          let saves = 0;
          const fetch = recordingFetch(
            fakeFetch(() => {
              upstream++;
              return streaming
                ? new Response('data: {"id":"local","choices":[]}\n\n', {
                    headers: { 'content-type': 'text/event-stream' },
                  })
                : json(completion('billing'));
            }),
            [],
            {
              mode,
              save: () => {
                saves++;
                if (asynchronous) return Promise.reject(cause);
                throw cause;
              },
            },
          );
          const client = new OpenAI({
            apiKey: 'unused',
            baseURL: 'https://replay.invalid/v1',
            maxRetries: 2,
            fetch,
          });
          const failure = await (async () => {
            const reply = await client.chat.completions.create({
              model: 'fake-model',
              messages: [{ role: 'user', content: RECORDED }],
              stream: streaming,
            });
            if (streaming && Symbol.asyncIterator in reply) {
              for await (const _ of reply) {
                // Read through EOF, where the recorder must expose the save failure.
              }
            }
          })().catch((error: unknown) => error);
          expect(failure).toBeDefined();
          expect(upstream).toBe(1);
          expect(saves).toBe(1);
          const retained = await fetch('https://replay.invalid/different').catch(
            (error: unknown) => error,
          );
          expect(isInfrastructureError(retained)).toBe(true);
          expect(retained).toHaveProperty('cause', cause);
          await expect(fetch('https://replay.invalid/v1')).rejects.toBe(retained);
          expect(upstream).toBe(1);
          expect(saves).toBe(1);
        });
      }
    }
  }
});
