import type { Metadata, ModelClient, TokenUsage } from '@trialkit/core';
import { optionNames, rejectUnknownKeys } from '@trialkit/core/internal';
import { canonicalJson, describeValue, errorMessage, isPlainObject } from '@trialkit/core/util';
import { askModel, draftMessages, draftPrompt, provenance } from './draft.js';
import { checkModel } from './engine.js';
import { classifierLabelsV1 } from './generation-templates.js';
import { readPortUsage } from './model-reply.js';
import { nonblankText } from './options.js';
import {
  fieldsProblem,
  readObject,
  readTextEnvelope,
  readTextField,
  replyUnreadable,
} from './reply.js';
import { checkLabel } from './template.js';

export interface GenerateLabelsOptions {
  model: ModelClient;
  /** What the labels should classify, such as the user's goal. */
  rubric: string;
  /** Selected, redacted text. Every string goes to the model. */
  examples: readonly string[];
}

/** A candidate name and when to use it. A person supplies the score after review. */
export interface LabelSuggestion {
  readonly label: string;
  readonly description: string;
  readonly metadata: Readonly<Metadata>;
}

export interface GeneratedLabels {
  /** Label suggestions with generation metadata, in reply order. */
  rows: LabelSuggestion[];
  /** Checked usage for the call. Absent when unreported. */
  usage?: TokenUsage;
}

const WHO = 'generateLabels';
const SUBJECT = 'label generation';
const OPTIONS = optionNames<GenerateLabelsOptions>({ model: true, rubric: true, examples: true });

/** Ask once for suggestions to review. Never mutate a classifier's choices. */
export async function generateLabels(options: GenerateLabelsOptions): Promise<GeneratedLabels> {
  rejectUnknownKeys(WHO, options, OPTIONS);
  const { model, rubric, examples } = options;
  checkModel(WHO, model);
  nonblankText(WHO, 'rubric', rubric);
  if (!(Array.isArray(examples) && examples.length)) {
    throw new TypeError(
      `${WHO}: examples must be a nonempty array of strings, got ${describeValue(examples)}`,
    );
  }
  for (const [index, example] of examples.entries())
    nonblankText(WHO, `examples[${index}]`, example);
  const template = classifierLabelsV1;
  const messages = draftMessages(
    WHO,
    template,
    { rubric, examples: canonicalJson(examples) },
    'Shorten the examples or rubric.',
  );
  const prompt = await draftPrompt(template, canonicalJson({ examples, rubric }), messages);
  const reply = await askModel(SUBJECT, model, prompt.request);
  const { text, model: replyModel } = readTextEnvelope(reply, SUBJECT);
  const data = readObject(text, readTextField(reply, 'json', SUBJECT), SUBJECT);
  const problem = fieldsProblem(data, ['labels']);
  if (problem) throw replyUnreadable(SUBJECT, problem);
  const metadata = Object.freeze(provenance(model, prompt, replyModel));
  let rows: LabelSuggestion[];
  try {
    rows = suggestions(data['labels'], metadata);
  } catch (cause) {
    throw replyUnreadable(SUBJECT, errorMessage(cause), cause);
  }
  const usage = readPortUsage(reply, SUBJECT);
  return { rows, ...(usage && { usage }) };
}

function suggestions(labels: unknown, metadata: Readonly<Metadata>): LabelSuggestion[] {
  if (!(Array.isArray(labels) && labels.length))
    throw new TypeError('labels must be a nonempty array');
  const seen = new Set<string>();
  const draft: LabelSuggestion[] = [];
  for (const [index, item] of labels.entries()) {
    const where = `labels[${index}]`;
    if (!isPlainObject(item)) throw new TypeError(`${where} must be an object`);
    const problem = fieldsProblem(item, ['label', 'description']);
    if (problem) throw new TypeError(`${where} ${problem}`);
    const label = nonblankText(where, 'label', item['label']);
    checkLabel(where, label);
    if (seen.has(label))
      throw new TypeError(`${where} has duplicate label ${describeValue(label)}`);
    seen.add(label);
    const description = nonblankText(where, 'description', item['description']);
    draft.push(Object.freeze({ label, description, metadata }));
  }
  return draft;
}
