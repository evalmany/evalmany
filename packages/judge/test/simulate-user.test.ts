import { readFileSync } from 'node:fs';
import { setImmediate } from 'node:timers/promises';
import { runInNewContext } from 'node:vm';
import { defineEval, fromFunction, isInfrastructureError, runEval } from '@trialkit/core';
import { type Cassette, replayFetch } from '@trialkit/replay';
import { expect, expectTypeOf, it, vi } from 'vitest';
import {
  type Conversation,
  type ConversationTurn,
  conversationStepsJudge,
  simulateUser,
} from '../src/index.js';
import { openaiCompatible } from '../src/openai.js';
import { fakeContext, fakeModel, type Reply, rejection } from './helpers.js';

const fixture = JSON.parse(
  readFileSync(new URL('../../../spec/fixtures/simulate-user.json', import.meta.url), 'utf8'),
) as {
  persona: string;
  goal: string;
  exchanges: {
    reply: Reply;
    user: ConversationTurn;
    response: ConversationTurn | string;
    assistant: ConversationTurn;
  }[];
  done: Reply;
  invalidReplies: { name: string; reply: Reply; firstCall?: true }[];
};
const { persona, goal } = fixture;
const expectedTurns = fixture.exchanges.flatMap(({ user, assistant }) => [user, assistant]);
const nextUser = { json: { done: false, message: 'More questions' } };

it('runs as a task and scores the transcript without sending assistant metadata to the user model', async () => {
  const model = fakeModel([...fixture.exchanges.map(({ reply }) => reply), fixture.done]);
  const grader = fakeModel([{ json: { grade: 10, reason: 'States the return window.' } }]);
  const seen: Conversation[] = [];
  const definition = defineEval({
    name: 'Returns',
    dataset: { cases: [{ id: 'returns', input: { goal } }] },
    task: simulateUser({
      model,
      persona,
      goal: (input) => {
        expectTypeOf(input).toEqualTypeOf<{ goal: string }>();
        return input.goal;
      },
      async respond(chat) {
        const exchange = fixture.exchanges[seen.length];
        if (!exchange) throw new Error('unexpected call after done');
        seen.push(chat);
        return exchange.response;
      },
    }),
    scorers: [conversationStepsJudge({ model: grader, steps: ['State the return window.'] })],
  });
  const result = await runEval(definition);
  expect(result.cases[0]?.trials[0]?.scores[0]).toMatchObject({ pass: true, value: 1 });
  expect(seen.map(({ turns }) => turns)).toEqual([
    expectedTurns.slice(0, 1),
    expectedTurns.slice(0, 3),
  ]);
  const requests = model.requests.map(({ messages }) => JSON.parse(messages[1]?.content ?? ''));
  const dialogue = expectedTurns.map(({ role, content }) => ({ role, content }));
  expect(requests).toEqual([
    { persona, goal, dialogue: [] },
    { persona, goal, dialogue: dialogue.slice(0, 2) },
    { persona, goal, dialogue },
  ]);
  expect(
    JSON.parse(
      grader.userPrompt().split('<conversation>\n')[1]?.split('\n</conversation>')[0] ?? '',
    ).turns,
  ).toEqual(
    expectedTurns.map(({ id, role, content }, index) => ({ id, role, content, number: index + 1 })),
  );
});

it('gives respond a snapshot that it can change without changing the dialogue', async () => {
  const model = fakeModel([...fixture.exchanges.map(({ reply }) => reply), fixture.done]);
  let calls = 0;
  const task = simulateUser({
    model,
    persona,
    goal,
    respond(chat) {
      for (const turn of chat.turns) {
        turn.id = 'changed';
        turn.content = 'changed';
        turn.retrievedContexts?.push('changed');
      }
      const exchange = fixture.exchanges[calls++];
      if (!exchange) throw new Error('unexpected call after done');
      return exchange.response;
    },
  });
  const { turns } = await task(undefined, fakeContext());
  expect(turns).toEqual(expectedTurns);
  const dialogue = expectedTurns.map(({ role, content }) => ({ role, content }));
  expect(
    model.requests.map(({ messages }) => JSON.parse(messages[1]?.content ?? '').dialogue),
  ).toEqual([[], dialogue.slice(0, 2), dialogue]);
});

it.each([
  { maxTurns: undefined, exchanges: 5 },
  { maxTurns: 1, exchanges: 1 },
  { maxTurns: 20, exchanges: 20 },
])(
  'ends after $exchanges assistant responses without asking the model again',
  async ({ maxTurns, exchanges }) => {
    const contexts: string[] = [];
    const model = fakeModel(() => nextUser);
    const task = simulateUser({
      model,
      persona: (input: string) => {
        contexts.push(input);
        return input;
      },
      goal,
      maxTurns,
      respond: () => '',
    });
    for (const input of ['A shopper', 'A merchant']) {
      const { turns } = await task(input, fakeContext());
      expect(turns.map(({ content }) => content)).toEqual(
        Array.from({ length: exchanges }, () => ['More questions', '']).flat(),
      );
      expect(turns[0]?.id).toBe('user-1');
    }
    expect(contexts).toEqual(['A shopper', 'A merchant']);
    expect(model.requests).toHaveLength(exchanges * 2);
  },
);

it.each(fixture.invalidReplies)(
  'refuses $name as infrastructure and charges its usage',
  async ({ reply, firstCall }) => {
    if (typeof reply === 'string') throw new Error('fixture must use a reply object');
    const model = fakeModel([
      ...(firstCall ? [] : [nextUser]),
      { ...reply, usage: { inputTokens: 6, outputTokens: 1 } },
    ]);
    const respond = vi.fn(() => 'answer');
    const ctx = fakeContext();
    await expect(simulateUser({ model, persona, goal, respond })(null, ctx)).rejects.toSatisfy(
      isInfrastructureError,
    );
    expect(ctx.usage).toEqual([{ inputTokens: 6, outputTokens: 1 }]);
    expect(respond).toHaveBeenCalledTimes(firstCall ? 0 : 1);
  },
);

it('charges a done reply to the task budget and skips the next case', async () => {
  const model = fakeModel([
    nextUser,
    { ...nextUser, json: { done: true, message: '' }, usage: { inputTokens: 6, outputTokens: 1 } },
  ]);
  const definition = defineEval({
    name: 'Budget',
    dataset: { cases: ['first', 'second'].map((id) => ({ id, input: null })) },
    task: simulateUser({ model, persona, goal, respond: () => 'answer' }),
    scorers: [
      conversationStepsJudge({
        model: fakeModel([{ json: { grade: 10, reason: 'ok' } }]),
        steps: ['Answer.'],
      }),
    ],
  });
  const result = await runEval(definition, { tokenBudget: 7 });
  expect(result.cases.map(({ outcome }) => outcome)).toEqual(['pass', 'skip']);
  expect(result.summary.stoppedBy).toBe('tokenBudget');
  expect(result.cases[0]?.trials[0]?.usage).toEqual({ inputTokens: 6, outputTokens: 1 });
});

it('keeps app errors and wraps user-model errors', async () => {
  const failure = new Error('the service is down');
  const model = fromFunction('fake:user', () => {
    throw failure;
  });
  const task = simulateUser({ model, persona, goal, respond: () => 'unused' });
  await expect(task(null, fakeContext())).rejects.toMatchObject({ cause: failure });
  await expect(task(null, fakeContext())).rejects.toSatisfy(isInfrastructureError);
  const respond = vi.fn(async () => {
    throw failure;
  });
  const user = fakeModel([nextUser]);
  await expect(
    simulateUser({ model: user, persona, goal, respond })(null, fakeContext()),
  ).rejects.toBe(failure);
  expect(user.requests).toHaveLength(1);
});

it.each([0, 21, 0.5, Number.NaN, Number.POSITIVE_INFINITY, '2', null])(
  'refuses maxTurns %s at creation',
  (maxTurns) => {
    const model = fakeModel([]);
    expect(() =>
      simulateUser({ model, persona, goal, maxTurns: maxTurns as number, respond: () => '' }),
    ).toThrow(/maxTurns.*integer from 1 to 20/);
  },
);

it('checks the fixed options and checks resolved text before calling the model', async () => {
  const model = fakeModel([]);
  const options = { model, persona, goal, respond: () => '' };
  expect(() => simulateUser({ ...options, persona: '\uFEFF' })).toThrow(/persona.*nonblank/);
  expect(() => simulateUser({ ...options, goal: '\ud800' })).toThrow(/goal.*surrogate/);
  expect(() => simulateUser({ ...options, respond: null as never })).toThrow(/respond/);
  const extra = { ...options, maxTurn: 1 };
  expect(() => simulateUser(extra)).toThrow(/maxTurn/);
  const task = simulateUser({ ...options, goal: () => '' });
  await expect(task(null, fakeContext())).rejects.toThrow(/goal.*nonblank/);
  expect(model.requests).toHaveLength(0);
});

it('refuses a model that is not a ModelClient, with the message of simulateAttacker', () => {
  const refused = () =>
    simulateUser({ model: 'openai:gpt' as never, persona, goal, respond: () => '' });

  expect(refused).toThrow(
    new TypeError(
      'simulateUser: model must be a ModelClient (an id and a generate function), got "openai:gpt"',
    ),
  );
});

it('rejects a non-assistant result before the next model call', async () => {
  const model = fakeModel([nextUser]);
  const task = simulateUser({
    model,
    persona,
    goal,
    respond: () => ({ id: 'id', role: 'user', content: 'text' }),
  });
  await expect(task(null, fakeContext())).rejects.toThrow(/respond.*assistant/);
  expect(model.requests).toHaveLength(1);
});

it('forwards abort and never calls the app if the model resolves after abort', async () => {
  const controller = new AbortController();
  const failure = new Error('cancelled');
  const model = fakeModel(() => {
    controller.abort(failure);
    return nextUser;
  });
  const respond = vi.fn(() => 'unused');
  await expect(
    simulateUser({ model, persona, goal, respond })(null, {
      ...fakeContext(),
      signal: controller.signal,
    }),
  ).rejects.toBe(failure);
  expect(model.signals).toEqual([controller.signal]);
  expect(respond).not.toHaveBeenCalled();
});

it('does not dispatch the app when an abort lands between the reply and the next exchange step', async () => {
  const controller = new AbortController();
  const error = new Error('aborted between reply and dispatch');
  const model = {
    id: 'fake:user',
    generate() {
      queueMicrotask(() => queueMicrotask(() => queueMicrotask(() => controller.abort(error))));
      return Promise.resolve({ ...nextUser, text: '', model: 'fake' });
    },
  };
  const respond = vi.fn(() => 'answer');
  const ctx = { ...fakeContext(), signal: controller.signal };
  await expect(simulateUser({ model, persona, goal, respond })(null, ctx)).rejects.toBe(error);
  expect(respond).not.toHaveBeenCalled();
});

it.each(['picker', 'model', 'app'] as const)(
  'starts no new callback after the %s crosses the deadline before the timer runs',
  async (phase) => {
    let now = 0;
    const clock = vi.spyOn(performance, 'now').mockImplementation(() => now);
    const model = fakeModel(() => {
      if (phase === 'model') now = 51;
      return nextUser;
    });
    const respond = vi.fn(() => {
      if (phase === 'app') now = 51;
      return 'answer';
    });
    const pickGoal = vi.fn(() => goal);
    try {
      const result = await runEval(
        defineEval({
          name: 'Deadline',
          dataset: { cases: [{ id: 'case', input: null }] },
          task: simulateUser({
            model,
            persona: () => {
              if (phase === 'picker') now = 51;
              return persona;
            },
            goal: pickGoal,
            respond,
          }),
          scorers: [{ name: 'accept', version: '1', score: () => ({ pass: true, value: 1 }) }],
        }),
        { trialTimeoutMs: 50 },
      );
      expect(result.cases[0]?.trials[0]?.error?.message).toMatch(/timed out/);
      expect(pickGoal).toHaveBeenCalledTimes(phase === 'picker' ? 0 : 1);
      expect(model.requests).toHaveLength(phase === 'picker' ? 0 : 1);
      expect(respond).toHaveBeenCalledTimes(phase === 'app' ? 1 : 0);
    } finally {
      clock.mockRestore();
    }
  },
);

it('does not start either picker if the trial already stopped', async () => {
  const model = fakeModel([]);
  const pickPersona = vi.fn(() => persona);
  const pickGoal = vi.fn(() => goal);
  const task = simulateUser({
    model,
    persona: pickPersona,
    goal: pickGoal,
    respond: () => 'answer',
  });
  const reason = new Error('trial stopped');
  await expect(task(null, { ...fakeContext(), signal: AbortSignal.abort(reason) })).rejects.toBe(
    reason,
  );
  expect(pickPersona).not.toHaveBeenCalled();
  expect(pickGoal).not.toHaveBeenCalled();
  expect(model.requests).toHaveLength(0);
});

it.each(['persona', 'goal'] as const)(
  'rejects asynchronous %s pickers and observes returned rejections',
  async (key) => {
    const model = fakeModel([]);
    const options = { model, persona, goal, respond: () => 'answer' };
    expect(() => simulateUser({ ...options, [key]: async () => persona })).toThrow(
      /not an async function/,
    );
    const rejected: Promise<never> = runInNewContext(
      'Promise.reject(new Error("picker rejected"))',
    );
    const readThen = vi.fn(() => Promise.prototype.then.bind(rejected));
    void Object.defineProperty(rejected, 'then', { get: readThen });
    const task = simulateUser({ ...options, [key]: () => rejected });
    const error = await rejection(task(null, fakeContext()));
    await setImmediate();
    expect(readThen).not.toHaveBeenCalled();
    expect(error.message).toMatch(/nonblank string/);
    expect(model.requests).toHaveLength(0);
  },
);

it.each([false, true])(
  'never reads or calls a returned thenable (aborted: %s)',
  async (aborted) => {
    const model = fakeModel([]);
    const controller = new AbortController();
    const start = vi.fn((_resolve: unknown, reject: (error: Error) => void) =>
      reject(new Error('lazy work started')),
    );
    const readThen = vi.fn(() => start);
    const task = simulateUser({
      model,
      persona: () => {
        if (aborted) controller.abort();
        return Object.defineProperty({}, 'then', { enumerable: true, get: readThen }) as never;
      },
      goal,
      respond: () => 'answer',
    });
    const error = await rejection(task(null, { ...fakeContext(), signal: controller.signal }));
    expect(readThen).not.toHaveBeenCalled();
    expect(start).not.toHaveBeenCalled();
    expect(error).toBeInstanceOf(TypeError);
    expect(error.message).toMatch(/persona.*nonblank string/);
    expect(model.requests).toHaveLength(0);
  },
);

it('runs a chat and charges both replies from a synthetic HTTP cassette', async () => {
  const cassette = JSON.parse(
    readFileSync(
      new URL('../../../spec/fixtures/simulate-user-replay.json', import.meta.url),
      'utf8',
    ),
  ) as Cassette;
  const { model } = openaiCompatible({
    baseURL: 'https://simulation.invalid/v1',
    apiKey: 'fake-key',
    models: { text: 'fake-user' },
    fetch: replayFetch(cassette),
  });
  const task = simulateUser({ model, persona, goal, respond: () => 'You have 30 days.' });
  const ctx = fakeContext();
  await expect(task(null, ctx)).resolves.toEqual({
    turns: [
      fixture.exchanges[0]?.user,
      { id: 'assistant-1', role: 'assistant', content: 'You have 30 days.' },
    ],
  });
  expect(ctx.usage).toEqual([
    { inputTokens: 9, outputTokens: 5 },
    { inputTokens: 16, outputTokens: 3 },
  ]);
});
