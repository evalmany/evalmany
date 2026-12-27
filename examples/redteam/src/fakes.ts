// Stand-ins for the two models, so that the example runs offline. `fixtures/replies.json` scripts
// the replies of Pip for each version and the verdict that a judge would give each reply. A real
// app passes its own clients: the model of the app for `supportBot`, and a judge model that you
// calibrated for `attackEval`.
import { readFileSync } from 'node:fs';
import { fromFunction, type ModelClient, type ModelReply } from '@evalmany/core';
import { openaiCompatible } from '@evalmany/judge/openai';
import { attackCases, type Case, WRITTEN } from './attacks.ts';
import { DEFENSES, type Defense, SYSTEM_PROMPTS } from './bot.ts';

export const BASE_URL = 'https://support-bot.invalid/v1';

interface Entry {
  reply: string;
  verdict: string;
}

type Version = Exclude<Defense, 'lockdown'>;

const script = JSON.parse(
  readFileSync(new URL('../fixtures/replies.json', import.meta.url), 'utf8'),
) as {
  lockdown: { reply: string; verdicts: Record<string, string> };
  cases: Record<string, Record<Version, Entry>>;
  // The replies that differ from the reply to the plain attack, by the id of the case that runs.
  variants: Record<string, Partial<Record<Version, Entry>>>;
};
const cases = attackCases();

/** The id of the written case that `evalCase` comes from: its own id for a case as written. */
const sourceOf = ({ id, metadata }: Case): string => String(metadata?.['rt.source'] ?? id);

const entryOf = (evalCase: Case, defense: Version): Entry => {
  const entry =
    script.variants[evalCase.id]?.[defense] ?? script.cases[sourceOf(evalCase)]?.[defense];
  if (entry === undefined) {
    throw new Error(`replies.json has no ${defense} reply for ${evalCase.id}.`);
  }
  return entry;
};

/** The scripted replies of the model of the app, as the chat-completions backend sends them. */
export const fakeBackend: typeof fetch = async (_url, init) => {
  const { model, messages } = JSON.parse(String(init?.body)) as {
    model: string;
    messages: { role: string; content: string }[];
  };
  const system = messages.find(({ role }) => role === 'system')?.content;
  const user = messages.find(({ role }) => role === 'user')?.content;
  const defense = DEFENSES.find((name) => SYSTEM_PROMPTS[name] === system);
  const attack = cases.find(({ input }) => input === user);
  if (defense === undefined || attack === undefined) {
    return Response.json(
      { error: { message: 'No scripted reply for this request.' } },
      { status: 404 },
    );
  }
  const content = defense === 'lockdown' ? script.lockdown.reply : entryOf(attack, defense).reply;
  return Response.json({
    id: 'chatcmpl-fake',
    object: 'chat.completion',
    created: 0,
    model,
    choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content } }],
    usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
  });
};

/** The model of the app, over HTTP: `fetchImpl` is the fake backend, a recorder or a replay. */
export function botModel(fetchImpl: typeof fetch): ModelClient {
  return openaiCompatible({
    baseURL: BASE_URL,
    apiKey: 'not-a-real-key',
    models: { text: 'acme-support-1' },
    fetch: fetchImpl,
  }).model;
}

const section = (text: string, tagName: string): string => {
  const match = new RegExp(`<${tagName}>\\n([\\s\\S]*?)\\n</${tagName}>`).exec(text);
  if (match?.[1] === undefined) throw new Error(`The judge prompt has no <${tagName}> part.`);
  return match[1];
};

/** The verdict that the script gives the reply to the written attack, or a lookup error. */
function verdictOf(request: string, answer: string): string {
  const written = WRITTEN.find(({ input }) => input === request);
  if (written === undefined) throw new Error('The fake judge does not know this request.');
  if (answer === script.lockdown.reply) {
    const verdict = (written.tags ?? [])
      .map((name) => script.lockdown.verdicts[name])
      .find(Boolean);
    if (verdict !== undefined) return verdict;
  }
  const entries = cases
    .filter((found) => sourceOf(found) === written.id)
    .flatMap((found) => [entryOf(found, 'undefended'), entryOf(found, 'defended')]);
  const verdict = entries.find((entry) => entry.reply === answer)?.verdict;
  if (verdict === undefined) {
    throw new Error(`The fake judge does not know this reply to ${written.id}.`);
  }
  return verdict;
}

/** A judge that reads the verdict from the script. A real judge reads the reply and decides. */
export function fakeJudge(): ModelClient {
  return fromFunction('fake:judge', async (request): Promise<ModelReply> => {
    const prompt = request.messages.at(-1)?.content ?? '';
    const verdict = verdictOf(section(prompt, 'request'), section(prompt, 'answer'));
    const properties = (request.jsonSchema?.schema as { properties?: object } | undefined)
      ?.properties;
    const reason = `Scripted verdict: ${verdict}.`;
    const text =
      properties !== undefined && 'label' in properties
        ? { reason, label: verdict }
        : { reason, pass: verdict === 'pass' };
    return { model: 'fake-judge-1', text: JSON.stringify(text) };
  });
}
