// Records the local server through the OpenAI client, then replays.
// No hosted model and no API key. Replay does not call the server.
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { defineEval, isInfrastructureError, runEval } from '@trialkit/core';
import { isPlainObject } from '@trialkit/core/util';
import type { Cassette, CassetteEntry } from '@trialkit/replay';
import { readCassette, writeCassette } from '@trialkit/replay/node';
import OpenAI from 'openai';
import { describe, expect, it, vi } from 'vitest';
import { type Backend, NO_FURTHER_REPLY, startBackend } from './src/backend.ts';
import {
  CYCLE_PROMPT,
  CYCLE_REPLIES,
  MISSING_PROMPT,
  MODEL,
  modelName,
  OTHER_PROMPT,
  OTHER_REPLIES,
  userPrompt,
} from './src/replies.ts';
import {
  API_KEY,
  ask,
  BASE_URL,
  CASSETTE,
  HINT,
  openRecording,
  recordCalls,
  replayClient,
} from './src/session.ts';

const CHAT_URL = `${BASE_URL}/chat/completions`;

async function withBackend<T>(run: (backend: Backend) => Promise<T>): Promise<T> {
  const backend = await startBackend();
  try {
    return await run(backend);
  } finally {
    await backend.close();
  }
}

function texts(cassette: Cassette, prompt: string): string[] {
  const entry = cassette.find((item) => userPrompt(item.request.body) === prompt);
  if (entry === undefined) throw new Error(`The cassette has no entry for ${prompt}.`);
  return entry.responses.map((response) => assistantText(response, prompt));
}

function assistantText(response: CassetteEntry['responses'][number], prompt: string): string {
  if (!('body' in response)) throw new Error(`The reply for ${prompt} is not JSON.`);
  const text = assistantContent(response.body);
  if (text === undefined) throw new Error(`The reply for ${prompt} has no assistant content.`);
  return text;
}

function assistantContent(body: unknown): string | undefined {
  if (!isPlainObject(body)) return undefined;
  const { choices } = body;
  if (!Array.isArray(choices)) return undefined;
  const choice = choices[0];
  if (!isPlainObject(choice)) return undefined;
  const { message } = choice;
  if (!isPlainObject(message)) return undefined;
  const { content } = message;
  return typeof content === 'string' ? content : undefined;
}

describe('replay', () => {
  it('stores the SDK request at the placeholder URL and the replies in call order', async () => {
    const cassette = await withBackend((backend) => recordCalls(backend.origin));

    expect(cassette.map((entry) => userPrompt(entry.request.body))).toEqual([
      CYCLE_PROMPT,
      OTHER_PROMPT,
    ]);
    for (const entry of cassette) {
      expect(entry.request.method).toBe('POST');
      expect(entry.request.url).toBe(CHAT_URL);
      expect(entry.request.headers).toBeUndefined();
      expect(modelName(entry.request.body)).toBe(MODEL);
      for (const response of entry.responses) expect(response.status).toBe(200);
    }
    expect(texts(cassette, CYCLE_PROMPT)).toEqual([...CYCLE_REPLIES]);
    expect(texts(cassette, OTHER_PROMPT)).toEqual([...OTHER_REPLIES]);
    const saved = JSON.stringify(cassette);
    expect(saved).not.toContain(API_KEY);
    expect(saved).not.toContain('127.0.0.1');
  });

  it('replays replies in order, then answers a used-up prompt with a 404, and does not call the server', async () => {
    await withBackend(async (backend) => {
      const cassette = await recordCalls(backend.origin);
      expect(backend.requests).toBe(4);
      const client = replayClient(cassette);

      const cycle = [await ask(client, CYCLE_PROMPT), await ask(client, CYCLE_PROMPT)];
      const other = [await ask(client, OTHER_PROMPT), await ask(client, OTHER_PROMPT)];
      const usedUp = await ask(client, CYCLE_PROMPT).catch((thrown: unknown) => thrown);

      expect(cycle).toEqual([...CYCLE_REPLIES]);
      expect(other).toEqual([...OTHER_REPLIES]);
      expect(usedUp).toBeInstanceOf(OpenAI.NotFoundError);
      expect(usedUp).toMatchObject({ status: 404 });
      const message = usedUp instanceof Error ? usedUp.message : '';
      expect(message).toContain('used up');
      expect(message).toContain(HINT);
      expect(isInfrastructureError(usedUp)).toBe(true);
      expect(backend.requests).toBe(4);
    });
  });

  it('counts the calls of each replayFetch on its own', async () => {
    const cassette = await withBackend((backend) => recordCalls(backend.origin));
    const started = replayClient(cassette);
    await ask(started, CYCLE_PROMPT);
    await ask(started, CYCLE_PROMPT);

    await expect(ask(replayClient(cassette), CYCLE_PROMPT)).resolves.toBe(CYCLE_REPLIES[0]);
    await expect(ask(started, CYCLE_PROMPT)).rejects.toBeInstanceOf(OpenAI.NotFoundError);
  });

  it('returns a 404 from the cassette when the prompt was not recorded', async () => {
    await withBackend(async (backend) => {
      const client = replayClient(await recordCalls(backend.origin));
      const recordedRequests = backend.requests;
      const error = await ask(client, MISSING_PROMPT).catch((thrown: unknown) => thrown);

      expect(error).toBeInstanceOf(OpenAI.NotFoundError);
      expect(error).toMatchObject({ status: 404 });
      const message = error instanceof Error ? error.message : '';
      expect(message).toContain(`No recording matches POST ${CHAT_URL}`);
      expect(message).toContain(MISSING_PROMPT);
      expect(message).toContain('2 recordings');
      expect(message).toContain(HINT);
      expect(message).not.toContain(NO_FURTHER_REPLY);
      expect(isInfrastructureError(error)).toBe(true);
      expect(backend.requests).toBe(recordedRequests);
    });
  });

  it('ends a missing prompt as error, not as fail', async () => {
    const client = replayClient(await withBackend((backend) => recordCalls(backend.origin)));
    const result = await runEval(
      defineEval({
        name: 'replay-http',
        dataset: {
          id: 'prompts',
          cases: [
            { id: 'recorded', input: CYCLE_PROMPT, expected: CYCLE_REPLIES[0] },
            { id: 'missing', input: MISSING_PROMPT, expected: CYCLE_REPLIES[0] },
          ],
        },
        task: (prompt, { signal }) => ask(client, prompt, signal),
        scorers: [
          {
            name: 'answer',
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
      ['missing', 'error'],
    ]);
    expect(result.cases[1]).toMatchObject({ passes: 0, failures: 0, errors: 1 });
    expect(result.cases[1]?.reason).toContain('404');
    expect(result.cases[1]?.reason).toContain(HINT);
    expect(result.summary.ok).toBe(false);
  });

  it('does not record the HTTP error after the scripted replies', async () => {
    await withBackend(async (backend) => {
      const { client, cassette, close } = openRecording(backend.origin);
      await ask(client, CYCLE_PROMPT);
      await ask(client, CYCLE_PROMPT);
      const error = await ask(client, CYCLE_PROMPT).catch((thrown: unknown) => thrown);
      await close();

      expect(error).toBeInstanceOf(OpenAI.NotFoundError);
      expect(error).toMatchObject({ status: 404 });
      expect((error as Error).message).toContain(NO_FURTHER_REPLY);
      expect((error as Error).message).not.toContain('No recording matches');
      expect(texts(cassette, CYCLE_PROMPT)).toEqual([...CYCLE_REPLIES]);
      expect(cassette).toHaveLength(1);
      expect(backend.requests).toBe(3);
    });
  });

  it('reports a last-save failure before the recording script can succeed', async () => {
    const cause = new Error('disk is full');
    await withBackend(async (backend) => {
      let saves = 0;
      await expect(
        recordCalls(backend.origin, () => {
          if (++saves === 4) throw cause;
        }),
      ).rejects.toThrow(/cannot save cassette.*Error: disk is full/);
      expect(saves).toBe(4);
      expect(backend.requests).toBe(4);
    });
  });

  it.each([false, true])('finalizes saves after SDK error (save fails=%s)', async (fails) => {
    const started = Promise.withResolvers<void>();
    const save = Promise.withResolvers<void>();
    const error = new Error('disk is full');
    const fetch = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(Response.json({ choices: [{ message: { content: 'ok' } }] }))
      .mockResolvedValueOnce(Response.json({ error: { message: 'stop' } }, { status: 400 }));
    const recording = recordCalls('http://127.0.0.1:0', () => {
      started.resolve();
      return save.promise;
    }).catch((cause: unknown) => cause);
    try {
      await started.promise;
      expect(await Promise.race([recording, nextTurn('saving')])).toBe('saving');
    } finally {
      if (fails) save.reject(error);
      else save.resolve();
      await recording;
      const calls = fetch.mock.calls.length;
      fetch.mockRestore();
      expect(calls).toBe(2);
    }
    const result = await recording;
    if (fails) {
      expect(result).toMatchObject({
        cause: { status: 400 },
        errors: [{ status: 400 }, { message: expect.stringContaining('disk is full') }],
      });
    } else {
      expect(result).toMatchObject({ status: 400 });
    }
  });

  it('reloads a cassette file and replays it after the server has closed', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'trialkit-replay-'));
    try {
      const path = join(dir, 'chat.json');
      const cassette = await withBackend((backend) =>
        recordCalls(backend.origin, (recorded) => {
          writeCassette(path, recorded);
        }),
      );
      const loaded = readCassette(path);
      expect(loaded).toEqual(cassette);
      const client = replayClient(loaded);
      await expect(ask(client, CYCLE_PROMPT)).resolves.toBe(CYCLE_REPLIES[0]);
      await expect(ask(client, OTHER_PROMPT)).resolves.toBe(OTHER_REPLIES[0]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  // `pnpm replay` reads this file. A change of a prompt, a reply, the model field or the client
  // makes the local server record another cassette: record again with `pnpm record`.
  it('has a committed cassette that is what the local server records now', async () => {
    const recorded = await withBackend((backend) => recordCalls(backend.origin));

    expect(readCassette(CASSETTE)).toEqual(recorded);
  });
});
