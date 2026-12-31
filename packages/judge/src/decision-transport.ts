import { infrastructureError, isInfrastructureError } from '@evalmany/core';
import { redactDiagnostic, redactError } from '@evalmany/core/internal';
import { errorMessage, isPlainObject } from '@evalmany/core/util';

interface RequestOptions {
  id: string;
  url: string;
  baseURL: string;
  apiKey: string;
  send: typeof fetch;
  timeoutMs: number;
  signal: AbortSignal | undefined;
  maxReplyBytes?: number;
}

type Options = RequestOptions &
  ({ body: unknown; contentType?: undefined } | { body: Uint8Array; contentType: string });

const CONNECTION_CODES: readonly string[] = [
  'ECONNRESET',
  'ECONNREFUSED',
  'ECONNABORTED',
  'ETIMEDOUT',
  'ENOTFOUND',
  'EAI_AGAIN',
  'EPIPE',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'UND_ERR_SOCKET',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
];

function connectionFailure(error: unknown): boolean {
  try {
    if (
      typeof error !== 'object' ||
      error === null ||
      Object.getPrototypeOf(error) !== TypeError.prototype
    )
      return false;
    const code = 'code' in error ? error.code : undefined;
    if (typeof code === 'string' && CONNECTION_CODES.includes(code)) return true;
    const cause = 'cause' in error ? error.cause : undefined;
    const causeCode =
      typeof cause === 'object' && cause !== null && 'code' in cause ? cause.code : undefined;
    return typeof causeCode === 'string' && CONNECTION_CODES.includes(causeCode);
  } catch {
    return false;
  }
}

function explicitInfrastructure(error: unknown): boolean {
  try {
    return (
      typeof error === 'object' &&
      error !== null &&
      'name' in error &&
      error.name === 'InfrastructureError' &&
      isInfrastructureError(error)
    );
  } catch {
    return false;
  }
}

const OVER_CAP = Symbol('oversized response');

async function boundedJson(
  response: Response,
  limit: number,
  signal: AbortSignal,
  fatal = false,
): Promise<unknown> {
  signal.throwIfAborted();
  const reader = response.body?.getReader();
  if (!reader) return undefined;
  const decoder = new TextDecoder('utf-8', { fatal });
  const chunks: string[] = [];
  let size = 0;
  const cancel = () => {
    // A custom stream can leave its cancellation promise pending.
    void reader.cancel().catch(() => {});
  };
  signal.addEventListener('abort', cancel, { once: true });
  try {
    while (true) {
      const { done, value } = await reader.read();
      signal.throwIfAborted();
      if (done) return JSON.parse(chunks.join('') + decoder.decode());
      size += value.byteLength;
      if (size > limit) return OVER_CAP;
      chunks.push(decoder.decode(value, { stream: true }));
    }
  } finally {
    signal.removeEventListener('abort', cancel);
    if (!signal.aborted) cancel();
    reader.releaseLock();
  }
}

/** Hides the key in the `error` objects that `chatProviderError` quotes: the reply's and the first choice's. */
function redactReplyErrors(raw: unknown, apiKey: string): void {
  if (!isPlainObject(raw)) return;
  const choices = raw['choices'];
  const first = Array.isArray(choices) ? choices[0] : undefined;
  for (const holder of [raw['error'], isPlainObject(first) ? first['error'] : undefined]) {
    if (!isPlainObject(holder)) continue;
    for (const field of ['type', 'code', 'message']) {
      const value = holder[field];
      if (typeof value === 'string') holder[field] = redactDiagnostic(value, apiKey);
    }
  }
}

async function httpFailure(
  id: string,
  response: Response,
  controller: AbortController,
  baseURL: string,
): Promise<never> {
  const { signal } = controller;
  let raw: unknown;
  try {
    raw = await boundedJson(response, 64 * 1024, signal);
  } catch {
    // An unreadable error body does not change the HTTP status.
  }
  signal.throwIfAborted();
  const error = httpRejection(id, response, baseURL, raw);
  if (raw === OVER_CAP) controller.abort(error);
  throw error;
}

function httpRejection(id: string, response: Response, baseURL: string, raw?: unknown): Error {
  const detail = isPlainObject(raw) && isPlainObject(raw['error']) ? raw['error'] : {};
  const { type, message } = detail;
  const label = typeof type === 'string' && type ? type : response.statusText;
  const suffix = typeof message === 'string' && message ? `: ${message}` : '';
  const hint =
    response.status === 404 && /^\/*$/u.test(new URL(baseURL).pathname)
      ? ' Check the API base URL: your provider may require a version path such as /v1.'
      : '';
  return infrastructureError(
    `${id}: HTTP ${response.status}${label ? ` ${label}` : ''}${suffix}${hint}`,
  );
}

async function successJson(
  response: Response,
  { id, maxReplyBytes }: Options,
  signal: AbortSignal,
): Promise<unknown> {
  let raw: unknown;
  try {
    raw =
      maxReplyBytes === undefined || response.body === null
        ? await response.json()
        : await boundedJson(response, maxReplyBytes, signal, true);
  } catch (error) {
    signal.throwIfAborted();
    throw infrastructureError(`${id}: the reply is not JSON`, { cause: error });
  }
  signal.throwIfAborted();
  return raw;
}

function retryable(response: Response): boolean {
  const hint = response.headers.get('x-should-retry')?.toLowerCase();
  if (hint === 'false') return false;
  return hint === 'true' || [408, 409, 429].includes(response.status) || response.status >= 500;
}

function retryDelay(headers: Headers | undefined, attempt: number): number {
  let seconds: number | undefined;
  const milliseconds = headers?.get('retry-after-ms')?.trim();
  const parsedMilliseconds = milliseconds ? Number(milliseconds) : NaN;
  if (Number.isFinite(parsedMilliseconds) && parsedMilliseconds > 0)
    seconds = parsedMilliseconds / 1000;
  else {
    const after = headers?.get('retry-after');
    if (after != null) {
      seconds = Number(after);
      if (!Number.isFinite(seconds)) seconds = (Date.parse(after) - Date.now()) / 1000;
    }
  }
  if (seconds !== undefined && Number.isFinite(seconds) && seconds > 0 && seconds <= 60)
    return seconds * 1000;
  return Math.min(0.5 * 2 ** attempt, 8) * (1 - 0.25 * Math.random()) * 1000;
}

function pause(milliseconds: number, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  const { promise, resolve, reject } = Promise.withResolvers<void>();
  const abort = () => {
    clearTimeout(timer);
    reject(signal.reason);
  };
  const timer = setTimeout(() => {
    signal.removeEventListener('abort', abort);
    resolve();
  }, milliseconds);
  signal.addEventListener('abort', abort, { once: true });
  return promise;
}

/** One deadline includes all attempts, response reads and retry delays. */
export async function decisionPost(options: Options): Promise<unknown> {
  const { id, url, baseURL, apiKey, send, timeoutMs, signal } = options;
  const { contentType } = options;
  // Plain `Uint8Array` keeps the emitted declaration readable by TypeScript 5.4; fetch accepts it.
  const body =
    contentType === undefined
      ? JSON.stringify(options.body)
      : (options.body as Uint8Array<ArrayBuffer>);
  const controller = new AbortController();
  let lastFailure: unknown;
  const { promise: stopped, reject } = Promise.withResolvers<never>();
  controller.signal.addEventListener('abort', () => reject(controller.signal.reason), {
    once: true,
  });
  const abort = () => controller.abort(signal?.reason);
  signal?.addEventListener('abort', abort, { once: true });
  if (signal?.aborted) abort();
  const deadline = performance.now() + timeoutMs;
  const expire = () =>
    controller.abort(
      infrastructureError(`${id}: no reply in ${timeoutMs} ms`, {
        cause: lastFailure ?? new DOMException('model request timed out', 'TimeoutError'),
      }),
    );
  const timer = setTimeout(expire, timeoutMs);

  async function sendAttempt(attempt: number): Promise<Response | undefined> {
    try {
      return await send(url, {
        method: 'POST',
        headers: {
          'Content-Type': contentType ?? 'application/json',
          Authorization: `Bearer ${apiKey}`,
        },
        body,
        signal: controller.signal,
        redirect: 'error',
      });
    } catch (error) {
      controller.signal.throwIfAborted();
      if (!connectionFailure(error)) {
        if (explicitInfrastructure(error)) throw error;
        throw infrastructureError(`${id}: ${errorMessage(error)}`, { cause: error });
      }
      lastFailure = error;
      if (attempt >= 2)
        throw infrastructureError(`${id}: ${errorMessage(error)}`, { cause: error });
      await pause(retryDelay(undefined, attempt), controller.signal);
      return undefined;
    }
  }

  async function readSuccess(response: Response): Promise<unknown> {
    let reply: unknown;
    try {
      reply = await successJson(response, options, controller.signal);
      if (reply === OVER_CAP)
        throw infrastructureError(`${id}: the reply exceeds ${options.maxReplyBytes} bytes`);
    } catch (error) {
      controller.signal.throwIfAborted();
      lastFailure = error;
      if (performance.now() >= deadline) expire();
      else if (reply === OVER_CAP) controller.abort(error);
      controller.signal.throwIfAborted();
      throw error;
    }
    redactReplyErrors(reply, apiKey);
    return reply;
  }

  async function request(): Promise<unknown> {
    for (let attempt = 0; ; attempt++) {
      controller.signal.throwIfAborted();
      const response = await sendAttempt(attempt);
      if (response === undefined) continue;
      controller.signal.throwIfAborted();
      if (!response.ok) {
        lastFailure = httpRejection(id, response, baseURL);
        if (attempt >= 2 || !retryable(response))
          await httpFailure(id, response, controller, baseURL);
        const delay = retryDelay(response.headers, attempt);
        void response.body?.cancel().catch(() => {});
        await pause(delay, controller.signal);
        continue;
      }
      return readSuccess(response);
    }
  }

  try {
    return await Promise.race([request(), stopped]);
  } catch (error) {
    if (controller.signal.aborted && !isInfrastructureError(error)) throw error;
    // Every error leaves here through one redaction, whoever made it.
    throw redactError(
      isInfrastructureError(error)
        ? error
        : infrastructureError(`${id}: ${errorMessage(error)}`, { cause: error }),
      apiKey,
    );
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', abort);
  }
}
