import { isPlainObject } from '@trialkit/core/util';
import { type Cassette, type CassetteResponse, indexCassette } from './cassette.js';
import { checkFunction, headerNames, optionsObject, redactedNames } from './options.js';
import { readRequest } from './request.js';

export interface RecordingOptions {
  /**
   * The names of the request headers that make a request different: a recorded response answers
   * only a request that has the same value for each of them. The cassette keeps these values, so
   * the option refuses a header that holds a credential: `authorization`, `proxy-authorization`,
   * `x-api-key`, `api-key` and `cookie`. Use the same names when you replay. Default: no header.
   * Then a header that changes between the recording and the replay (`authorization`, `x-api-key`)
   * and a header that an SDK adds (`user-agent`, `x-stainless-retry-count`) do not change the
   * request.
   */
  matchHeaders?: readonly string[];
  /**
   * The names of the query parameters of the URL whose values the cassette must not keep. The
   * cassette keeps `REDACTED` as the value, and a replay with the same names finds the request
   * whatever the value is. A request whose URL has a parameter that can hold a credential (`key`,
   * `api_key`, `token`, `access_token` or `sig`; case, `_` and `-` do not count) is refused, unless
   * this option names the parameter. Use the same names when you replay. Default: no parameter.
   */
  redactQuery?: readonly string[];
  /**
   * Called with the cassette after each response that the cassette gets, before `recordingFetch`
   * gives the response to its caller. Write the cassette here, for example with `saveCassette` of
   * `@trialkit/replay/node`, so that no recording is lost when the run ends early. The function can
   * run again before an earlier call has ended, when the app makes calls at the same time. A
   * function that throws, or rejects, makes the call of `fetch` reject. Default: nothing is called.
   */
  save?: (cassette: Cassette) => void | Promise<void>;
}

/**
 * Wraps `fetch` and adds each response that it gets to `cassette`, with its request. The wrapper
 * gives every response to its caller as `fetch` returned it. It records a response when the status
 * is 2xx, the `content-type` is JSON, and the body has no `error` member (an `error` that is `null`
 * does not count). It records nothing else: an error response, a stream and a body that is not JSON
 * go to the caller and stay out of the cassette. The caller therefore retries as it does in a live
 * run, and no error replays for ever.
 *
 * A request that the cassette already holds adds its response to the entry of that request, after
 * the responses that the entry has. Give an empty cassette (`[]`) to record from scratch. Do not
 * change the cassette while the wrapper is in use, and give one wrapper to every client that
 * records into the same cassette.
 */
export function recordingFetch(
  fetch: typeof globalThis.fetch,
  cassette: Cassette,
  options?: RecordingOptions,
): typeof globalThis.fetch {
  const who = 'recordingFetch';
  checkFunction(fetch, 'fetch', who);
  const { matchHeaders, redactQuery, save: saveOption } = optionsObject(options, who);
  const names = headerNames(matchHeaders, who);
  const redacted = redactedNames(redactQuery, who);
  if (saveOption !== undefined) checkFunction(saveOption, 'save', who);
  const save = saveOption as RecordingOptions['save'];
  const { entries } = indexCassette(cassette, who);

  return async (input, init) => {
    // Read the request first: a body that a cassette cannot keep fails before the call costs money.
    const { request, key } = await readRequest(input, init, names, redacted, who);
    const response = await fetch(input, init);
    const recorded = await recordable(response);
    if (recorded !== undefined) {
      let entry = entries.get(key);
      if (entry === undefined) {
        entry = { request, responses: [] };
        entries.set(key, entry);
        cassette.push(entry);
      }
      entry.responses.push(recorded);
      await save?.(cassette);
    }
    return response;
  };
}

/**
 * The part of a response that the cassette keeps, or `undefined` for a response that it does not
 * record. It reads a copy of the body, so that the caller gets the response with its body unread. It
 * does not touch a response that is not JSON: a stream reaches its caller while it arrives.
 */
async function recordable(response: Response): Promise<CassetteResponse | undefined> {
  if (!(response.ok && isJson(response.headers.get('content-type')))) return undefined;
  let body: unknown;
  try {
    body = JSON.parse(await response.clone().text());
  } catch {
    // A body that is not JSON, or one that the network cut off: the caller sees it when it reads.
    return undefined;
  }
  // Some servers send an error with status 200. A recorded error would replay for ever.
  if (carriesError(body)) return undefined;
  return { status: response.status, body };
}

/** True for a JSON object with an `error` member that is not `null`. */
function carriesError(body: unknown): boolean {
  if (!isPlainObject(body)) return false;
  const { error } = body;
  return error !== undefined && error !== null;
}

/** True for `application/json` and the types that end in `+json`, with or without parameters. */
function isJson(contentType: string | null): boolean {
  const type = (contentType ?? '').split(';', 1)[0]?.trim().toLowerCase() ?? '';
  return type === 'application/json' || type.endsWith('+json');
}
