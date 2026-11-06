// An HTTP server on 127.0.0.1 that answers one OpenAI chat-completions route.
// Each scripted prompt gets the replies in src/replies.ts, in order, once each.
// A later call for that prompt is an HTTP error, which a cassette does not keep.
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import {
  CYCLE_PROMPT,
  CYCLE_REPLIES,
  modelName,
  OTHER_PROMPT,
  OTHER_REPLIES,
  userPrompt,
} from './replies.ts';

const CHAT_PATH = '/v1/chat/completions';

/** Body of the 404 the server sends when it has already given the scripted replies. */
export const NO_FURTHER_REPLY = 'The local server has no further scripted reply for this prompt.';

export interface Backend {
  /** For example `http://127.0.0.1:41234`. The cassette does not store this origin. */
  origin: string;
  /** POST /v1/chat/completions requests the server has taken, including error replies. */
  readonly requests: number;
  close(): Promise<void>;
}

const SCRIPTED = new Map<string, readonly string[]>([
  [CYCLE_PROMPT, CYCLE_REPLIES],
  [OTHER_PROMPT, OTHER_REPLIES],
]);

/** Starts the server on a free port. Close it when the recording is done. */
export function startBackend(): Promise<Backend> {
  const stats = { requests: 0 };
  const seen = new Map<string, number>();
  const server = createServer((request, response) => {
    void handle(request, response, seen, stats).catch(() => {
      response.destroy();
    });
  });
  return new Promise((resolve, reject) => {
    const onError = (error: Error): void => {
      reject(error);
    };
    server.once('error', onError);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', onError);
      const address = server.address();
      if (address === null || typeof address === 'string') {
        server.close();
        reject(new Error('The replay backend did not bind a TCP port.'));
        return;
      }
      resolve({
        origin: `http://127.0.0.1:${address.port}`,
        get requests() {
          return stats.requests;
        },
        close: () => closeServer(server),
      });
    });
  });
}

interface Stats {
  requests: number;
}

async function handle(
  request: IncomingMessage,
  response: ServerResponse,
  seen: Map<string, number>,
  stats: Stats,
): Promise<void> {
  try {
    if (!isChatPost(request)) {
      writeJson(response, 404, {
        error: { message: 'The local server only answers POST /v1/chat/completions.' },
      });
      return;
    }
    stats.requests += 1;
    const decided = decide(JSON.parse(await readBody(request)) as unknown, seen);
    if (!decided.ok) {
      writeJson(response, decided.status, { error: { message: decided.message } });
      return;
    }
    writeJson(response, 200, completion(decided.model, decided.reply));
  } catch {
    if (!response.headersSent) {
      writeJson(response, 400, {
        error: { message: 'The local server could not read the request.' },
      });
    }
  }
}

function isChatPost(request: IncomingMessage): boolean {
  return request.method === 'POST' && requestPath(request.url ?? '') === CHAT_PATH;
}

function requestPath(url: string): string {
  let target = url;
  if (url.startsWith('http://') || url.startsWith('https://')) {
    try {
      target = new URL(url).pathname;
    } catch {
      return '';
    }
  }
  const query = target.indexOf('?');
  return query === -1 ? target : target.slice(0, query);
}

type Decision =
  | { ok: true; model: string; reply: string }
  | { ok: false; status: number; message: string };

function decide(body: unknown, seen: Map<string, number>): Decision {
  const model = modelName(body);
  const prompt = userPrompt(body);
  if (model === undefined || prompt === undefined) {
    return {
      ok: false,
      status: 400,
      message: 'The local server expects a model and a user message.',
    };
  }
  if (!SCRIPTED.has(prompt)) {
    return {
      ok: false,
      status: 404,
      message: 'The local server has no scripted reply for this prompt.',
    };
  }
  const reply = takeReply(seen, prompt);
  if (reply === undefined) return { ok: false, status: 404, message: NO_FURTHER_REPLY };
  return { ok: true, model, reply };
}

/** The next scripted reply for this prompt, or `undefined` when none remain. */
function takeReply(seen: Map<string, number>, prompt: string): string | undefined {
  const replies = SCRIPTED.get(prompt);
  if (replies === undefined) return undefined;
  const index = seen.get(prompt) ?? 0;
  const reply = replies[index];
  if (reply === undefined) return undefined;
  seen.set(prompt, index + 1);
  return reply;
}

/** A chat completion the OpenAI client accepts. The fields are fixed, not measured usage. */
function completion(model: string, content: string) {
  return {
    id: 'chatcmpl-local',
    object: 'chat.completion',
    created: 0,
    model,
    choices: [
      {
        index: 0,
        finish_reason: 'stop',
        message: { role: 'assistant', content, refusal: null },
      },
    ],
    usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
  };
}

function readBody(request: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => {
      chunks.push(chunk);
    });
    request.on('end', () => {
      resolve(Buffer.concat(chunks).toString('utf8'));
    });
    request.on('error', reject);
  });
}

function writeJson(response: ServerResponse, status: number, body: unknown): void {
  response.writeHead(status, {
    'content-type': 'application/json',
    connection: 'close',
  });
  response.end(JSON.stringify(body));
}

function closeServer(server: Server): Promise<void> {
  return new Promise((resolve, reject) => {
    server.close((error) => {
      if (error) reject(error);
      else resolve();
    });
    // close() waits for idle keep-alive sockets. Drop them so the process can exit.
    server.closeAllConnections();
  });
}
