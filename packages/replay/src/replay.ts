import { optionNames } from '@trialkit/core/internal';
import { describeValue } from '@trialkit/core/util';
import { type Cassette, type CassetteRequest, indexCassette, nextResponse } from './cassette.js';
import { checkHint, headerNames, optionsObject, redactedNames, redactedPaths } from './options.js';
import { orderedRequests } from './request.js';
import { responseFrom } from './response.js';

/** Options of `replayFetch`. `cassetteFetch` takes the same ones. */
export interface ReplayOptions {
  /**
   * The names of the request headers that are part of the request. Use the same names as when you
   * recorded. The option refuses a header whose name can hold a credential, as the option of
   * `recordingFetch` does. Default: no header.
   */
  matchHeaders?: readonly string[] | undefined;
  /**
   * The names of the query parameters of the URL whose values are not part of the request: a
   * request is the same whatever value they have. Use the same names as when you recorded. A
   * request whose URL has a parameter whose name can hold a credential (`key`, `api_key`,
   * `client_secret`, `password`, `access_token`, `sig`; see `matchHeaders` of `recordingFetch`
   * for the rule) is refused, unless this option names the parameter. Default: no parameter.
   */
  redactQuery?: readonly string[] | undefined;
  /**
   * JSON paths of a JSON request body whose values are not part of the request: dot-separated keys
   * and array indexes, for example `metadata.request_id` or `messages.0.timestamp`. A request is the
   * same whatever value they have. A path that the body does not have changes nothing, and a body
   * that is not JSON is not changed. Use the same paths as when you recorded. Default: no path.
   */
  redactBody?: readonly string[] | undefined;
  /**
   * Text that ends the message of the 404 answer for a request without a recording, and for a
   * request whose recorded responses are used up. Say which cassette this is and how to record it
   * again, for example the command. Default: no text.
   */
  hint?: string | undefined;
}

const OPTIONS = optionNames<ReplayOptions>({
  matchHeaders: true,
  redactQuery: true,
  redactBody: true,
  hint: true,
});

/**
 * Returns a `fetch` that answers from `cassette` and never calls the network. A request gets the
 * first response that the cassette holds for it, and the next call of the same request gets the
 * next response, in the order of the recording. A call after the last recorded response gets a
 * 404 answer that says the recorded responses are used up: the run made more identical calls than
 * the recording, and answers that start again would hide that. Each `replayFetch` counts its own
 * calls.
 *
 * A whole-body response has its recorded status and JSON body. A streamed response has its
 * recorded status, headers and text chunks, in order and with no timing delay. A request that the
 * cassette does not hold gets a 404 response whose body is `{ "error": { "message": … } }`; the
 * message says which request has no recording.
 *
 * The function reads the cassette when you call `replayFetch`. A call with a signal that is already
 * aborted rejects, as `fetch` does.
 */
export function replayFetch(cassette: Cassette, options?: ReplayOptions): typeof globalThis.fetch {
  return createReplayFetch(cassette, options, 'replayFetch');
}

/** The Node setup replays with its own name in the errors. */
export function createReplayFetch(
  cassette: Cassette,
  options: ReplayOptions | undefined,
  who: string,
): typeof globalThis.fetch {
  const {
    matchHeaders,
    redactQuery,
    redactBody,
    hint: hintOption,
  } = optionsObject(options, who, OPTIONS);
  const names = headerNames(matchHeaders, who);
  const redacted = redactedNames(redactQuery, who);
  const redactedBody = redactedPaths(redactBody, who);
  const hint = checkHint(hintOption, who);
  const targets = new Map<string, number>();
  const entries = indexCassette(cassette, who, (entry, position, { method, url }) => {
    const target = `${method} ${url}`;
    targets.set(target, (targets.get(target) ?? 0) + 1);
    return { entry, position, seedLimit: entry.responses.length, next: 0 };
  });

  const dispatch = orderedRequests(names, redacted, redactedBody, who, ({ request, key }) => {
    const slot = entries.get(key);
    const response = nextResponse(slot);
    if (response !== undefined) return responseFrom(response);
    if (slot !== undefined) return usedUp(request, slot.seedLimit, hint);
    const known = targets.get(`${request.method} ${request.url}`) ?? 0;
    return notFound([
      `No recording matches ${request.method} ${request.url}${shown(request)}.`,
      advice(entries.size, known, names.length > 0),
      hint,
    ]);
  });
  return async (input, init) => {
    return dispatch(input, init);
  };
}

/** A 404 answer with the body `{ "error": { "message": … } }`, the shape that SDKs read. */
function notFound(parts: (string | undefined)[]): Response {
  const message = parts.filter((part) => part !== undefined).join(' ');
  return responseFrom({ status: 404, body: { error: { message } } });
}

/** The 404 answer for a request whose `recorded` responses are all used. */
function usedUp(request: CassetteRequest, recorded: number, hint: string | undefined): Response {
  return notFound([
    `No recorded response is left for ${request.method} ${request.url}${shown(request)}.`,
    `The recorded responses are used up: the cassette has ${recorded}, and the run made more identical calls than that. If that is on purpose, record the cassette again.`,
    hint,
  ]);
}

/** The start of the body of the request, for the message. */
function shown({ body, text, bodySha256 }: CassetteRequest): string {
  if (body !== undefined) return ` with the body ${describeValue(body)}`;
  if (text !== undefined) return ` with the text ${describeValue(text)}`;
  if (bodySha256 !== undefined) return ' with a binary body';
  return '';
}

/** What the cassette has for the request, and what to do, for the message. */
function advice(total: number, known: number, comparesHeaders: boolean): string {
  if (total === 0) {
    return 'The cassette has no recordings. If you are recording, close the recorder and create a new replayer.';
  }
  const changed =
    'The request changed since the recording. If that is on purpose, record the cassette again.';
  if (known === 0) {
    return `The cassette has no recording for this method and URL. The URL is part of the request: use the same base URL when you record and when you replay. ${changed}`;
  }
  const same = comparesHeaders ? 'the same body and header values' : 'the same body';
  const recordings = known === 1 ? '1 recording' : `${known} recordings`;
  return `The cassette has ${recordings} for this method and URL, and none has ${same}. ${changed}`;
}
