# Example: draft cases for review

Draft eval cases from a few seed cases, save them to a YAML file, and review them before they join a dataset. A fake model stands in for yours: no model, API key or network call.

Run `pnpm install && pnpm build` once at the repository root: the example imports the built packages. Then run these in `examples/generate-cases` (Node.js 22.23.4 or later).

```sh
pnpm test
pnpm generate
```

`pnpm generate` asks the model for four candidates from `seeds.jsonl`, drops the one that repeats a seed, writes the rest to `draft.yaml` in a new temporary folder, and prints the file. The excerpt shows the first of the three cases and cuts each hash:

```text
3 new cases, 1 repeated an existing case
draft: <temporary folder>/draft.yaml
cases:
  - id: generated-00c7a6725efe5ad605df3226cf0e5e69df00966716e91c67d73a5a0d1cfada9b
    input: My card was declined, but the money left my account.
    expected: billing
    tags:
      - generated
    metadata:
      generated: true
      generation.model: fake:drafter
      generation.replyModel: fake-drafter-1
      generation.template: cases@1
      generation.seed: 7
      generation.sourceHash: sha256:5ed1aa84…
      generation.promptHash: sha256:e6778bfa…
  …
```

- `generateCases` calls the model once and returns rows. Each row has the id `generated-<sha256 of the canonical JSON of its input>`, the tag `generated`, and the metadata above. Keep the metadata after the review: it records the origin, not an approval.
- `writeCases` creates the file and never overwrites one. Edit the draft, then copy the cases that you approve into your dataset. The references that a model writes are not ground truth.
- For a real model, pass `openaiModel({ client, model })` or `aiSdkModel({ model })` as `model`. The credentials come from your app's settings: evalmany reads no environment variable. See the [judge README](../../packages/judge/README.md#generate-cases) and the [guide](../../docs/guide.md#draft-cases-with-a-model).

## Files

| File                  | Role                                                                    |
| --------------------- | ----------------------------------------------------------------------- |
| `seeds.jsonl`         | Three seed cases.                                                       |
| `src/draft.ts`        | The fake model, and `draftCases`: read the seeds, generate, write.      |
| `scripts/generate.ts` | `pnpm generate`.                                                        |
| `generate.test.ts`    | Checks the dropped repeat, the provenance and the refusal to overwrite. |
