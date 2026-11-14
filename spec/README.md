# spec

Language-neutral contracts that the TypeScript and Python packages share. Each implementation tests against these files, so the two languages give the same results. Change a contract here first, then update each implementation in the same commit.

| Contract                                 | What it fixes                                                                                 |
| ---------------------------------------- | --------------------------------------------------------------------------------------------- |
| [values.md](values.md)                   | JSON values in events, hashes and messages: canonical JSON, the 500-level limit, fixture tags |
| [errors.md](errors.md)                   | Which thrown values end a trial in `error` and which in `fail`                                |
| [hashes.md](hashes.md)                   | The dataset hash, the case input hash and the run config hash                                 |
| [usage-and-rates.md](usage-and-rates.md) | Usage and cost sums, Wilson intervals and rate differences                                    |
| [scenarios.md](scenarios.md)             | Scripted runs that pin the behavior of the runner                                             |
| [validation.md](validation.md)           | What `startRun`, `createSuite` and `runEval` refuse and accept                                |
| [test-form.md](test-form.md)             | Trial outcomes of the test form, and what a runner adapter reports                            |
| [run-files.md](run-files.md)             | How `readRuns` and `read_runs` read JSON Lines files and folders                              |
| [cases.md](cases.md)                     | Case files (JSON Lines, CSV, YAML, TOML) and case rows                                        |
| [generated-cases.md](generated-cases.md) | `generateCases` and `writeCases`: options, errors, rows and files                             |
| [agent-spans.md](agent-spans.md)         | Span rules, tool-call projections and OpenTelemetry imports                                   |
| [trial-logs.md](trial-logs.md)           | `ctx.log` entries, their limits and their display                                             |
| [scorers.md](scorers.md)                 | Scorer strings and values, tool-call checks and trajectory scoring                            |
| [conversation.md](conversation.md)       | The conversation value, and the evidence that its helpers make for one decision               |
| [metric-evidence.md](metric-evidence.md) | How a metric judge reads evidence, and the text of each misuse message                        |
| [calibration.md](calibration.md)         | The calibration report and the fixtures of the metric recipes                                 |
| [mlflow.md](mlflow.md)                   | What the MLflow reporter and the prompt loader send                                           |
| [studio-protocol.md](studio-protocol.md) | The Studio child protocol, version 1                                                          |

## Folders

- `schemas/`: JSON Schemas. `events.schema.json` describes the event stream and the JSON Lines record. Its description also gives the order of the events in a run, and its `$defs.span` is in the same file, so event validators need no second schema or external reference. Core and the contract tests validate every event they produce against it. [Agent spans](agent-spans.md) has the span rules that JSON Schema cannot express. The other three schemas are described in [Cases](cases.md), [Trial logs](trial-logs.md) and [Studio protocol](studio-protocol.md).
- `fixtures/`: inputs and expected outputs that every implementation must reproduce. Tests in `packages/*/test` and `python/*/tests` read them. The contract file of each fixture names and describes it. A fixture holds no path of a local machine, such as the frame of a stack (`E:/...`, `/home/<user>/...`): `pnpm check:docs` fails for one. Write relative frames.
- `judge-templates/` and `generation-templates/`: prompts as versioned data. Each README is the contract: the [judge templates](judge-templates/README.md) (the file format, the placeholders, how to render a prompt, how to read a reply, and what a judge records) and the [generation templates](generation-templates/README.md) (the same for the model call that drafts cases, with the request and what a row records).
