import { configText, optionNames, rejectUnknownKeys } from '@trialkit/core/internal';
import { describeValue, errorMessage, isPlainObject } from '@trialkit/core/util';
import { MlflowApi, type ModelVersion } from './client.js';
import { type Connection, checkConnection, checkText } from './connection.js';

/**
 * One version of a prompt in the MLflow Prompt Registry. It is plain JSON, so it can go in the
 * `config` of a run.
 */
export interface Prompt {
  /**
   * The text of a text prompt, or the messages of a chat prompt: objects with a `role` and a
   * `content`. The `{{variable}}` placeholders are in it, as MLflow stores them.
   */
  template: string | Record<string, unknown>[];
  /** The version number. When you load by alias, it is the version that the alias pointed to. */
  version: number;
  /** `prompts:/<name>/<version>`: the URI that MLflow gives this version. */
  uri: string;
}

/** Which prompt to load: its name, and exactly one of an alias and a version number. */
export type LoadPromptOptions = Connection & {
  /** The name of the prompt in the registry. */
  name: string;
} & (
    | {
        /** An alias of the prompt, such as `production`. MLflow reserves `latest` for the highest version. */
        alias: string;
        version?: undefined;
      }
    | {
        /** The version number: an integer from 1. */
        version: number;
        alias?: undefined;
      }
  );

const OPTIONS = optionNames<LoadPromptOptions>({
  host: true,
  token: true,
  requestTimeoutMs: true,
  fetch: true,
  name: true,
  alias: true,
  version: true,
});

// MLflow keeps a prompt as a registered model. Each version of it is a model version that has these
// tags (`mlflow/prompt/constants.py`). The REST API has no endpoints that are only for prompts.
const IS_PROMPT = 'mlflow.prompt.is_prompt';
const TEMPLATE = 'mlflow.prompt.text';
const KIND = '_mlflow_prompt_type';

/**
 * Reads one version of a prompt from the MLflow Prompt Registry of an open-source tracking server,
 * by version number or by alias. It resolves to the template, the number of the version that it
 * loaded and the MLflow URI of that version, so that a run can record which prompt it ran: an alias
 * can move to another version, but a version never changes. It uses only ECMAScript and web APIs:
 * it needs `fetch`.
 *
 * A wrong option rejects with a `TypeError`, or with a `RangeError` for a `version` or a
 * `requestTimeoutMs` out of range, before any request. A request that fails rejects with an
 * `InfrastructureError`, for example with the status 404 for a version that does not exist. A name
 * that is a model and not a prompt, and a version that has no template, reject with an `Error`.
 */
export async function loadPrompt(options: LoadPromptOptions): Promise<Prompt> {
  const who = 'loadPrompt';
  rejectUnknownKeys(who, options, OPTIONS);
  const given = (options ?? {}) as Partial<Record<string, unknown>>;
  const { alias, version, name: nameOption } = given;

  if ((alias === undefined) === (version === undefined)) {
    throw new TypeError(`${who} needs exactly one of { alias } or { version }`);
  }
  const name = checkText(nameOption, 'name', who);
  const lookup =
    alias === undefined
      ? { version: checkVersion(version, who) }
      : { alias: checkText(alias, 'alias', who) };
  const settings = checkConnection(given, who);

  const api = new MlflowApi(settings.base, settings.token, settings.fetch, settings.timeoutMs);
  const found =
    'version' in lookup
      ? await api.modelVersion(name, lookup.version)
      : await api.modelVersionByAlias(name, lookup.alias);
  return promptOf(name, found);
}

function checkVersion(version: unknown, who: string): number {
  if (typeof version === 'number' && Number.isSafeInteger(version) && version >= 1) return version;
  throw new RangeError(`${who}: version must be an integer from 1, got ${describeValue(version)}`);
}

/** The prompt that a model version holds. Throws when the version is no prompt. */
function promptOf(name: string, { version, tags }: ModelVersion): Prompt {
  if (tags.get(IS_PROMPT)?.toLowerCase() !== 'true') {
    throw new Error(`mlflow: ${describeValue(name)} is registered as a model, not as a prompt`);
  }
  const shown = `version ${version} of ${describeValue(name)}`;
  const text = tags.get(TEMPLATE);
  if (text === undefined) throw new Error(`mlflow: ${shown} has no template (no tag ${TEMPLATE})`);
  const prompt: Prompt = {
    template: tags.get(KIND) === 'chat' ? messagesOf(text, shown) : text,
    version,
    uri: `prompts:/${name}/${version}`,
  };
  try {
    configText(prompt, 2); // The event and config objects enclose the prompt.
  } catch (error) {
    throw new Error(`mlflow: ${shown} cannot be stored in run config: ${errorMessage(error)}`);
  }
  return prompt;
}

/** The messages of a chat prompt, which MLflow stores as the JSON text of a list. */
function messagesOf(text: string, shown: string): Record<string, unknown>[] {
  let messages: unknown;
  try {
    messages = JSON.parse(text);
  } catch {
    // Text that is not JSON is the same problem as JSON that is no list of messages.
  }
  if (Array.isArray(messages) && messages.every(isPlainObject)) return messages;
  throw new Error(`mlflow: ${shown} is a chat prompt, but its template is not a list of messages`);
}
