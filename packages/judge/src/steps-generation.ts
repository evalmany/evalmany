import type { ModelClient, ModelReply } from '@evalmany/core';
import { optionNames, rejectUnknownKeys, validateSignal } from '@evalmany/core/internal';
import { errorMessage } from '@evalmany/core/util';
import { checkModel } from './engine.js';
import { evaluationStepsV1 } from './generation-templates.js';
import { temperatureOption } from './options.js';
import {
  fieldsProblem,
  modelCallFailed,
  readObject,
  readTextEnvelope,
  readTextField,
  replyUnreadable,
} from './reply.js';
import { frozenSteps, stepsText } from './steps-options.js';
import { renderTemplate } from './template.js';

/** Draft from criteria, or validate supplied steps without a model call; never both. */
export type GenerateStepsOptions =
  | {
      model: ModelClient;
      criteria: string;
      steps?: never;
      temperature?: number | undefined;
      signal?: AbortSignal | undefined;
    }
  | {
      steps: readonly string[];
      criteria?: never;
      model?: never;
      temperature?: never;
      signal?: never;
    };

const OPTIONS = optionNames<GenerateStepsOptions>({
  model: true,
  criteria: true,
  steps: true,
  temperature: true,
  signal: true,
});
const WHO = 'generateSteps';
const SUBJECT = 'step generation';

/** Returns draft steps for a person to review and freeze. The criteria path makes exactly one call. */
export async function generateSteps(options: GenerateStepsOptions): Promise<readonly string[]> {
  rejectUnknownKeys(WHO, options, OPTIONS);
  if ((options.criteria === undefined) === (options.steps === undefined)) {
    throw new TypeError(`${WHO}: supply exactly one of criteria or steps`);
  }
  if (options.steps !== undefined) {
    for (const key of ['model', 'temperature', 'signal'] as const) {
      if (options[key] !== undefined)
        throw new TypeError(`${WHO}: ${key} is only valid with criteria`);
    }
    return frozenSteps(WHO, options.steps);
  }
  const criteria = stepsText(WHO, 'criteria', options.criteria);
  checkModel(WHO, options.model);
  const model = options.model as ModelClient;
  const temperature = temperatureOption(WHO, options.temperature);
  validateSignal(options.signal);
  const { signal } = options;
  signal?.throwIfAborted();
  const template = evaluationStepsV1;
  const prompt = renderTemplate(template, { criteria });
  let reply: ModelReply;
  try {
    reply = await model.generate(
      {
        messages: [
          { role: 'system', content: prompt.system },
          { role: 'user', content: prompt.user },
        ],
        jsonSchema: { name: template.id, schema: template.schema },
        ...(temperature !== undefined && { temperature }),
      },
      signal,
    );
  } catch (cause) {
    signal?.throwIfAborted();
    throw modelCallFailed(SUBJECT, cause);
  }
  signal?.throwIfAborted();
  const { text } = readTextEnvelope(reply, SUBJECT);
  const data = readObject(text, readTextField(reply, 'json', SUBJECT), SUBJECT);
  const problem = fieldsProblem(data, ['steps']);
  if (problem !== undefined) throw replyUnreadable(SUBJECT, problem);
  try {
    return frozenSteps(WHO, data['steps']);
  } catch (cause) {
    throw replyUnreadable(SUBJECT, errorMessage(cause), cause);
  }
}
