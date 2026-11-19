import { optionNames } from '@trialkit/core/internal';
import { describeValue } from '@trialkit/core/util';
import {
  type Cassette,
  type CassetteIndex,
  type CassetteRequest,
  indexCassette,
  nextResponse,
} from './cassette.js';
import { headerNames, optionsObject, redactedNames } from './options.js';
import { isRequest, readRequest } from './request.js';
import { responseFrom } from './response.js';

export interface ReplayOptions {
  /**
   * The names of the request headers that are part of the request. Use the same names as when you
   * recorded. The option refuses a header that holds a credential, as the option of `recordingFetch`
   * does. Default: no header.
   */
  matchHeaders?: readonly string[] | undefined;
  /**
   * The names of the query parameters of the URL whose values are not part of the request: a
   * request is the same whatever value they have. Use the same names as when you recorded. A
   * request whose URL has a parameter that can hold a credential (`key`, `api_key`, `token`,
   * `access_token` or `sig`) is refused, unless this option names the parameter. Default: no
   * parameter.
   */
  redactQuery?: readonly string[] | undefined;
  /**
   * Text that ends the message of the 404 answer for a request without a recording. Say which
   * cassette this is and how to record it again, for example the command. Default: no text.
   */
  hint?: string | undefined;
}

const OPTIONS = optionNames<ReplayOptions>({ matchHeaders: true, redactQuery: true, hint: true });

const JSON_HEADERS = { 'content-type': 'application/json' };

/**
 * Returns a `fetch` that answers from `cassette` and never calls the network. A request gets the
 * first response that the cassette holds for it, and the next call of the same request gets the
 * next response, in the order of the recording. When the calls pass the number of recorded
 * responses, the answers start again from the first one. Each `replayFetch` counts its own calls.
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
  const who = 'replayFetch';
  const { matchHeaders, redactQuery, hint: hintOption } = optionsObject(options, who, OPTIONS);
  const names = headerNames(matchHeaders, who);
  const redacted = redactedNames(redactQuery, who);
  const hint = checkHint(hintOption, who);
  const index = indexCassette(cassette, who);
  const served = new Map<string, number>();

  return async (input, init) => {
    (init?.signal ?? (isRequest(input) ? input.signal : undefined))?.throwIfAborted();
    const { request, key } = await readRequest(input, init, names, redacted, who);
    const response = nextResponse(index.entries.get(key)?.responses, served, key);
    if (response === undefined) return notRecorded(request, index, names.length > 0, hint);
    return responseFrom(response);
  };
}

function checkHint(hint: unknown, who: string): string | undefined {
  if (hint === undefined) return undefined;
  if (typeof hint !== 'string' || hint.trim() === '') {
    throw new TypeError(`${who}: hint must be a non-empty string, got ${describeValue(hint)}`);
  }
  return hint;
}

/** The 404 answer for a request that the cassette does not hold. The message says what to do. */
function notRecorded(
  request: CassetteRequest,
  index: CassetteIndex,
  comparesHeaders: boolean,
  hint: string | undefined,
): Response {
  const message = [
    `No recording matches ${request.method} ${request.url}${shown(request)}.`,
    advice(request, index, comparesHeaders),
    hint,
  ]
    .filter((part) => part !== undefined)
    .join(' ');
  return new Response(JSON.stringify({ error: { message } }), {
    status: 404,
    headers: JSON_HEADERS,
  });
}

/** The start of the body of the request, for the message. */
function shown({ body, text }: CassetteRequest): string {
  if (body !== undefined) return ` with the body ${describeValue(body)}`;
  if (text !== undefined) return ` with the text ${describeValue(text)}`;
  return '';
}

/** What the cassette has for the request, and what to do, for the message. */
function advice(request: CassetteRequest, index: CassetteIndex, comparesHeaders: boolean): string {
  if (index.entries.size === 0) return 'The cassette has no recordings. Record the cassette first.';
  const changed =
    'The request changed since the recording. If that is on purpose, record the cassette again.';
  const known = index.countTarget(request);
  if (known === 0) {
    return `The cassette has no recording for this method and URL. The URL is part of the request: use the same base URL when you record and when you replay. ${changed}`;
  }
  const same = comparesHeaders ? 'the same body and header values' : 'the same body';
  const recordings = known === 1 ? '1 recording' : `${known} recordings`;
  return `The cassette has ${recordings} for this method and URL, and none has ${same}. ${changed}`;
}
