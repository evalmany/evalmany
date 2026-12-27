import { readCassette } from '@evalmany/replay/node';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { expect, it } from 'vitest';
import { CASSETTE } from './src/client.ts';
import { createToolServer } from './src/mcp-server.ts';

/**
 * The tool names and input schemas that a server lists, sorted by name. The server here is the
 * stand-in of `src/mcp-server.ts`. For a real one, connect the client to it instead of to the
 * in-memory transport: `new StdioClientTransport({ command: 'node', args: ['server.js'] })` or
 * `new StreamableHTTPClientTransport(new URL('https://tools.example.com/mcp'))`.
 */
async function listTools() {
  const server = createToolServer();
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

it('lists the tool names and input schemas of the snapshot', async () => {
  // A changed tool fails with a diff. `vitest -u` rewrites `__snapshots__/mcp.test.ts.snap`: review
  // its diff before you commit it, then record the agent again.
  expect(await listTools()).toMatchSnapshot();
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
