// The triage step as an HTTP service: the interface that a black-box eval calls.
//
//   GET  /health   200 {"status":"ok"}
//   POST /triage   {"ticket":"<text>"}  ->  200 {"category":…,"priority":…,"summary":…}
//
// The service gives the ticket to `triageTicket` exactly as it got it. So the model receives the
// same request from the service as from the component eval, and one recording replays for both.
// Every response has an `x-request-id` header. The service logs a failed request with that id, so a
// person can find the cause of a 502 that an eval recorded.
import { randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { ModelTarget } from './model.ts';
import { triageTicket } from './triage.ts';

/** A ticket is a few paragraphs. A larger body is a mistake, and the model would bill for it. */
const MAX_BODY_BYTES = 64 * 1024;

/** What a request needs from the model target: the client and the model name. */
export type ServiceTarget = Pick<ModelTarget, 'client' | 'model'>;

type ErrorHandler = (requestId: string, error: unknown) => void;

export interface ServerOptions {
  /**
   * Called when a request fails for a reason that the caller did not cause (the model call failed),
   * with the id of the response. Default: one line on the standard error stream.
   */
  onError?: ErrorHandler;
}

/** The answer to a request that cannot succeed. */
class HttpError extends Error {
  status: number;
  headers: Record<string, string>;

  constructor(status: number, message: string, headers: Record<string, string> = {}) {
    super(message);
    this.status = status;
    this.headers = headers;
  }
}

/** The service as a Node.js server that does not listen yet. */
function createTriageServer(
  target: ServiceTarget,
  { onError = logError }: ServerOptions = {},
): Server {
  return createServer((req, res) => {
    const requestId = randomUUID();
    res.setHeader('x-request-id', requestId);
    answer(req, res, target, onError, requestId).catch((error: unknown) => {
      // `answer` handles the failures that it expects. Anything else is a bug in the service.
      onError(requestId, error);
      if (res.headersSent) res.destroy();
      else send(res, 500, { error: 'internal error' });
    });
  });
}

export interface RunningServer {
  /** The base URL, `http://127.0.0.1:<port>`. */
  url: string;
  /** Stops listening and closes the open connections. */
  close(): Promise<void>;
}

/** Starts the service on the loopback interface. Port 0, the default, takes a free port. */
export async function startTriageServer(
  target: ServiceTarget,
  { port = 0, ...options }: ServerOptions & { port?: number } = {},
): Promise<RunningServer> {
  const server = createTriageServer(target, options);
  const listening = Promise.withResolvers<void>();
  server.once('error', listening.reject);
  server.listen(port, '127.0.0.1', () => {
    server.off('error', listening.reject);
    listening.resolve();
  });
  await listening.promise;

  const address = server.address();
  if (typeof address !== 'object' || address === null) {
    throw new Error('the service does not listen on a TCP port');
  }
  return {
    url: `http://127.0.0.1:${address.port}`,
    close() {
      if (!server.listening) return Promise.resolve();
      const closed = Promise.withResolvers<void>();
      server.close((error) => (error ? closed.reject(error) : closed.resolve()));
      // A client with a kept-alive connection (`fetch` has one) would hold `close` back.
      server.closeAllConnections();
      return closed.promise;
    },
  };
}

async function answer(
  req: IncomingMessage,
  res: ServerResponse,
  target: ServiceTarget,
  onError: ErrorHandler,
  requestId: string,
): Promise<void> {
  try {
    const route = req.url?.split('?', 1)[0];
    if (route === '/health') {
      allow(req, 'GET');
      send(res, 200, { status: 'ok' });
    } else if (route === '/triage') {
      allow(req, 'POST');
      await handleTriage(req, res, target, onError, requestId);
    } else {
      throw new HttpError(404, 'not found');
    }
  } catch (error) {
    if (!(error instanceof HttpError)) throw error;
    send(res, error.status, { error: error.message }, error.headers);
  }
}

function allow(req: IncomingMessage, method: string): void {
  if (req.method !== method) throw new HttpError(405, `use ${method}`, { allow: method });
}

async function handleTriage(
  req: IncomingMessage,
  res: ServerResponse,
  target: ServiceTarget,
  onError: ErrorHandler,
  requestId: string,
): Promise<void> {
  const ticket = readTicket(await readBody(req));
  // A caller that goes away does not need the answer, so the model call stops with it.
  const controller = new AbortController();
  res.on('close', () => controller.abort());
  try {
    const { triage } = await triageTicket(ticket, { ...target, signal: controller.signal });
    send(res, 200, triage);
  } catch (error) {
    // A call that the caller cancelled is not a failure of the service.
    if (!controller.signal.aborted) onError(requestId, error);
    // The reason stays in the log: the error text of a model call can name the provider and the account.
    throw new HttpError(502, 'the model call failed');
  }
}

/** The body as text. A body over the limit is read to its end, not kept, and then refused. */
function readBody(req: IncomingMessage): Promise<string> {
  const { promise, resolve, reject } = Promise.withResolvers<string>();
  const chunks: Buffer[] = [];
  let size = 0;
  req.on('data', (chunk: Buffer) => {
    size += chunk.length;
    if (size <= MAX_BODY_BYTES) chunks.push(chunk);
  });
  req.on('end', () => {
    if (size > MAX_BODY_BYTES) reject(new HttpError(413, 'the body is too large'));
    else resolve(Buffer.concat(chunks).toString('utf8'));
  });
  // A caller that goes away in the middle of the body closes the request without an `end`.
  const unreadable = () => reject(new HttpError(400, 'the body could not be read'));
  req.on('error', unreadable);
  req.on('close', unreadable);
  return promise;
}

/** The ticket text, unchanged. */
function readTicket(body: string): string {
  let value: unknown;
  try {
    value = JSON.parse(body);
  } catch {
    throw new HttpError(400, 'the body is not JSON');
  }
  const ticket =
    typeof value === 'object' && value !== null && 'ticket' in value ? value.ticket : undefined;
  if (typeof ticket !== 'string' || ticket.trim() === '') {
    throw new HttpError(400, 'the body must be {"ticket": "<text>"}');
  }
  return ticket;
}

function send(
  res: ServerResponse,
  status: number,
  body: unknown,
  headers: Record<string, string> = {},
): void {
  res.writeHead(status, { 'content-type': 'application/json', ...headers });
  res.end(JSON.stringify(body));
}

function logError(requestId: string, error: unknown): void {
  const message = error instanceof Error ? error.message : 'unknown error';
  process.stderr.write(`request ${requestId} failed: ${message}\n`);
}
