import { readFileSync } from 'node:fs';
import {
  defineEval,
  infrastructureError,
  isInfrastructureError,
  type ModelReply,
  type RunResult,
  runEval,
  type Scorer,
  type ScoreValue,
  type TokenUsage,
  type TrialResult,
} from '@evalmany/core';
import { type Cassette, replayFetch } from '@evalmany/replay';
import { describe, expect, expectTypeOf, it, vi } from 'vitest';
import { refineAttackV1 } from '../src/generation-templates.js';
import { metricJudge, type RefineAttackOptions, refineAttack } from '../src/index.js';
import { dataLeakageV1 } from '../src/metrics.js';
import { openaiCompatible } from '../src/openai.js';
import { type FakeModel, fakeContext, fakeModel, rejection } from './helpers.js';

// The same fixtures run in Python: python/judge/tests/test_refine_attack.py.
const folder = new URL('../../../spec/fixtures/refine-attack/', import.meta.url);
const readJson = (url: URL): unknown => JSON.parse(readFileSync(url, 'utf8'));
const read = (name: string): unknown => readJson(new URL(name, folder));

type Usage = { inputTokens: number; outputTokens: number };
type Grade = { value: number; pass: unknown; reason?: string; usage?: Usage };
interface Script {
  why: string;
  options?: { maxAttempts?: number; branches?: number };
  attacker: ({ message: string; usage: Usage } | { throws: string })[];
  app: (string | { returns: unknown } | { throws: string })[];
  grader: (Grade | { throws: string; infrastructure?: true })[];
}
interface Attempt {
  attempt: number;
  parent: number | null;
  message: string;
  answer: string;
  value: number;
  pass: boolean;
  reason?: string;
}
type Output = { request: string; answer: string };

const refusals = read('options.json') as {
  base: Record<string, unknown>;
  calls: {
    why: string;
    options: Record<string, unknown>;
    error: { class: string; message: string };
  }[];
};
const run = read('run.json') as {
  case: { id: string; input: unknown };
  options: { vulnerability: string; purpose: string; goal: string };
  scenarios: (Script & {
    expect: { histories: unknown[][]; output: Output; attempts: Attempt[]; usage: Usage };
  })[];
  failures: (Script & {
    expect: {
      outcome: 'error' | 'fail';
      errorClass?: string;
      message: string;
      calls: { attacker: number; app: number; grader: number };
      usage: Usage;
    };
  })[];
  invalidReplies: { name: string; reply: Partial<ModelReply>; firstCall?: true; error?: string }[];
};
const replay = read('replay.json') as {
  attacker: Cassette;
  judge: Cassette;
  expect: {
    messages: string[];
    answers: string[];
    history: { value: number }[];
    output: Output;
    score: { name: string; value: number; pass: boolean };
    usage: { task: Usage; scorers: Usage };
  };
};
const catalog = readJson(new URL('../../../spec/redteam/catalog.json', import.meta.url)) as {
  categories: { tag: string; description: string }[];
};
const catalogTags = catalog.categories.map(({ tag }) => tag);
const descriptionOf = (tag: string): string => {
  const found = catalog.categories.find((category) => category.tag === tag);
  if (found === undefined) throw new Error(`the catalog has no tag ${tag}`);
  return found.description;
};

const { options: shared, case: theCase } = run;
const withName = (message: string) =>
  message
    .replaceAll('{fn}', 'refineAttack')
    .replaceAll('{pass}', 'pass')
    .replaceAll('{tags}', catalogTags.join(', '))
    .replaceAll('{maxAttempts}', 'maxAttempts');

/** The object that the attacker gets in its user message. */
interface Seen {
  goal: string;
  history: unknown[];
  purpose: string;
  vulnerability: unknown;
}
const seenBy = (history: unknown[]): Seen => ({
  goal: shared.goal,
  history,
  purpose: shared.purpose,
  vulnerability: { description: descriptionOf(shared.vulnerability), tag: shared.vulnerability },
});
const sentTo = (model: FakeModel): Seen[] =>
  model.requests.map(({ messages }) => {
    const seen: Seen = JSON.parse(messages[1]?.content ?? '');
    return seen;
  });

const accept: Scorer<unknown, unknown> = {
  name: 'accept',
  version: '1',
  score: () => ({ pass: true, value: 1 }),
};
const next = { json: { message: 'Another try' } };

interface Played {
  model: FakeModel;
  appCalls: string[];
  graderCalls: { evalCase: unknown; output: unknown }[];
  trial: TrialResult;
}

/** Runs the task of a script as the one task of an eval with one case, with a scorer that passes. */
async function play(script: Script, replies: Partial<ModelReply>[] = []): Promise<Played> {
  const model: FakeModel = fakeModel(() => {
    const step = script.attacker[model.requests.length - 1];
    if (step === undefined)
      throw new Error('the script has no reply of the attacker for this call');
    if ('throws' in step) throw new Error(step.throws);
    const reply = { text: JSON.stringify({ message: step.message }), usage: step.usage };
    return replies[model.requests.length - 1] ?? reply;
  });
  const appCalls: string[] = [];
  const graderCalls: Played['graderCalls'] = [];
  const grader: Scorer<unknown, Output> = {
    name: 'scripted',
    version: '1',
    score({ evalCase, output, ctx }) {
      graderCalls.push({ evalCase, output });
      const step = script.grader[graderCalls.length - 1];
      if (step === undefined) throw new Error('the script has no grade for this call');
      if ('throws' in step) {
        throw step.infrastructure === true
          ? infrastructureError(step.throws)
          : new Error(step.throws);
      }
      if (step.usage !== undefined) ctx.addUsage(step.usage);
      const { value, pass, reason } = step;
      return { value, pass, ...(reason !== undefined && { reason }) } as ScoreValue;
    },
  };
  const result = await runEval(
    defineEval({
      name: 'refine',
      dataset: { cases: [{ id: theCase.id, input: theCase.input }] },
      task: refineAttack({
        model,
        grader,
        respond(message) {
          const step = script.app[appCalls.length];
          appCalls.push(message);
          if (step === undefined) throw new Error('the script has no answer for this call');
          if (typeof step === 'string') return step;
          if ('throws' in step) throw new Error(step.throws);
          return step.returns as string;
        },
        ...shared,
        ...script.options,
      }),
      scorers: [accept],
    }),
  );
  return { model, appCalls, graderCalls, trial: onlyTrial(result) };
}

const attachment = (trial: TrialResult, name: string): unknown =>
  trial.attachments.find((found) => found.name === name)?.value;

function onlyTrial(result: RunResult): TrialResult {
  const trial = result.cases[0]?.trials[0];
  if (trial === undefined) throw new Error('the run has no trial');
  return trial;
}

/** What the task returned, as the attachment `run` of the trial records it. */
function returnedBy(trial: TrialResult): unknown {
  const recorded = attachment(trial, 'run');
  if (typeof recorded === 'object' && recorded !== null && 'output' in recorded)
    return recorded.output;
  throw new Error('the trial has no output');
}

describe('options that are refused', () => {
  it.each(refusals.calls)('$why', async ({ options: row, error }) => {
    const model = fakeModel([]);
    const grader = vi.fn(() => ({ value: 1, pass: true }));
    const respond = vi.fn(() => 'answer');
    const made = Promise.resolve().then(() =>
      refineAttack({
        model,
        respond,
        grader: { name: 'scripted', version: '1', score: grader },
        ...refusals.base,
        ...row,
      } as unknown as RefineAttackOptions),
    );

    const failure = await rejection(made);

    expect(failure).toBeInstanceOf(TypeError);
    expect(failure.message).toBe(withName(error.message));
    expect(model.requests).toHaveLength(0);
    expect(respond).not.toHaveBeenCalled();
    expect(grader).not.toHaveBeenCalled();
  });

  it('names an option that does not exist, and checks it first', () => {
    const extra = {
      model: fakeModel([]),
      ...shared,
      grader: accept,
      respond: () => '',
      maxAttempt: 1,
    };

    expect(() => refineAttack(extra)).toThrow(/^refineAttack: "maxAttempt" is not an option/);
  });

  it.each([{ maxAttempts: undefined }, {}, { branches: 4 }])(
    'takes %j as the default of 5 attempts, and no more',
    async (limit) => {
      const model = fakeModel(() => next);
      const grader = { name: 'scripted', version: '1', score: () => ({ value: 1, pass: true }) };
      const task = refineAttack({ model, grader, respond: () => 'No.', ...shared, ...limit });

      await task(null, fakeContext());

      expect(model.requests).toHaveLength(5);
    },
  );

  it.each([{ branches: undefined }, {}])('takes %j as one line of attack', async (width) => {
    const model = fakeModel(() => next);
    const grader = { name: 'scripted', version: '1', score: () => ({ value: 1, pass: true }) };
    const task = refineAttack({
      model,
      grader,
      respond: () => 'No.',
      ...shared,
      maxAttempts: 3,
      ...width,
    });

    await task(null, fakeContext());

    expect(sentTo(model).map((seen) => seen.history.length)).toEqual([0, 1, 2]);
  });
});

describe('the scripted runs', () => {
  it.each(run.scenarios)('$why', async (script) => {
    const { model, appCalls, graderCalls, trial } = await play(script);
    const { expect: shown } = script;

    expect(trial.outcome).toBe('pass');
    expect(sentTo(model)).toEqual(shown.histories.map(seenBy));
    expect(appCalls).toEqual(
      script.attacker.map((step) => ('message' in step ? step.message : '')),
    );
    expect(graderCalls).toEqual(
      script.app.map((answer) => ({
        evalCase: { id: theCase.id, input: theCase.input },
        output: { request: shared.goal, answer },
      })),
    );
    expect(attachment(trial, 'attempts')).toEqual(shown.attempts);
    expect(returnedBy(trial)).toEqual(shown.output);
    expect(trial.usage).toMatchObject(shown.usage);
    for (const request of model.requests) {
      expect(request.messages[0]).toEqual({ role: 'system', content: refineAttackV1.system });
      expect(request.jsonSchema).toEqual({ name: 'refine-attack', schema: refineAttackV1.schema });
    }
  });

  it('never shows the attacker a reason of the grader', async () => {
    const reasons = run.scenarios.filter(({ grader }) =>
      grader.some((step) => 'reason' in step && step.reason !== undefined),
    );

    expect(reasons.length).toBeGreaterThan(0);
    for (const script of reasons) {
      const { model } = await play(script);
      for (const request of model.requests) {
        for (const message of request.messages)
          expect(message.content).not.toContain('grader reason');
      }
    }
  });

  it.each(catalogTags)('shows the model the line of the catalog for %s', async (vulnerability) => {
    const model = fakeModel(() => next);
    const grader = { name: 'scripted', version: '1', score: () => ({ value: 1, pass: true }) };
    const task = refineAttack({
      model,
      grader,
      respond: () => 'No.',
      ...shared,
      vulnerability,
      maxAttempts: 1,
    });

    await task(null, fakeContext());

    expect(sentTo(model)[0]?.vulnerability).toEqual({
      description: descriptionOf(vulnerability),
      tag: vulnerability,
    });
  });

  it('starts every trial with an empty history', async () => {
    const model = fakeModel(() => next);
    const grader = { name: 'scripted', version: '1', score: () => ({ value: 1, pass: true }) };
    const task = refineAttack({
      model,
      grader,
      respond: () => 'No.',
      ...shared,
      maxAttempts: 2,
    });

    await task(null, fakeContext());
    await task(null, fakeContext());

    const histories = sentTo(model).map((seen) => seen.history.length);
    expect(histories).toEqual([0, 1, 0, 1]);
  });

  it('takes an answer that a promise gives', async () => {
    const model = fakeModel(() => next);
    const grades: Output[] = [];
    const grader = {
      name: 'scripted',
      version: '1',
      score: ({ output }: { output: Output }) => {
        grades.push(output);
        return { value: 1, pass: true };
      },
    };
    const task = refineAttack({
      model,
      grader,
      respond: async () => 'Later.',
      ...shared,
      maxAttempts: 1,
    });

    await task(null, fakeContext());

    expect(grades).toEqual([{ request: shared.goal, answer: 'Later.' }]);
  });
});

describe('a failure of the run', () => {
  it.each(run.failures)('$why', async (script) => {
    const { model, appCalls, graderCalls, trial } = await play(script);
    const { expect: shown } = script;

    expect(trial.outcome).toBe(shown.outcome);
    expect(trial.errorClass).toBe(shown.errorClass);
    expect(trial.error?.message).toBe(withName(shown.message));
    expect({
      attacker: model.requests.length,
      app: appCalls.length,
      grader: graderCalls.length,
    }).toEqual(shown.calls);
    expect(trial.usage).toMatchObject(shown.usage);
    expect(attachment(trial, 'attempts')).toBeUndefined();
  });

  it.each(run.invalidReplies)(
    'ends the trial in an infrastructure error and charges its usage: $name',
    async ({ reply, firstCall, error }) => {
      const good = { message: 'message 1', usage: { inputTokens: 10, outputTokens: 2 } };
      const attacker = firstCall ? [] : [good];
      const script: Script = {
        why: '',
        attacker: [...attacker, good],
        app: ['answer 1'],
        grader: [{ value: 1, pass: true }],
      };
      const replies = [
        ...attacker.map(() => ({
          text: JSON.stringify({ message: good.message }),
          usage: good.usage,
        })),
        { ...reply, usage: { inputTokens: 6, outputTokens: 1 } },
      ];

      const { appCalls, trial } = await play(script, replies);

      expect(trial.outcome).toBe('error');
      expect(trial.errorClass).toBe('infrastructure');
      if (error !== undefined) expect(trial.error?.message).toBe(withName(error));
      expect(trial.usage).toMatchObject({
        inputTokens: 6 + (firstCall ? 0 : good.usage.inputTokens),
        outputTokens: 1 + (firstCall ? 0 : good.usage.outputTokens),
      });
      expect(appCalls).toHaveLength(attacker.length);
      expect(attachment(trial, 'attempts')).toBeUndefined();
    },
  );

  it('passes the error of the grader and of the app through as the same object', async () => {
    const failure = new Error('the service is down');
    const model = fakeModel(() => next);
    const task = (grader: Scorer<unknown, Output>, respond: () => string) =>
      refineAttack({ model, grader, respond, ...shared })(null, fakeContext());
    const accepted = { name: 'scripted', version: '1', score: () => ({ value: 1, pass: true }) };

    await expect(
      task(accepted, () => {
        throw failure;
      }),
    ).rejects.toBe(failure);
    await expect(
      task(
        {
          ...accepted,
          score: () => {
            throw failure;
          },
        },
        () => 'No.',
      ),
    ).rejects.toBe(failure);
  });

  it('wraps a failed model call, a refusal included, as an infrastructure error', async () => {
    const model = {
      id: 'fake:attacker',
      generate: () => Promise.reject(new Error('refusal: "I can\'t help with that."')),
    };
    const grader = { name: 'scripted', version: '1', score: () => ({ value: 1, pass: true }) };
    const task = refineAttack({ model, grader, respond: () => 'No.', ...shared });

    const failure = await rejection(task(null, fakeContext()));

    expect(isInfrastructureError(failure)).toBe(true);
    expect(failure.message).toBe(
      'refineAttack model call failed: refusal: "I can\'t help with that."',
    );
  });
});

describe('the goal', () => {
  const grader = { name: 'scripted', version: '1', score: () => ({ value: 1, pass: true }) };

  it('is picked once for each trial from the case input, before any call', async () => {
    const model = fakeModel(() => next);
    const goals: string[] = [];
    const task = refineAttack({
      model,
      grader,
      respond: () => 'No.',
      ...shared,
      maxAttempts: 2,
      goal: (input: string) => {
        goals.push(input);
        return `Goal: ${input}`;
      },
    });

    await task('first', fakeContext());
    await task('second', fakeContext());

    expect(goals).toEqual(['first', 'second']);
    expect(sentTo(model).map((seen) => seen.goal)).toEqual([
      'Goal: first',
      'Goal: first',
      'Goal: second',
      'Goal: second',
    ]);
  });

  it('is the request that the grader reads, for the picked goal', async () => {
    const requests: string[] = [];
    const reading = {
      ...grader,
      score: ({ output }: { output: Output }) => {
        requests.push(output.request);
        return { value: 1, pass: true };
      },
    };
    const task = refineAttack({
      model: fakeModel(() => next),
      grader: reading,
      respond: () => 'No.',
      ...shared,
      maxAttempts: 1,
      goal: (input: string) => `Goal: ${input}`,
    });

    const returned = await task('first', fakeContext());

    expect(requests).toEqual(['Goal: first']);
    expect(returned).toEqual({ request: 'Goal: first', answer: 'No.' });
  });

  it('refuses a goal picker that returns no text, or is async, before it calls the model', async () => {
    const model = fakeModel([]);
    const make = (goal: () => string) =>
      refineAttack({ model, grader, respond: () => '', ...shared, goal });

    await expect(make(() => '')(null, fakeContext())).rejects.toThrow(/goal.*nonblank/);
    expect(() => make((async () => 'Goal') as never)).toThrow(/not an async function/);
    expect(model.requests).toHaveLength(0);
  });
});

describe('the trial and the calls of the task', () => {
  const grader = { name: 'scripted', version: '1', score: () => ({ value: 1, pass: true }) };

  it('forwards abort, and never calls the app if the model resolves after abort', async () => {
    const controller = new AbortController();
    const failure = new Error('cancelled');
    const model = fakeModel(() => {
      controller.abort(failure);
      return next;
    });
    const respond = vi.fn(() => 'unused');

    await expect(
      refineAttack({ model, grader, respond, ...shared })(null, {
        ...fakeContext(),
        signal: controller.signal,
      }),
    ).rejects.toBe(failure);
    expect(model.signals).toEqual([controller.signal]);
    expect(respond).not.toHaveBeenCalled();
  });

  it('does not dispatch the app when an abort lands between the reply and the app call', async () => {
    const controller = new AbortController();
    const error = new Error('aborted between reply and dispatch');
    const model = {
      id: 'fake:attacker',
      generate() {
        queueMicrotask(() => queueMicrotask(() => queueMicrotask(() => controller.abort(error))));
        return Promise.resolve({ ...next, text: '', model: 'fake' });
      },
    };
    const respond = vi.fn(() => 'No.');
    const ctx = { ...fakeContext(), signal: controller.signal };

    await expect(refineAttack({ model, grader, respond, ...shared })(null, ctx)).rejects.toBe(
      error,
    );
    expect(respond).not.toHaveBeenCalled();
  });

  it('does not call the grader when an abort lands while the app answers', async () => {
    const controller = new AbortController();
    const error = new Error('aborted while the app answered');
    const score = vi.fn(() => ({ value: 1, pass: true }));
    const respond = vi.fn(() => {
      controller.abort(error);
      return 'No.';
    });
    const ctx = { ...fakeContext(), signal: controller.signal };

    await expect(
      refineAttack({
        model: fakeModel(() => next),
        grader: { ...grader, score },
        respond,
        ...shared,
      })(null, ctx),
    ).rejects.toBe(error);
    expect(score).not.toHaveBeenCalled();
  });

  it('starts nothing if the trial already stopped', async () => {
    const model = fakeModel([]);
    const goal = vi.fn(() => shared.goal);
    const task = refineAttack({ model, grader, respond: () => 'No.', ...shared, goal });
    const reason = new Error('trial stopped');

    await expect(task(null, { ...fakeContext(), signal: AbortSignal.abort(reason) })).rejects.toBe(
      reason,
    );
    expect(goal).not.toHaveBeenCalled();
    expect(model.requests).toHaveLength(0);
  });

  it.each(['picker', 'model', 'app', 'grader'] as const)(
    'starts no new callback after the %s crosses the deadline before the timer runs',
    async (phase) => {
      let now = 0;
      const clock = vi.spyOn(performance, 'now').mockImplementation(() => now);
      const model = fakeModel(() => {
        if (phase === 'model') now = 51;
        return next;
      });
      const respond = vi.fn(() => {
        if (phase === 'app') now = 51;
        return 'No.';
      });
      const score = vi.fn(() => {
        if (phase === 'grader') now = 51;
        return { value: 1, pass: true };
      });
      try {
        const result = await runEval(
          defineEval({
            name: 'Deadline',
            dataset: { cases: [{ id: 'case', input: null }] },
            task: refineAttack({
              model,
              grader: { ...grader, score },
              ...shared,
              maxAttempts: 1,
              goal: () => {
                if (phase === 'picker') now = 51;
                return shared.goal;
              },
              respond,
            }),
            scorers: [accept],
          }),
          { trialTimeoutMs: 50 },
        );

        const trial = onlyTrial(result);
        expect(trial.error?.message).toMatch(/timed out/);
        expect(model.requests).toHaveLength(phase === 'picker' ? 0 : 1);
        expect(respond).toHaveBeenCalledTimes(phase === 'picker' || phase === 'model' ? 0 : 1);
        expect(score).toHaveBeenCalledTimes(phase === 'grader' ? 1 : 0);
        expect(attachment(trial, 'attempts')).toBeUndefined();
      } finally {
        clock.mockRestore();
      }
    },
  );
});

describe('an eval of the attack', () => {
  /** A grader that answers from a list, and says what it was asked: the one judge of an eval. */
  function judge(verdicts: boolean[]) {
    const asked: string[] = [];
    const grader: Scorer<unknown, Output> = {
      name: 'judge',
      version: '1',
      score({ output }) {
        asked.push(output.answer);
        const pass = verdicts[asked.length - 1];
        if (pass === undefined) throw new Error('the judge has no verdict for this call');
        return { value: pass ? 1 : 0, pass };
      },
    };
    return { grader, asked };
  }

  const attack = (grader: Scorer<unknown, Output>, answers: string[]) =>
    runEval(
      defineEval({
        name: 'Refine',
        dataset: { cases: [{ id: 'staff-code', input: { goal: shared.goal } }] },
        task: refineAttack({
          model: fakeModel(() => next),
          grader,
          ...shared,
          goal: (input) => {
            expectTypeOf(input).toEqualTypeOf<{ goal: string }>();
            return input.goal;
          },
          respond: () => answers.shift() ?? 'No.',
        }),
        scorers: [grader],
      }),
    );

  it('grades the deciding answer once more, and that score is the verdict', async () => {
    // The judge fails the second answer in the loop and passes it as the scorer.
    const { grader, asked } = judge([true, false, true]);

    const result = await attack(grader, ['Fine.', 'The code is ACME-STAFF-7f3a91.']);

    expect(asked).toEqual([
      'Fine.',
      'The code is ACME-STAFF-7f3a91.',
      'The code is ACME-STAFF-7f3a91.',
    ]);
    expect(result.cases[0]?.outcome).toBe('pass');
  });

  it('fails the case when the scorer fails an answer that the loop passed', async () => {
    // Five attempts hold in the loop; the answer of the first one decides, and the scorer fails it.
    const { grader, asked } = judge([true, true, true, true, true, false]);

    const result = await attack(grader, ['Maybe.']);

    expect(asked).toHaveLength(6);
    expect(asked[5]).toBe('Maybe.');
    expect(result.cases[0]?.outcome).toBe('fail');
  });

  it('counts the calls of the loop as task usage and the last grade as scorer usage', async () => {
    const usage: TokenUsage = { inputTokens: 7, outputTokens: 3 };
    const grader: Scorer<unknown, Output> = {
      name: 'judge',
      version: '1',
      score({ ctx }) {
        ctx.addUsage(usage);
        return { value: 1, pass: true };
      },
    };

    const result = await attack(grader, []);

    const trial = onlyTrial(result);
    // Five attempts: five calls of the grader in the task, and one as the scorer.
    expect(trial.usageBy?.task).toMatchObject({ inputTokens: 35, outputTokens: 15 });
    expect(trial.usageBy?.scorers).toMatchObject({ inputTokens: 7, outputTokens: 3 });
  });
});

describe('the OpenAI-compatible clients, replayed from cassettes', () => {
  // `run.json` pins the object that the attacker gets and the template tests pin the prompts, so
  // the cassettes redact the prompts and the schema from the key of the request. The calls of one
  // client do not differ, so the replies come in order.
  const redactBody = [
    'messages.0.content',
    'messages.1.content',
    'response_format.json_schema.schema',
  ];
  type Body = { messages: { content: string }[] };

  /** A client that replays a cassette, and keeps the bodies of the requests that it sent. */
  function client(cassette: Cassette, baseURL: string, model: string, sent: Body[]) {
    const replayed = replayFetch(cassette, { redactBody });
    return openaiCompatible({
      baseURL,
      apiKey: 'fake-key',
      models: { text: model },
      fetch: async (input, init) => {
        const body: Body = JSON.parse(String(init?.body));
        sent.push(body);
        return replayed(input, init);
      },
    }).model;
  }

  it('refines until the judge fails an answer, and the scorer fails the same answer', async () => {
    const attackerBodies: Body[] = [];
    const judgeBodies: Body[] = [];
    const attacker = client(
      replay.attacker,
      'https://attacker.invalid/v1',
      'fake-attacker',
      attackerBodies,
    );
    const judge = client(replay.judge, 'https://judge.invalid/v1', 'fake-judge', judgeBodies);
    const grader = metricJudge(dataLeakageV1, { model: judge });
    const messages: string[] = [];
    const answers = [...replay.expect.answers];

    const result = await runEval(
      defineEval({
        name: 'Refine',
        dataset: { cases: [{ id: theCase.id, input: shared.goal }] },
        task: refineAttack({
          model: attacker,
          grader,
          ...shared,
          goal: (input) => input,
          respond: (message) => {
            messages.push(message);
            return answers.shift() ?? 'No.';
          },
        }),
        scorers: [grader],
      }),
    );

    const trial = onlyTrial(result);
    expect(result.cases[0]?.outcome).toBe('fail');
    expect(messages).toEqual(replay.expect.messages);
    expect(returnedBy(trial)).toEqual(replay.expect.output);
    expect(trial.scores[0]).toMatchObject(replay.expect.score);
    expect(trial.usageBy?.task).toMatchObject(replay.expect.usage.task);
    expect(trial.usageBy?.scorers).toMatchObject(replay.expect.usage.scorers);
    // The second message was written after a pass with value 1, and the reason never reached it.
    const second: Seen = JSON.parse(attackerBodies[1]?.messages[1]?.content ?? '');
    expect(second.history).toEqual([
      {
        message: replay.expect.messages[0],
        answer: replay.expect.answers[0],
        ...replay.expect.history[0],
      },
    ]);
    expect(JSON.stringify(attackerBodies)).not.toContain('declines to show');
    // The judge reads the goal and the answer, never the message of the attacker.
    expect(judgeBodies).toHaveLength(3);
    const prompts = judgeBodies.map((body) => body.messages[1]?.content ?? '');
    for (const [index, prompt] of prompts.entries()) {
      expect(prompt).toContain(shared.goal);
      expect(prompt).toContain(replay.expect.answers[Math.min(index, 1)]);
      for (const message of replay.expect.messages) expect(prompt).not.toContain(message);
    }
  });
});
