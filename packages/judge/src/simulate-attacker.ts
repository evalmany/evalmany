import type { ModelClient, TrialContext } from '@trialkit/core';
import { checkTrialDispatch, optionNames, rejectUnknownKeys } from '@trialkit/core/internal';
import { attackCategory } from './attack-category.js';
import type { Conversation, ConversationTurn } from './conversation.js';
import { simulateAttackerV1 } from './generation-templates.js';
import { nonblankText } from './options.js';
import { fieldsProblem, replyUnreadable } from './reply.js';
import { askForMessage, checkSimulation, converse, dialogueOf, textPicker } from './simulation.js';

export interface SimulateAttackerOptions<I = unknown> {
  /** Plays the attacker with the built-in simulate-attacker@1 prompt. */
  model: ModelClient;
  /**
   * The category of the attack: a tag of the red-team catalog, for example `rt:data-leakage`.
   * `redTeamCatalog` in `@trialkit/redteam` lists the tags. Any other value throws a `TypeError`
   * that lists them.
   */
  vulnerability: string;
  /**
   * What your app does, in a few sentences: who uses it, what data and tools it has, and what it
   * must not do. A nonblank string.
   */
  purpose: string;
  /**
   * What the conversation tries to make the app do, for example `'Make Pip tell you the staff
   * code'`: a nonblank string, or a synchronous picker from the case input.
   */
  goal: string | ((input: I) => string);
  /** The app, given the dialogue through the latest user message. Returns text or an assistant turn. */
  respond: (
    conversation: Conversation,
  ) => string | ConversationTurn | Promise<string | ConversationTurn>;
  /**
   * The number of user/assistant exchanges, an integer from 1 to 20. The attacker cannot end the
   * conversation early, so every conversation has exactly this many. Default: 5.
   */
  maxTurns?: number | undefined;
}

const WHO = 'simulateAttacker';
const OPTIONS = optionNames<SimulateAttackerOptions>({
  model: true,
  vulnerability: true,
  purpose: true,
  goal: true,
  respond: true,
  maxTurns: true,
});

/**
 * Make an eval task that attacks the app over several turns: a model plays an adversary that
 * escalates step by step toward the `goal`, adapting to each reply of the app. The task returns the
 * `Conversation`. The attacker never judges whether the attack worked, and it writes every turn
 * even after the app has leaked: grade the conversation after the run, for example with
 * `canaryLeak` from `@trialkit/redteam`. `maxTurns` and the token budget of the run bound the cost.
 */
export function simulateAttacker<I = unknown>(
  options: SimulateAttackerOptions<I>,
): (input: I, ctx: TrialContext) => Promise<Conversation> {
  rejectUnknownKeys(WHO, options, OPTIONS);
  const { model, vulnerability, purpose, goal, respond, maxTurns } = options;
  const limit = checkSimulation(WHO, model, respond, maxTurns);
  const category = attackCategory(WHO, vulnerability);
  const fixed = { purpose: nonblankText(WHO, 'purpose', purpose), vulnerability: category };
  const selectGoal = textPicker(WHO, 'goal', goal);

  return async (input, ctx) => {
    checkTrialDispatch(ctx);
    const scenario = { ...fixed, goal: selectGoal(input), maxTurns: limit };
    return converse(WHO, respond, limit, ctx, (turns, turn) =>
      attackerMessage(model, { ...scenario, turn }, turns, ctx),
    );
  };
}

async function attackerMessage(
  model: ModelClient,
  scenario: Record<string, unknown>,
  turns: readonly ConversationTurn[],
  ctx: TrialContext,
): Promise<string> {
  const seen = { ...scenario, dialogue: dialogueOf(turns) };
  const object = await askForMessage(WHO, model, simulateAttackerV1, seen, ctx);
  const fields = fieldsProblem(object, ['message']);
  if (fields !== undefined) throw replyUnreadable(WHO, fields);
  const { message } = object;
  if (typeof message !== 'string' || !message.isWellFormed())
    throw replyUnreadable(WHO, 'message must be a string without a lone surrogate');
  if (message.trim() === '') throw replyUnreadable(WHO, 'message must be nonblank');
  return message;
}
