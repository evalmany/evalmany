import { readFileSync } from 'node:fs';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { readCassette } from '@trialkit/replay/node';
import { expect, it } from 'vitest';
import { CASSETTE } from './src/client.ts';
import { tools } from './src/tools.ts';

async function listTools() {
  const server = new Server(
    { name: 'support-tools', version: '1.0.0' },
    { capabilities: { tools: {} } },
  );
  server.setRequestHandler(ListToolsRequestSchema, () => ({ tools }));
  const client = new Client({ name: 'drift-check', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  try {
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    const result = await client.listTools();
    return result.tools
      .map(({ name, inputSchema }) => ({ name, inputSchema }))
      .sort((left, right) => left.name.localeCompare(right.name));
  } finally {
    await client.close();
    await server.close();
  }
}

it('compares MCP tool names and input schemas with the committed snapshot', async () => {
  const expected: unknown = JSON.parse(
    readFileSync(new URL('./tools.snapshot.json', import.meta.url), 'utf8'),
  );
  // Vitest prints the added, removed, or changed schema fields when this fails.
  expect(await listTools()).toEqual(expected);
});

it('records the same input schemas that the MCP server lists', async () => {
  const body = readCassette(CASSETTE)
    .map((entry) => entry.request.body)
    .find((value) => typeof value === 'object' && value !== null && 'tools' in value);
  if (
    typeof body !== 'object' ||
    body === null ||
    !('tools' in body) ||
    !Array.isArray(body.tools)
  ) {
    throw new Error('The cassette has no agent request with tools.');
  }
  const recorded = body.tools
    .map((tool: { function: { name: string; parameters: unknown } }) => ({
      name: tool.function.name,
      inputSchema: tool.function.parameters,
    }))
    .sort((left: { name: string }, right: { name: string }) => left.name.localeCompare(right.name));
  expect(recorded).toEqual(await listTools());
});

it('detects an added tool, a removed tool and a changed input schema', async () => {
  const actual = await listTools();
  const first = actual[0];
  if (first === undefined) throw new Error('The MCP server listed no tools.');
  const added = [...actual, { name: 'newTool', inputSchema: first.inputSchema }];
  const removed = actual.slice(1);
  const changed = [
    { ...first, inputSchema: { ...first.inputSchema, required: [] } },
    ...actual.slice(1),
  ];
  for (const drift of [added, removed, changed]) {
    expect(() => expect(drift).toEqual(actual)).toThrow();
  }
});
