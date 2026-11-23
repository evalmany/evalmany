# Example: support agent

A support agent checks fictional orders and escalates delays. Its eval checks tool calls, tool policy and task completion across two trials. It also checks an MCP server's tool names and input schemas for drift.

Run in this directory with Node.js 22.23.4 or later:

```sh
pnpm test
```

The test prints the case verdicts and the eval gate:

```text
escalates-delay: pass (2/2 trials passed)
lookup-loop: fail (0/2 trials passed)
eval gate: fail
```

The default test replays `cassette.json`: it needs no API key and makes no network call. The cassette contains scripted replies from the local fake server, including a judge reply. It does not measure a real model. The deliberately looping case fails the eval gate; the Vitest test passes because it asserts that failure.

The app uses the OpenAI SDK and Chat Completions because the same client can call an OpenAI-compatible provider and replay HTTP replies. It records finished model and tool steps with `ctx.span`. The tools are fictional: `refundOrder` does not move money. The eval detects forbidden calls after they happen; it is not a runtime guard.

- [`src/eval.ts`](src/eval.ts) checks required calls, their order and results with `toolCalls`. One `toolPolicy` forbids refunds, limits total calls and rejects loops. A separate allowlist permits only the three known tool names; it includes `refundOrder`, so the forbidden rule has its own effect. `metricJudge(taskCompletionV1)` grades the recorded process. Each case uses two trials and an `all` verdict.
- [`mcp.test.ts`](mcp.test.ts) connects an MCP client to the tool server, lists its tool names and input schemas, and compares them with the snapshot [`__snapshots__/mcp.test.ts.snap`](__snapshots__/mcp.test.ts.snap) and with the tools in the recorded model request. A changed tool fails the test with a diff, because an eval that passed against old schemas does not prove the agent works with new ones. After an intended change, run `pnpm test -u` to rewrite the snapshot, read its diff, and run `pnpm record:fake`. The server is a stand-in: [`src/mcp-server.ts`](src/mcp-server.ts) lists the tools of `src/tools.ts` in memory. For a real server, connect the client to it instead: `new StdioClientTransport({ command: 'node', args: ['server.js'] })` or `new StreamableHTTPClientTransport(new URL('https://tools.example.com/mcp'))`.
- `pnpm record:fake` regenerates the cassette with the local server. `pnpm record` instead calls OpenRouter and costs money; set `OPENROUTER_API_KEY` first. A real model can produce different calls or verdicts, so review the cassette and test result before committing it. Never commit secrets or customer data.
