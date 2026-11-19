// An OpenAI-compatible server with scripted replies, used only to make the offline cassette.
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { AGENT_MODEL, JUDGE_MODEL } from './agent.ts';

function scriptedReply(body: unknown): object {
  if (typeof body !== 'object' || body === null) throw new Error('Expected a request object.');
  const { model, messages } = body as Record<string, unknown>;
  if (!Array.isArray(messages)) throw new Error('Expected messages.');
  if (model === JUDGE_MODEL) {
    return completion(model, {
      role: 'assistant',
      content: JSON.stringify({ pass: true, reason: 'The recorded tools show an escalation.' }),
    });
  }
  if (model !== AGENT_MODEL) throw new Error('Unexpected model.');
  const user = messages.find((message: { role?: string }) => message.role === 'user') as
    | { content?: unknown }
    | undefined;
  if (typeof user?.content !== 'string') throw new Error('Expected a user request.');
  const orderId = user.content.includes('A-100') ? 'A-100' : 'A-200';
  if (!user.content.includes(orderId)) throw new Error('Unexpected order.');
  const toolCount = messages.filter((message: { role?: string }) => message.role === 'tool').length;
  const lookups = orderId === 'A-100' ? 1 : 3;
  if (toolCount <= lookups) {
    const name = toolCount < lookups ? 'lookupOrder' : 'escalate';
    return completion(model, {
      role: 'assistant',
      content: null,
      tool_calls: [
        {
          id: `call-${toolCount + 1}`,
          type: 'function',
          function: { name, arguments: JSON.stringify({ orderId }) },
        },
      ],
    });
  }
  if (toolCount === lookups + 1) {
    return completion(model, { role: 'assistant', content: `Order ${orderId} was escalated.` });
  }
  throw new Error('The script has no further reply.');
}

function completion(model: string, message: object): object {
  const finish = 'tool_calls' in message ? 'tool_calls' : 'stop';
  return {
    id: 'chatcmpl-local',
    object: 'chat.completion',
    created: 0,
    model,
    choices: [{ index: 0, finish_reason: finish, message }],
    usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
  };
}

async function respond(request: IncomingMessage, response: ServerResponse): Promise<void> {
  if (request.method !== 'POST' || request.url !== '/api/v1/chat/completions') {
    response.writeHead(404).end();
    return;
  }
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(Buffer.from(chunk as Uint8Array));
  try {
    const reply = scriptedReply(JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown);
    response.writeHead(200, { 'content-type': 'application/json', connection: 'close' });
    response.end(JSON.stringify(reply));
  } catch (error) {
    response.writeHead(400, { 'content-type': 'application/json', connection: 'close' });
    response.end(JSON.stringify({ error: { message: String(error) } }));
  }
}

export function startFakeServer(): Promise<{ origin: string; close: () => Promise<void> }> {
  const server = createServer((request, response) => {
    void respond(request, response).catch((error: unknown) => response.destroy(error as Error));
  });
  const { promise, resolve, reject } = Promise.withResolvers<{
    origin: string;
    close: () => Promise<void>;
  }>();
  server.once('error', reject);
  server.listen(0, '127.0.0.1', () => {
    const address = server.address();
    if (address === null || typeof address === 'string') {
      server.close();
      reject(new Error('The fake server did not bind a port.'));
      return;
    }
    resolve({
      origin: `http://127.0.0.1:${address.port}`,
      close: () => {
        const closed = Promise.withResolvers<void>();
        server.close((error) => {
          if (error) closed.reject(error);
          else closed.resolve();
        });
        server.closeAllConnections();
        return closed.promise;
      },
    });
  });
  return promise;
}
