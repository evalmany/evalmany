# examples/

Update rules and pitfalls of the example apps. The rules of [AGENTS.md](../AGENTS.md) apply too.

## A recording

A change to the prompt, a model, the rubric, a judge template or a ticket of an example makes a request that its cassette does not hold: replay answers 404 and `pnpm test` fails. A person re-records with `pnpm record` (paid):

- `support-triage`: `evals/cassettes/`.
- `minimal`: `cassette.json`.
- `compare-models`: twice, with `--set routing` for that set. Then update the cost table and the numbers of the routing section in its README by hand.
- `config-from-db`: twice, after you delete `history/` when the tickets or the check changed. Then update the numbers in its README and the expected decision in its `promote.test.ts`. A save in the studio rewrites its `db.json`: run `git checkout db.json` unless you mean to record again.
- `agent`: `pnpm record:fake` writes `cassette.json` from a local scripted server and costs nothing. After an intended tool change, `pnpm test -u` rewrites `__snapshots__/mcp.test.ts.snap`: read its diff first.

The focused examples need no paid recording: `replay` records a local fake HTTP backend (`pnpm record` rewrites its committed `cassettes/chat.json`, and its test fails when that file is stale), `history` generates real runs of deterministic rules, `generate-cases` uses a fake model, and `blackbox` calls a local service. The paid calibration commands of `metric-recipes` stay person-run.

## Known pitfalls

- **Pitfall:** A failing real-model recording hidden instead of fixed (a case marked as an expected failure, an edited cassette, a prompt tuned to one model). **Do this:** Fix the cause (the prompt), re-record, and say so in the change.
- **Pitfall:** An agent eval passes against tool schemas that have changed. **Do this:** List the tools of the MCP server through a client, compare their names and input schemas with a committed snapshot (`agent/mcp.test.ts`), and review a schema change before you update the snapshot.
- **Pitfall:** A path of the machine that made a recorded history (the `stack` of an error). **Do this:** A history that goes into Git passes through `withoutStacks`.
- **Pitfall:** A copied helper gets a fix in one example only: `withoutStacks` (`compare-models`, `config-from-db`, `history/outcomes`), the CLI call and `trialkitBin` (`history`, `config-from-db`), the black-box client and the server (`blackbox`, `support-triage`), the URL rewrite of `fetchLocal` (`replay`, `agent`). Each example stays copyable on its own, so the copies are on purpose. **Do this:** Search for the name, fix every copy, and keep the test of each copy.
