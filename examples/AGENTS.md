# examples/

Pitfalls of the example apps. The rules of [AGENTS.md](../AGENTS.md) apply too.

## Known pitfalls

- **Pitfall:** A failing real-model recording "fixed" by marking cases `xfail`. **Do this:** Fix the cause (the prompt), re-record, and say so in the change.
- **Pitfall:** An agent eval passes against tool schemas that have changed. **Do this:** Compare the MCP server's tool names and input schemas with a committed snapshot, and review schema changes before updating it.
