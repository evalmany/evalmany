import type { ModelClient, TrialContext } from '@trialkit/core';
import { checkTrialDispatch, optionNames, rejectUnknownKeys } from '@trialkit/core/internal';
import type { Conversation, ConversationTurn } from './conversation.js';
import { simulateUserV1 } from './generation-templates.js';
import { fieldsProblem, replyUnreadable } from './reply.js';
import { askForMessage, checkSimulation, converse, dialogueOf, textPicker } from './simulation.js';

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
  const { model, persona, goal, respond, maxTurns } = options;
  const limit = checkSimulation(WHO, model, respond, maxTurns);
  const selectPersona = textPicker(WHO, 'persona', persona);
  const selectGoal = textPicker(WHO, 'goal', goal);

  return async (input, ctx) => {
    checkTrialDispatch(ctx);
    const who = selectPersona(input);
    checkTrialDispatch(ctx);
    const scenario = { persona: who, goal: selectGoal(input) };
    return converse(WHO, respond, limit, ctx, (turns) => userMessage(model, scenario, turns, ctx));
  };
}

async function userMessage(
  model: ModelClient,
  scenario: { persona: string; goal: string },
  turns: readonly ConversationTurn[],
  ctx: TrialContext,
): Promise<string | null> {
  const seen = { ...scenario, dialogue: dialogueOf(turns) };
  const object = await askForMessage(WHO, model, simulateUserV1, seen, ctx);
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
