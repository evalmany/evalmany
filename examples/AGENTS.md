# examples/

Update rules and pitfalls of the example apps. The rules of [AGENTS.md](../AGENTS.md) apply too.

## A recording

Follow the [guide's replay repair rule](../docs/guide.md#record-and-replay-model-replies). A person starts any paid recording, using the command in the example's README. Keep earlier baselines unless you mean to replace the published sample. Update generated reports, recorded costs and promotion expectations when their evidence changes.

- `support-triage` writes `evals/cassettes/`; `minimal` writes `cassette.json`. In both, `pnpm record` refreshes the selected requests. In `minimal`, `TRIALKIT_RECORD=auto pnpm test` adds missing replies only. The comparison examples document how to refresh their live histories.
- A Studio save changes `config-from-db/db.json`. Keep the change only if you intended it.
- `agent`: `pnpm record:fake` writes `cassette.json` from a local scripted server and costs nothing. After an intended tool change, `pnpm test -u` rewrites `__snapshots__/mcp.test.ts.snap`: review the diff.

The focused examples need no paid recording: `redteam` records a scripted fake backend (`pnpm record` rewrites `cassette.json`, and a test of each language fails when that file is stale), `redteam-agent` runs a scripted model and records nothing, `replay` records a local fake HTTP backend (`pnpm record` rewrites its committed `cassettes/chat.json`, and its test fails when that file is stale), `history` generates real runs of deterministic rules, `generate-cases` uses a fake model, and `blackbox` calls a local service. The paid calibration commands of `metric-recipes` stay person-run.

## Known pitfalls

- **Pitfall:** A failing real-model recording hidden instead of fixed (a case marked as an expected failure, an edited cassette, a prompt tuned to one model). **Do this:** Fix the cause (the prompt), re-record, and say so in the change.
- **Pitfall:** An agent eval passes against tool schemas that have changed. **Do this:** List the tools of the MCP server through a client, compare their names and input schemas with a committed snapshot (`agent/mcp.test.ts`), and review a schema change before you update the snapshot.
- **Pitfall:** A path of the machine that made a recorded history (the `stack` of an error). **Do this:** A history that goes into Git passes through `withoutStacks`.
- **Pitfall:** A copied helper gets a fix in one example only: `withoutStacks` (`compare-models`, `config-from-db`, `history/outcomes`), the CLI call and `trialkitBin` (`history`, `config-from-db`, `redteam`), the black-box client and the server (`blackbox`, `support-triage`), the URL rewrite of `fetchLocal` (`replay`, `agent`). Each example stays copyable on its own, so the copies are on purpose. **Do this:** Search for the name, fix every copy, and keep the test of each copy.
