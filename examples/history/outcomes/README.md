# Offline pull-request outcomes

These histories produce the comments in [What a reviewer sees on a pull request](../../../docs/guide.md#what-a-reviewer-sees-on-a-pull-request). A fake HTTP provider supplies the baseline replies, the quality regression and HTTP 503. The prompt-edit run changes the app's login prompt, not the case input, then uses `replayFetch` against the baseline cassette. Its changed request has no recording. No command calls a provider or needs a key.

Run from the repository root, after `pnpm build`:

```sh
node examples/history/outcomes/generate.mjs
pnpm docs:reports
pnpm exec vitest run scripts/test/pr-outcomes.test.mjs --maxWorkers=1
```

- `inputs.json` defines three fixed case inputs, one tagged `regression`, and the app's original and edited prompts. The policy requests three trials per case; an infrastructure error stops that case.
- `generate.mjs` runs the public core and replay APIs. It writes `cassette.json` and `base/`, `regression/`, `provider-outage/` and `replay-miss/`. It fixes only run ids, timestamps and durations so the files are reproducible. `withoutStacks` removes error stacks, including causes.
- The test rebuilds the committed files, checks each gate reason and confirms that HTTP 503 and replay 404 are infrastructure `error`, not `fail`. It checks that every case input hash stays the same. This cassette records fake replies; a person must run the app's documented recording command for a real provider.
