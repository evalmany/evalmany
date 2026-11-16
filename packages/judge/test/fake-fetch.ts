// A fake backend for a real `openai` client: the SDK builds the request and parses the reply,
// and only the HTTP call stays in the process. No network, no key, no fee.

/** One request that reached the fake `fetch`. */
export interface RecordedRequest {
  url: string;
  method: string;
  headers: Headers;
  /** The JSON body, parsed. */
  body: unknown;
  /** The signal that the SDK gave to `fetch`: the SDK links it to the caller's signal. */
  signal: AbortSignal | null | undefined;
}

export type Respond = (request: RecordedRequest) => Response | Promise<Response>;

export function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

/** A chat completion payload, as the OpenAI API sends it. */
export function chatCompletion(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'chatcmpl-test',
    object: 'chat.completion',
    created: 0,
    model: 'z-ai/glm-5.3-flash-2026-10-01',
    choices: [
      {
        index: 0,
        finish_reason: 'stop',
        message: { role: 'assistant', content: 'ok', refusal: null },
      },
    ],
    usage: { prompt_tokens: 12, completion_tokens: 5, total_tokens: 17 },
    ...overrides,
  };
}

/** A completion whose first choice has this message content. */
export function completionWithContent(content: string | null): Record<string, unknown> {
  return chatCompletion({
    choices: [
      {
        index: 0,
        finish_reason: 'stop',
        message: { role: 'assistant', content, refusal: null },
      },
    ],
  });
}

/** A `fetch` that records each request and answers with `respond` (default: a plain completion). */
export function fakeFetch(respond: Respond = () => jsonResponse(chatCompletion())) {
  const requests: RecordedRequest[] = [];
  const fetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const recorded: RecordedRequest = {
      url: input instanceof Request ? input.url : String(input),
      // Fetch normalizes standard methods, including the lowercase "post" used by OpenAI 4.
      method: new Request(input, init).method,
      headers: new Headers(init?.headers),
      body: JSON.parse(String(init?.body)),
      signal: init?.signal,
    };
    requests.push(recorded);
    return respond(recorded);
  };
  return { fetch, requests };
}

/** The one request that a test expects, or a failure that says how many arrived. */
export function onlyRequest(requests: readonly RecordedRequest[]): RecordedRequest {
  const [first] = requests;
  if (requests.length !== 1 || !first) {
    throw new Error(`expected 1 request, got ${requests.length}`);
  }
  return first;
}
