// The note router as an HTTP service: the interface a black-box eval calls.
//
//   GET  /health   200 {"status":"ok"}
//   POST /route    {"note":"<text>"}  ->  200 {"queue","urgency","title"}
//
// Every response carries `x-request-id`. The service has no route and no response field that exists
// only for a test: the eval reads this JSON, and the scorers judge the values.
import { randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { fakeModel, type NoteModel, readModelRoute } from './model.ts';

/** A note is a few paragraphs. A larger body is a mistake, and the router does not need it. */
const MAX_BODY_BYTES = 64 * 1024;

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

export interface RunningServer {
  /** The base URL, `http://127.0.0.1:<port>`. */
  url: string;
  /** Stops listening and closes the open connections. A second call does nothing. */
  close(): Promise<void>;
}

/** Starts the service on 127.0.0.1. Port 0, the default, takes a free port. */
export async function startRouter(
  port = 0,
  model: NoteModel = fakeModel(),
): Promise<RunningServer> {
  const server = createRouter(model);
  const listening = Promise.withResolvers<void>();
  server.once('error', listening.reject);
  // 127.0.0.1, not localhost: localhost can resolve to ::1 while this socket is IPv4.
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
    close: () => closeServer(server),
  };
}

function createRouter(model: NoteModel): Server {
  return createServer((req, res) => {
    const requestId = randomUUID();
    res.setHeader('x-request-id', requestId);
    answer(req, res, model).catch((error: unknown) => {
      if (res.headersSent) {
        res.destroy();
        return;
      }
      const message = error instanceof Error ? error.message : 'unknown error';
      process.stderr.write(`request ${requestId} failed: ${message}\n`);
      send(res, 500, { error: 'internal error' });
    });
  });
}

function closeServer(server: Server): Promise<void> {
  if (!server.listening) return Promise.resolve();
  const closed = Promise.withResolvers<void>();
  server.close((error) => (error ? closed.reject(error) : closed.resolve()));
  // A kept-alive connection (`fetch` has one) would hold `close` back.
  server.closeAllConnections();
  return closed.promise;
}

async function answer(req: IncomingMessage, res: ServerResponse, model: NoteModel): Promise<void> {
  try {
    const path = req.url?.split('?', 1)[0];
    if (path === '/health') {
      allow(req, 'GET');
      send(res, 200, { status: 'ok' });
    } else if (path === '/route') {
      allow(req, 'POST');
      await handleRoute(req, res, model);
    } else {
      throw new HttpError(404, 'not found');
    }
  } catch (error) {
    if (!(error instanceof HttpError)) throw error;
    send(res, error.status, { error: error.message }, error.headers);
  }
}

/** `POST /route`. A model failure is a 502. The client classifies that as infrastructure. */
async function handleRoute(
  req: IncomingMessage,
  res: ServerResponse,
  model: NoteModel,
): Promise<void> {
  const note = readNote(await readBody(req));
  const controller = new AbortController();
  const onClose = () => controller.abort();
  res.on('close', onClose);
  let text: string;
  try {
    text = await model.complete(note, controller.signal);
  } catch {
    if (!controller.signal.aborted) throw new HttpError(502, 'the model call failed');
    return;
  } finally {
    res.off('close', onClose);
  }
  if (controller.signal.aborted) return;
  try {
    send(res, 200, readModelRoute(text));
  } catch (error) {
    const message = error instanceof Error ? error.message : 'the model call failed';
    throw new HttpError(502, message);
  }
}

function allow(req: IncomingMessage, method: string): void {
  if (req.method !== method) throw new HttpError(405, `use ${method}`, { allow: method });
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

/** The note text, unchanged. Empty text is a bad request, not a route to `other`. */
function readNote(body: string): string {
  let value: unknown;
  try {
    value = JSON.parse(body);
  } catch {
    throw new HttpError(400, 'the body is not JSON');
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value) || !('note' in value)) {
    throw new HttpError(400, 'the body must be {"note":"<text>"}');
  }
  const { note } = value;
  if (typeof note !== 'string' || note.trim() === '') {
    throw new HttpError(400, 'the body must be {"note":"<text>"}');
  }
  return note;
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
