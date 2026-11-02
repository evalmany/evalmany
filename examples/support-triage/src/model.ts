import OpenAI from 'openai';

/** The `fetch` that a client uses to send requests. */
export type Fetch = typeof fetch;

/** A model the app can call: an OpenAI-compatible client and the model name to send. */
export interface ModelTarget {
  /** `<provider>:<model>`, for example `openrouter:deepseek/deepseek-v4.1-flash`. Recorded as the `model` label. */
  id: string;
  model: string;
  client: OpenAI;
}

export interface ModelOptions {
  /** Default: the global `fetch`. Evals give the client a `fetch` that records or replays the replies. */
  fetch?: Fetch | undefined;
}

interface Provider {
  baseURL: (env: NodeJS.ProcessEnv) => string | undefined;
  apiKey: string;
}

/**
 * Every provider here speaks the OpenAI Chat Completions API, so the app has one code path.
 * Databricks Unity Gateway serves governed model services (for example `system.ai.claude-sonnet-4-5`)
 * through its unified, OpenAI-compatible API.
 */
const PROVIDERS: Record<string, Provider> = {
  openai: { baseURL: () => undefined, apiKey: 'OPENAI_API_KEY' },
  openrouter: { baseURL: () => 'https://openrouter.ai/api/v1', apiKey: 'OPENROUTER_API_KEY' },
  databricks: {
    baseURL: ({ DATABRICKS_HOST }) =>
      DATABRICKS_HOST && `${DATABRICKS_HOST.replace(/\/$/, '')}/ai-gateway/mlflow/v1`,
    apiKey: 'DATABRICKS_TOKEN',
  },
  // Any other OpenAI-compatible server: vLLM, Ollama (`http://localhost:11434/v1`), LM Studio.
  compatible: { baseURL: ({ OPENAI_BASE_URL }) => OPENAI_BASE_URL, apiKey: 'OPENAI_API_KEY' },
};

/**
 * Builds a client for `<provider>:<model>` from environment variables. Throws when one is missing.
 * Without `options.fetch`, the client sends real requests.
 */
export function modelFromEnv(
  spec: string,
  env: NodeJS.ProcessEnv = process.env,
  { fetch }: ModelOptions = {},
): ModelTarget {
  const separator = spec.indexOf(':');
  const providerName = spec.slice(0, separator);
  const model = spec.slice(separator + 1);
  const provider = Object.hasOwn(PROVIDERS, providerName) ? PROVIDERS[providerName] : undefined;
  if (separator < 1 || !model || !provider) {
    throw new Error(
      `model "${spec}": use <provider>:<model>, provider one of ${Object.keys(PROVIDERS).join(', ')}`,
    );
  }
  const apiKey = env[provider.apiKey];
  const baseURL = provider.baseURL(env);
  if (!apiKey) throw new Error(`model "${spec}": set ${provider.apiKey}`);
  if (providerName !== 'openai' && !baseURL)
    throw new Error(`model "${spec}": set the base URL variable for ${providerName}`);
  // The SDK retries 429 and 5xx itself. Those are transport retries, not eval trials.
  const client = new OpenAI({ apiKey, baseURL, maxRetries: 2, ...(fetch && { fetch }) });
  return { id: spec, model, client };
}
