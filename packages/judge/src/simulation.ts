import type { ModelClient, TrialContext } from '@trialkit/core';
import {
  checkTrialDispatch,
  observePromiseRejection,
  requirePlainFunction,
} from '@trialkit/core/internal';
import { canonicalJson, describeValue, misuseError } from '@trialkit/core/util';
import {
  type Conversation,
  ConversationProblem,
  type ConversationTurn,
  checkedConversationTurns,
} from './conversation.js';
import { checkModel } from './engine.js';
import { askTextModel } from './model-reply.js';
import { checkWellFormed, nonblankText } from './options.js';
import { readObject } from './reply.js';
import { type GenerationTemplate, renderTemplate } from './template.js';

// The exchange of a simulated conversation, shared by `simulateUser` and `simulateAttacker`. A
// simulation says what is its own (its options, its scenario, how it reads the reply of its
// model); the checks of the options, the turns, the end of the trial and the answers of the app
// are here, once.

/** What the app returns for one message: text, or a complete assistant turn. */
export type Respond = (
  conversation: Conversation,
) => string | ConversationTurn | Promise<string | ConversationTurn>;

/**
 * Checks `model`, `respond` and `maxTurns`, in this order, and returns the turn limit: an integer
 * from 1 to 20, 5 when it is not given.
 */
export function checkSimulation(
  who: string,
  model: ModelClient,
  respond: Respond,
  maxTurns: number | undefined = 5,
): number {
  checkModel(who, model);
  if (typeof respond !== 'function')
    throw misuseError(`${who}: respond must be a function, got ${describeValue(respond)}`);
  if (!Number.isInteger(maxTurns) || maxTurns < 1 || maxTurns > 20)
    throw misuseError(
      `${who}: maxTurns must be an integer from 1 to 20, got ${describeValue(maxTurns)}`,
    );
  return maxTurns;
}

/** A nonblank string, or a synchronous function from the case input to one. */
export function textPicker<I>(
  who: string,
  option: string,
  value: string | ((input: I) => string),
): (input: I) => string {
  if (typeof value === 'function') {
    requirePlainFunction(`${who}: ${option}`, value, 'use a synchronous picker that returns text');
    return (input) => nonblankText(who, option, value(input), invalidTextValue);
  }
  const fixed = nonblankText(who, option, value);
  return () => fixed;
}

/**
 * Words a value that a picker returned and that is not text. Describing an object as JSON can read
 * its `then` getter, so only a native promise is observed, and any other object or function is
 * named by its kind.
 */
function invalidTextValue(value: unknown): string {
  if (value !== null && typeof value === 'object')
    return observePromiseRejection(value) ? 'a Promise' : 'an object';
  if (typeof value === 'function') return 'a function';
  return describeValue(value);
}

/** The turns as the model sees them: only the role and the content of each message. */
export function dialogueOf(
  turns: readonly ConversationTurn[],
): { role: string; content: string }[] {
  return turns.map(({ role, content }) => ({ role, content }));
}

/**
 * Asks the model for the next message of the simulated side: one call with `seen`, the JSON object
 * that the model reads as the user message, and the reply read as one JSON object. Usage counts
 * before the reply is read. The caller checks the fields.
 */
export async function askForMessage(
  who: string,
  model: ModelClient,
  template: GenerationTemplate,
  seen: Record<string, unknown>,
  ctx: TrialContext,
): Promise<Record<string, unknown>> {
  const { system, user } = renderTemplate(template, { scenario: canonicalJson(seen) });
  checkTrialDispatch(ctx);
  const reply = await askTextModel(
    model,
    {
      messages: [
        { role: 'system', content: system },
        { role: 'user', content: user },
      ],
      jsonSchema: { name: template.id, schema: template.schema },
    },
    ctx,
    who,
    { usageFirst: true },
  );
  checkTrialDispatch(ctx);
  return readObject(reply.text, reply.json, who);
}

/**
 * The exchanges of one trial, up to `maxTurns`. `nextMessage` writes the next message of the
 * simulated side, or returns `null` to end the conversation. The app answers each message. No
 * call starts after the trial stops.
 */
export async function converse(
  who: string,
  respond: Respond,
  maxTurns: number,
  ctx: TrialContext,
  nextMessage: (turns: readonly ConversationTurn[], exchange: number) => Promise<string | null>,
): Promise<Conversation> {
  const turns: ConversationTurn[] = [];
  for (let exchange = 1; exchange <= maxTurns; exchange++) {
    const content = await nextMessage(turns, exchange);
    if (content === null) break;
    turns.push({ id: generatedId(turns, 'user', exchange), role: 'user', content });
    const history = structuredClone({ turns });
    checkTrialDispatch(ctx);
    const answer = await respond(history);
    checkTrialDispatch(ctx);
    appendAnswer(who, turns, exchange, answer);
  }
  return { turns };
}

function generatedId(turns: readonly ConversationTurn[], role: string, exchange: number): string {
  let id = `${role}-${exchange}`;
  while (turns.some((turn) => turn.id === id)) id += '-';
  return id;
}

function appendAnswer(
  who: string,
  history: ConversationTurn[],
  exchange: number,
  answer: string | ConversationTurn,
): void {
  if (typeof answer === 'string') {
    checkWellFormed(`${who}: respond result`, answer);
    history.push({
      id: generatedId(history, 'assistant', exchange),
      role: 'assistant',
      content: answer,
    });
    return;
  }
  try {
    history.push(answer);
    const turn = checkedConversationTurns({ turns: history }).at(-1);
    if (turn?.role === 'assistant') {
      history[history.length - 1] = turn;
      return;
    }
    throw new ConversationProblem('role must be assistant');
  } catch (error) {
    if (!(error instanceof ConversationProblem)) throw error;
    throw misuseError(
      `${who}: respond must return text or a valid assistant turn: ${error.message}`,
    );
  }
}
