import {
  defineEval,
  type EvalCase,
  fromFunction,
  type ModelClient,
  type ModelReply,
  type ModelRequest,
  type Scorer,
  type ScoreValue,
  type TokenUsage,
  type TrialContext,
  type TrialPolicy,
} from '@trialkit/core';

/** A reply as a test writes it: the text alone, or some parts of a `ModelReply`. */
export type Reply = string | Partial<ModelReply>;

export interface FakeModel extends ModelClient {
  /** Every request, in call order. */
  requests: ModelRequest[];
  /** The signal of every call, in call order. */
  signals: (AbortSignal | undefined)[];
  /** The system prompt of the first request. */
  systemPrompt(): string;
  /** The user prompt of the first request. */
  userPrompt(): string;
}

/**
 * A model that answers from a script: the n-th reply for the n-th call, or whatever a function
 * returns for the request. It records the requests. No network.
 */
export function fakeModel(
  script: Reply[] | ((request: ModelRequest) => Reply | Promise<Reply>),
  id = 'fake:judge',
): FakeModel {
  const requests: ModelRequest[] = [];
  const signals: (AbortSignal | undefined)[] = [];
  const client = fromFunction(id, async (request, signal) => {
    requests.push(request);
    signals.push(signal);
    const reply = Array.isArray(script) ? script[requests.length - 1] : await script(request);
    if (reply === undefined) throw new Error('the fake model has no reply for this call');
    return typeof reply === 'string'
      ? { text: reply, model: 'fake-model-1' }
      : { text: '', model: 'fake-model-1', ...reply };
  });
  const message = (role: 'system' | 'user') => {
    const found = requests[0]?.messages.find((m) => m.role === role);
    if (!found) throw new Error(`the fake model got no ${role} message`);
    return found.content;
  };
  return Object.assign(client, {
    requests,
    signals,
    systemPrompt: () => message('system'),
    userPrompt: () => message('user'),
  });
}

/** The reply text of a rubric judge. */
export function verdictText(pass: boolean, reason = 'because'): string {
  return JSON.stringify({ reason, pass });
}

/** The reply text of a classifier judge. */
export function choiceText(label: string, reason = 'because'): string {
  return JSON.stringify({ reason, label });
}

/**
 * The id of the case that a request is about. The tests give each case the output `output <id>`
 * (see `evalOf`), and the judge puts the output into the user prompt.
 */
export function caseIn(request: ModelRequest, ids: readonly string[]): string {
  const user = request.messages.find((message) => message.role === 'user')?.content ?? '';
  const id = ids.find((candidate) => user.includes(`output ${candidate}`));
  if (id === undefined) throw new Error(`the user prompt has the output of none of ${ids}`);
  return id;
}

export function aCase<I, E = unknown>(id: string, input: I, expected?: E): EvalCase<I, E> {
  return expected === undefined ? { id, input } : { id, input, expected };
}

/** A trial context for a direct `score` call. `usage` has what the scorer added. */
export function fakeContext(caseId = 'case'): TrialContext & { usage: TokenUsage[] } {
  const usage: TokenUsage[] = [];
  return {
    caseId,
    trial: 1,
    signal: new AbortController().signal,
    attach() {
      // The tests do not read attachments.
    },
    log() {
      // The tests do not read logs.
    },
    metric() {
      // The tests do not read metrics.
    },
    span() {
      // The tests do not read spans.
    },
    spans: [],
    addUsage(entry) {
      usage.push(entry);
    },
    skip(reason) {
      throw new Error(`skipped: ${reason}`);
    },
    usage,
  };
}

/** The error that a promise rejects with. Fails when it resolves or rejects with a non-Error. */
export async function rejection(promise: Promise<unknown>): Promise<Error> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof Error) return error;
    throw new Error(`rejected with a value that is not an Error: ${String(error)}`);
  }
  throw new Error('the promise resolved');
}

/** `data.judge.promptHash` of a judge score. */
export function promptHashOf({ data }: ScoreValue): string {
  if (typeof data === 'object' && data !== null && 'judge' in data) {
    const { judge } = data;
    if (
      typeof judge === 'object' &&
      judge !== null &&
      'promptHash' in judge &&
      typeof judge.promptHash === 'string'
    ) {
      return judge.promptHash;
    }
  }
  throw new Error('the score has no data.judge.promptHash');
}

/** An eval with one case per id. The task turns the input `input <id>` into `output <id>`. */
export function evalOf(
  scorers: Scorer<string, string, string>[],
  ids: string[],
  policy?: TrialPolicy,
) {
  return defineEval({
    name: 'judged',
    dataset: {
      id: 'judged',
      cases: ids.map((id) => ({ id, input: `input ${id}`, expected: 'reference' })),
    },
    task: async (input) => input.replace('input ', 'output '),
    scorers,
    ...policy,
  });
}
