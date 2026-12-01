import { infrastructureError, isInfrastructureError } from '@trialkit/core';
import { errorMessage, isPlainObject } from '@trialkit/core/util';

interface Options {
  id: string;
  url: string;
  apiKey: string;
  body: unknown;
  send: typeof fetch;
  timeoutMs: number;
  signal: AbortSignal | undefined;
}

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

async function errorBody(response: Response): Promise<unknown> {
  const reader = response.body?.getReader();
  if (!reader) return undefined;
  const decoder = new TextDecoder();
  const chunks: string[] = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) return JSON.parse(chunks.join('') + decoder.decode());
      size += value.byteLength;
      if (size > 64 * 1024) return undefined;
      chunks.push(decoder.decode(value, { stream: true }));
    }
  } finally {
    await reader.cancel();
    reader.releaseLock();
  }
}

async function httpFailure(id: string, response: Response): Promise<never> {
  let raw: unknown;
  try {
    raw = await errorBody(response);
  } catch {
    // An unreadable error body does not change the HTTP status.
  }
  const detail = isPlainObject(raw) && isPlainObject(raw['error']) ? raw['error'] : {};
  const { type, message } = detail;
  const label = typeof type === 'string' && type ? type : response.statusText;
  const suffix = typeof message === 'string' && message ? `: ${message}` : '';
  throw infrastructureError(`${id}: HTTP ${response.status}${label ? ` ${label}` : ''}${suffix}`);
}

function retryable(response: Response): boolean {
  const hint = response.headers.get('x-should-retry');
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
  const { id, url, apiKey, send, timeoutMs, signal } = options;
  const body = JSON.stringify(options.body);
  const controller = new AbortController();
  let lastConnection: unknown;
  const { promise: stopped, reject } = Promise.withResolvers<never>();
  controller.signal.addEventListener('abort', () => reject(controller.signal.reason), {
    once: true,
  });
  const abort = () => controller.abort(signal?.reason);
  signal?.addEventListener('abort', abort, { once: true });
  if (signal?.aborted) abort();
  const timer = setTimeout(() => {
    controller.abort(
      infrastructureError(`${id}: no reply in ${timeoutMs} ms`, {
        ...(lastConnection !== undefined && { cause: lastConnection }),
      }),
    );
  }, timeoutMs);

  async function sendAttempt(attempt: number): Promise<Response | undefined> {
    try {
      return await send(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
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
      lastConnection = error;
      if (attempt >= 2)
        throw infrastructureError(`${id}: ${errorMessage(error)}`, { cause: error });
      await pause(retryDelay(undefined, attempt), controller.signal);
      return undefined;
    }
  }

  async function request(): Promise<unknown> {
    for (let attempt = 0; ; attempt++) {
      controller.signal.throwIfAborted();
      const response = await sendAttempt(attempt);
      if (response === undefined) continue;
      controller.signal.throwIfAborted();
      if (!response.ok && attempt < 2 && retryable(response)) {
        const delay = retryDelay(response.headers, attempt);
        await response.body?.cancel();
        await pause(delay, controller.signal);
        continue;
      }
      if (!response.ok) await httpFailure(id, response);
      let raw: unknown;
      try {
        raw = await response.json();
      } catch (error) {
        controller.signal.throwIfAborted();
        throw infrastructureError(`${id}: the reply is not JSON`, { cause: error });
      }
      controller.signal.throwIfAborted();
      return raw;
    }
  }

  try {
    return await Promise.race([request(), stopped]);
  } catch (error) {
    if (controller.signal.aborted || isInfrastructureError(error)) throw error;
    throw infrastructureError(`${id}: ${errorMessage(error)}`, { cause: error });
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', abort);
  }
}
