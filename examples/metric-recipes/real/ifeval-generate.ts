// Asks models for the responses that `ifeval.ts` labels. THIS COMMAND MAKES PAID CALLS. A person runs
// it, never CI: it refuses to run without `--paid`, and when the environment variable CI is set.
//
// It reads the prompts of IFEval that the verifiers port covers, asks each model for a response to
// each of them through OpenRouter, and writes `<cache>/ifeval/responses.jsonl`: one line for each
// prompt and model, in the order of the prompt keys. A second run asks only for what the file lacks,
// so an interrupted run costs nothing twice.
//
// The key is in OPENROUTER_API_KEY. Make a key for this run only, with a credit limit of USD 1: about
// 390 prompts give two models roughly 800 responses of 300 to 800 tokens, a few cents at the prices
// of the default models. The two default models follow almost every instruction, so the failing
// class is small; add a weaker model with `--model` to fill it (`ifeval.ts` says what it lacks).
//
// Run: node examples/metric-recipes/real/ifeval-generate.ts --paid [--cache DIR]
//        [--model ID[@PROVIDER]]... [--concurrency N] [--limit N]
import { appendFile, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { describeValue, errorMessage } from '@evalmany/core/util';
import {
  IFEVAL,
  IFEVAL_FILE,
  ifevalPrompts,
  type Prompt,
  RESPONSES_FILE,
  responsesOf,
  verifiablePrompts,
} from './ifeval.ts';
import { converterOptions } from './shared/cli.ts';
import { download } from './shared/download.ts';
import { jsonLines, recordOf } from './support.ts';

const ENDPOINT = 'https://openrouter.ai/api/v1/chat/completions';
/** A response of IFEval needs up to about 1,500 tokens; a longer one is cut, and `ifeval.ts` drops it. */
const MAX_TOKENS = 4096;
const TIMEOUT_MS = 180_000;
/** Pauses before the retries of a request that the server answers with 429 or 5xx, or that fails. */
const RETRY_PAUSES_MS = [1000, 4000, 16_000] as const;

/** A model, the provider that answers for it and the temperature that it accepts. */
export interface ModelChoice {
  readonly id: string;
  /** The OpenRouter endpoint tag, such as `deepinfra/fp8`. Without one, any provider may answer. */
  readonly provider?: string | undefined;
  /** Sent when set. Claude Haiku 5.5 lists no `temperature` on any endpoint, so it has none. */
  readonly temperature?: number | undefined;
}

/** The models of the plan, with the settings that the plan names: reasoning off, one provider. */
export const DEFAULT_MODELS: readonly ModelChoice[] = [
  { id: 'deepseek/deepseek-v4.1-flash-1017', provider: 'deepinfra/fp8', temperature: 0 },
  { id: 'anthropic/claude-haiku-5.5', provider: 'anthropic' },
];

export interface GenerateOptions {
  readonly cache: string;
  readonly models: readonly ModelChoice[];
  /** Requests at the same time. */
  readonly concurrency: number;
  /** Only the first prompts by key, for a trial. */
  readonly limit?: number | undefined;
}

const USAGE =
  'Usage: node examples/metric-recipes/real/ifeval-generate.ts --paid [--cache DIR] [--model ID[@PROVIDER]]... [--concurrency N] [--limit N]';

function integerOption(
  name: string,
  text: string | undefined,
  least: number,
  most: number,
): number {
  const value = Number(text);
  if (text === undefined || !Number.isInteger(value) || value < least || value > most) {
    throw new TypeError(
      `${name} must be an integer from ${least} to ${most}, got ${describeValue(text)}`,
    );
  }
  return value;
}

/** A `--model` value, `id` or `id@provider`. A model of the plan keeps its temperature and provider. */
function modelOf(text: string | undefined): ModelChoice {
  if (text === undefined || text === '' || text.startsWith('--')) {
    throw new TypeError('--model needs a value');
  }
  const [id = '', provider, ...rest] = text.split('@');
  if (id === '' || provider === '' || rest.length > 0) {
    throw new TypeError(`--model must be ID or ID@PROVIDER, got ${describeValue(text)}`);
  }
  const known = DEFAULT_MODELS.find((model) => model.id === id);
  return { id, provider: provider ?? known?.provider, temperature: known?.temperature };
}

const isSet = (value: string | undefined) =>
  value !== undefined && value !== '' && value !== '0' && value.toLowerCase() !== 'false';

/** The options as they stand while the arguments are read. */
interface Flags {
  paid: boolean;
  concurrency: number;
  limit: number | undefined;
  readonly models: ModelChoice[];
  readonly cache: string[];
}

/** Reads one option and its value into `flags`. `--paid` has no value and the caller handles it. */
function readOption(flags: Flags, option: string, value: string | undefined): void {
  switch (option) {
    case '--cache':
      flags.cache.push(option, ...(value === undefined ? [] : [value]));
      break;
    case '--model':
      flags.models.push(modelOf(value));
      break;
    case '--concurrency':
      flags.concurrency = integerOption(option, value, 1, 16);
      break;
    case '--limit':
      flags.limit = integerOption(option, value, 1, 541);
      break;
    default:
      throw new TypeError(`Unknown option ${describeValue(option)}. ${USAGE}`);
  }
}

/**
 * The options of a run. It refuses a run under CI and a run without `--paid`, and an option that it
 * does not know, before anything is read or sent.
 */
export function generateOptions(
  argv: readonly string[],
  env: Readonly<Record<string, string | undefined>>,
): GenerateOptions {
  if (isSet(env['CI'])) {
    throw new Error(
      'ifeval-generate refuses to run under CI: it makes paid calls, and a person runs it',
    );
  }
  const flags: Flags = { paid: false, concurrency: 4, limit: undefined, models: [], cache: [] };
  for (let index = 0; index < argv.length; index += 1) {
    const option = argv[index] ?? '';
    if (option === '--paid') {
      flags.paid = true;
    } else {
      readOption(flags, option, argv[index + 1]);
      index += 1;
    }
  }
  if (!flags.paid) {
    throw new Error(`ifeval-generate makes paid model calls and needs --paid. ${USAGE}`);
  }
  if (new Set(flags.models.map(({ id }) => id)).size !== flags.models.length) {
    throw new TypeError('--model names a model twice');
  }
  return {
    cache: converterOptions(flags.cache).cache,
    models: flags.models.length > 0 ? flags.models : DEFAULT_MODELS,
    concurrency: flags.concurrency,
    limit: flags.limit,
  };
}

/** The body of the request for one prompt: reasoning off, and the provider pinned when there is one. */
export function requestBody(model: ModelChoice, prompt: string): Record<string, unknown> {
  return {
    model: model.id,
    messages: [{ role: 'user', content: prompt }],
    max_tokens: MAX_TOKENS,
    reasoning: { effort: 'none' },
    ...(model.temperature !== undefined && { temperature: model.temperature }),
    ...(model.provider !== undefined && {
      provider: { order: [model.provider], allow_fallbacks: false, require_parameters: true },
    }),
  };
}

export interface Deps {
  readonly fetch: typeof fetch;
  readonly key: string;
  /** Waits before a retry. */
  readonly sleep: (ms: number) => Promise<void>;
  readonly log: (line: string) => void;
}

/** What the server answered for one request. */
interface Answer {
  readonly text: string;
  readonly finishReason: string;
  readonly replyModel: string;
  readonly provider: string;
  readonly cost: number;
}

function answerOf(body: unknown, where: string): Answer {
  const reply = recordOf(body, where);
  const [first] = Array.isArray(reply['choices']) ? reply['choices'] : [];
  const choice = recordOf(first, `${where}.choices[0]`);
  const message = recordOf(choice['message'], `${where}.choices[0].message`);
  const { cost } = recordOf(reply['usage'] ?? {}, `${where}.usage`);
  if (typeof message['content'] !== 'string' || message['content'].trim() === '') {
    throw new Error(`${where}: the reply has no text`);
  }
  return {
    text: message['content'],
    finishReason: String(choice['finish_reason'] ?? ''),
    replyModel: String(reply['model'] ?? ''),
    provider: String(reply['provider'] ?? ''),
    cost: typeof cost === 'number' ? cost : 0,
  };
}

type Outcome = { answer: Answer } | { error: Error; retry: boolean };

/**
 * One request. A 429, a 5xx and a network error before a response arrives may pass on a retry; any
 * other answer will not. A response whose body cannot be read is no retry either: it was sent, so
 * it may have been paid for. A reply without a response is an answer too: at temperature 0 a retry
 * pays for the same reply.
 */
async function once(
  model: ModelChoice,
  prompt: Prompt,
  deps: Deps,
  where: string,
): Promise<Outcome> {
  let reply: Response;
  try {
    reply = await deps.fetch(ENDPOINT, {
      method: 'POST',
      signal: AbortSignal.timeout(TIMEOUT_MS),
      headers: { authorization: `Bearer ${deps.key}`, 'content-type': 'application/json' },
      body: JSON.stringify(requestBody(model, prompt.prompt)),
    });
  } catch (error) {
    return { error: new Error(`${where}: ${errorMessage(error)}`, { cause: error }), retry: true };
  }
  let text: string;
  try {
    text = await reply.text();
  } catch (error) {
    const message = `${where}: the body of the response (status ${reply.status}) cannot be read: ${errorMessage(error)}`;
    return { error: new Error(message, { cause: error }), retry: false };
  }
  if (!reply.ok) {
    const retry = reply.status === 429 || reply.status >= 500;
    const detail = text.slice(0, 500);
    return { error: new Error(`${where}: OpenRouter answered ${reply.status}: ${detail}`), retry };
  }
  return { answer: answerOf(jsonOf(text, where), where) };
}

/** The JSON of a reply, or an error that names the request. */
function jsonOf(text: string, where: string): unknown {
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new SyntaxError(`${where}: the reply is no JSON`, { cause: error });
  }
}

async function ask(model: ModelChoice, prompt: Prompt, deps: Deps): Promise<Answer> {
  const where = `${model.id} on prompt ${prompt.key}`;
  let last: Error | undefined;
  for (let attempt = 0; attempt <= RETRY_PAUSES_MS.length; attempt += 1) {
    if (attempt > 0) await deps.sleep(RETRY_PAUSES_MS[attempt - 1] ?? 0);
    const outcome = await once(model, prompt, deps, where);
    if ('answer' in outcome) return outcome.answer;
    if (!outcome.retry) throw outcome.error;
    last = outcome.error;
  }
  throw last ?? new Error(`${where}: no attempt was made`);
}

export interface Summary {
  /** The requests of this run. */
  readonly made: number;
  /** The responses that the file already had. */
  readonly kept: number;
  readonly cost: number;
}

/** The lines in the order of the prompt keys, then of the model ids. */
function sorted(records: readonly Record<string, unknown>[]): string {
  const order = [...records].sort((a, b) => {
    const [keyA, keyB] = [Number(a['key']), Number(b['key'])];
    if (keyA !== keyB) return keyA - keyB;
    return String(a['model']) < String(b['model']) ? -1 : 1;
  });
  return order.map((record) => `${JSON.stringify(record)}\n`).join('');
}

/** The text of the file, or an empty text when there is no such file. Any other error is raised. */
async function readOrEmpty(file: string): Promise<string> {
  try {
    return await readFile(file, 'utf8');
  } catch (error) {
    if (typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT') {
      return '';
    }
    throw error;
  }
}

/** The error of a run in which requests failed: the first one as it is, or all of them together. */
function failureOf(errors: readonly unknown[]): unknown {
  const [first] = errors;
  if (errors.length < 2) return first;
  const message = `${errorMessage(first)} (${errors.length} requests failed in all)`;
  return new AggregateError(errors, message);
}

/**
 * Asks each model for the responses that the file lacks, appends each to the file as it comes, and
 * sorts the file at the end. An error stops the run, but only once the requests in flight have
 * finished: the file then holds every response that came, in order, and the first error is raised
 * (all of them together, when several requests failed). A file that exists and cannot be read
 * stops the run before the first request.
 */
export async function generate(
  options: GenerateOptions,
  prompts: readonly Prompt[],
  deps: Deps,
): Promise<Summary> {
  const file = join(options.cache, RESPONSES_FILE);
  await mkdir(dirname(file), { recursive: true });
  const text = await readOrEmpty(file);
  const kept = jsonLines(text, 'the responses file').map((raw) => recordOf(raw, 'a response'));
  const done = new Set(
    responsesOf(text, 'the responses file').map(({ key, model }) => `${key}|${model}`),
  );
  const shown = options.limit === undefined ? prompts : prompts.slice(0, options.limit);
  const todo = shown.flatMap((prompt) =>
    options.models
      .filter(({ id }) => !done.has(`${prompt.key}|${id}`))
      .map((model) => ({ prompt, model })),
  );
  const made: Record<string, unknown>[] = [];
  let next = 0;
  let cost = 0;
  // In the order the failures happened, so that the first error is the one that stopped the run.
  const errors: unknown[] = [];
  let writes: Promise<void> = Promise.resolve();
  const worker = async () => {
    while (errors.length === 0 && next < todo.length) {
      const task = todo[next];
      next += 1;
      if (task === undefined) return;
      try {
        const answer = await ask(task.model, task.prompt, deps);
        const record = {
          key: task.prompt.key,
          model: task.model.id,
          response: answer.text,
          finishReason: answer.finishReason,
          replyModel: answer.replyModel,
          provider: answer.provider,
          cost: answer.cost,
        };
        cost += answer.cost;
        made.push(record);
        writes = writes.then(() => appendFile(file, `${JSON.stringify(record)}\n`));
        await writes;
      } catch (error) {
        errors.push(error);
        return;
      }
    }
  };
  // A worker records its failure and returns, so this waits for every request and write.
  await Promise.all(Array.from({ length: Math.min(options.concurrency, todo.length) }, worker));
  if (made.length > 0) {
    await writeFile(`${file}.part`, sorted([...kept, ...made]));
    await rename(`${file}.part`, file);
  }
  if (errors.length > 0) throw failureOf(errors);
  deps.log(`${made.length} responses made, ${kept.length} kept, cost $${cost.toFixed(4)}`);
  return { made: made.length, kept: kept.length, cost };
}

async function main(argv: readonly string[]) {
  const options = generateOptions(argv, process.env);
  const key = process.env['OPENROUTER_API_KEY'];
  if (key === undefined || key.trim() === '') {
    throw new Error('Set OPENROUTER_API_KEY to a key for this run');
  }
  const { file } = await download(IFEVAL, IFEVAL_FILE.path, {
    cache: options.cache,
    sha256: IFEVAL_FILE.sha256,
  });
  const prompts = verifiablePrompts(ifevalPrompts(await readFile(file, 'utf8'))).sort(
    (a, b) => a.key - b.key,
  );
  await generate(options, prompts, {
    fetch,
    key,
    sleep: (ms) => pause(ms),
    log: (line) => process.stdout.write(`${line}\n`),
  });
}

if (import.meta.main) await main(process.argv.slice(2));
