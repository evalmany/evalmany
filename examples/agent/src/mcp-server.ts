// A stand-in for the MCP server of the support tools: the same three tools, listed over the MCP
// protocol, in this process. A real app connects to a server that another team or a vendor runs.
// `mcp.test.ts` lists the tools of this server as it would list those of a real one.
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { tools } from './tools.ts';

export function createToolServer(): Server {
  const server = new Server(
    { name: 'support-tools', version: '1.0.0' },
    { capabilities: { tools: {} } },
  );
  server.setRequestHandler(ListToolsRequestSchema, () => ({ tools }));
  return server;
}
