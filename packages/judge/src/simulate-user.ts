import type { ModelClient, TrialContext } from '@trialkit/core';
import {
  checkTrialDispatch,
  observePromiseRejection,
  optionNames,
  rejectUnknownKeys,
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
import { simulateUserV1 } from './generation-templates.js';
import { askTextModel } from './model-reply.js';
import { checkWellFormed } from './options.js';
import { fieldsProblem, readObject, replyUnreadable } from './reply.js';
import { renderTemplate } from './template.js';

export interface SimulateUserOptions<I = unknown> {
  /** Plays the user with the built-in simulate-user@1 prompt. */
  model: ModelClient;
  /** A nonblank description of the user, or a synchronous picker from the case input. */
  persona: string | ((input: I) => string);
  /** A nonblank user goal, or a synchronous picker from the case input. */
  goal: string | ((input: I) => string);
  /** The app, given the dialogue through the latest user message. Returns text or an assistant turn. */
  respond: (
    conversation: Conversation,
  ) => string | ConversationTurn | Promise<string | ConversationTurn>;
  /** Maximum user/assistant exchanges, an integer from 1 to 20. Default: 5. */
  maxTurns?: number | undefined;
}

const WHO = 'simulateUser';
const OPTIONS = optionNames<SimulateUserOptions>({
  model: true,
  persona: true,
  goal: true,
  respond: true,
  maxTurns: true,
});

/** Make an eval task that runs the app against a model-played user. */
export function simulateUser<I = unknown>(
  options: SimulateUserOptions<I>,
): (input: I, ctx: TrialContext) => Promise<Conversation> {
  rejectUnknownKeys(WHO, options, OPTIONS);
  const { model, persona, goal, respond, maxTurns = 5 } = options;
  checkModel(WHO, model);
  if (typeof respond !== 'function')
    throw misuseError(`${WHO}: respond must be a function, got ${describeValue(respond)}`);
  if (!Number.isInteger(maxTurns) || maxTurns < 1 || maxTurns > 20)
    throw misuseError(
      `${WHO}: maxTurns must be an integer from 1 to 20, got ${describeValue(maxTurns)}`,
    );
  const selectPersona = textPicker('persona', persona);
  const selectGoal = textPicker('goal', goal);

  return async (input, ctx) => {
    checkTrialDispatch(ctx);
    const who = selectPersona(input);
    checkTrialDispatch(ctx);
    const scenario = { persona: who, goal: selectGoal(input) };
    const turns: ConversationTurn[] = [];
    for (let exchange = 1; exchange <= maxTurns; exchange++) {
      const content = await userMessage(model, scenario, turns, ctx);
      if (content === null) break;
      turns.push({ id: generatedId(turns, 'user', exchange), role: 'user', content });
      const history = structuredClone({ turns });
      checkTrialDispatch(ctx);
      const answer = await respond(history);
      checkTrialDispatch(ctx);
      appendAnswer(turns, exchange, answer);
    }
    return { turns };
  };
}

function textPicker<I>(
  option: 'persona' | 'goal',
  value: string | ((input: I) => string),
): (input: I) => string {
  if (typeof value === 'function') {
    requirePlainFunction(`${WHO}: ${option}`, value, 'use a synchronous picker that returns text');
    return (input) => scenarioText(option, value(input));
  }
  const fixed = scenarioText(option, value);
  return () => fixed;
}

function scenarioText(option: 'persona' | 'goal', value: unknown): string {
  if (typeof value === 'string' && value.trim() !== '') {
    checkWellFormed(`${WHO}: ${option}`, value);
    return value;
  }
  throw misuseError(`${WHO}: ${option} must be a nonblank string, got ${invalidTextValue(value)}`);
}

function invalidTextValue(value: unknown): string {
  // Describing an object as JSON can read its then getter. Only observe native promises.
  if (value !== null && typeof value === 'object')
    return observePromiseRejection(value) ? 'a Promise' : 'an object';
  if (typeof value === 'function') return 'a function';
  return describeValue(value);
}

async function userMessage(
  model: ModelClient,
  scenario: { persona: string; goal: string },
  turns: readonly ConversationTurn[],
  ctx: TrialContext,
): Promise<string | null> {
  const { system, user } = renderTemplate(simulateUserV1, {
    scenario: canonicalJson({
      ...scenario,
      dialogue: turns.map(({ role, content }) => ({ role, content })),
    }),
  });
  checkTrialDispatch(ctx);
  const reply = await askTextModel(
    model,
    {
      messages: [
        { role: 'system', content: system },
        { role: 'user', content: user },
      ],
      jsonSchema: { name: simulateUserV1.id, schema: simulateUserV1.schema },
    },
    ctx,
    WHO,
    { usageFirst: true },
  );
  checkTrialDispatch(ctx);
  const object = readObject(reply.text, reply.json, WHO);
  const fields = fieldsProblem(object, ['done', 'message']);
  if (fields !== undefined) throw replyUnreadable(WHO, fields);
  const { done, message } = object;
  if (typeof done !== 'boolean') throw replyUnreadable(WHO, 'done must be a boolean');
  if (typeof message !== 'string' || !message.isWellFormed())
    throw replyUnreadable(WHO, 'message must be a string without a lone surrogate');
  if (done) {
    if (message !== '') throw replyUnreadable(WHO, 'message must be empty when done is true');
    if (turns.length === 0)
      throw replyUnreadable(WHO, 'done is not allowed before the first exchange');
    return null;
  }
  if (message.trim() === '')
    throw replyUnreadable(WHO, 'message must be nonblank when done is false');
  return message;
}

function generatedId(turns: readonly ConversationTurn[], role: string, exchange: number): string {
  let id = `${role}-${exchange}`;
  while (turns.some((turn) => turn.id === id)) id += '-';
  return id;
}

function appendAnswer(
  history: ConversationTurn[],
  exchange: number,
  answer: string | ConversationTurn,
): void {
  if (typeof answer === 'string') {
    checkWellFormed(`${WHO}: respond result`, answer);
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
      `${WHO}: respond must return text or a valid assistant turn: ${error.message}`,
    );
  }
}
