# spec

Language-neutral contracts for the packages. Each implementation tests the contracts it implements. Change a contract here first, then update its implementations in the same commit.

| Contract                                 | What it fixes                                                                                                         |
| ---------------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| [values.md](values.md)                   | JSON values in events, hashes and messages: canonical JSON, the 500-level limit, fixture tags                         |
| [errors.md](errors.md)                   | Thrown failures, infrastructure errors, misuse and their recorded event class                                         |
| [hashes.md](hashes.md)                   | The dataset hash, the case input hash and the run config hash                                                         |
| [usage-and-rates.md](usage-and-rates.md) | Usage and cost sums, Wilson intervals and rate differences                                                            |
| [scenarios.md](scenarios.md)             | Scripted runs that pin the behavior of the runner                                                                     |
| [validation.md](validation.md)           | What `startRun`, `createSuite` and `runEval` refuse and accept                                                        |
| [test-form.md](test-form.md)             | Trial outcomes of the test form, and what a runner adapter reports                                                    |
| [sampling.md](sampling.md)               | Seeded case selection by tag set and the sample recorded in a run                                                     |
| [run-files.md](run-files.md)             | How `readRuns` and `read_runs` read JSON Lines files and folders                                                      |
| [redaction.md](redaction.md)             | Run evidence replacement before reporters, failed policies, and the output omission policy                            |
| [cli.md](cli.md)                         | CLI output order, formatting, coverage, gate categories, error evidence and shared fixtures                           |
| [init.md](init.md)                       | `trialkit init` of both CLIs: options, plan states, exit codes, writes, workflow marker                               |
| [cases.md](cases.md)                     | Case files (JSON Lines, CSV, YAML, TOML) and case rows                                                                |
| [generated-cases.md](generated-cases.md) | `generateCases` and `writeCases`: options, errors, rows and files                                                     |
| [model-clients.md](model-clients.md)     | Model request and reply mappings, embeddings, errors and shared provider fixtures                                     |
| [image-metrics.md](image-metrics.md)     | Vision port, image evidence, grades, and versioned image recipes                                                      |
| [replay.md](replay.md)                   | Shared HTTP cassettes, matching, credentials, recording modes, streaming and file safety                              |
| [decisions.md](decisions.md)             | Decision client port, decision judge scoring and provider mappings                                                    |
| [agent-spans.md](agent-spans.md)         | Span rules, tool-call projections and OpenTelemetry imports                                                           |
| [traces.md](traces.md)                   | Trace export imports, case selection, redaction and evidence                                                          |
| [trial-logs.md](trial-logs.md)           | `ctx.log` entries, their limits and their display                                                                     |
| [scorers.md](scorers.md)                 | Scorer strings and values, tool-call checks and trajectory scoring                                                    |
| [audio.md](audio.md)                     | In-memory PCM16 and WAV, response latency, call timelines, audio defects and reply composites                         |
| [conversation.md](conversation.md)       | The conversation value, and the evidence that its helpers make for one decision                                       |
| [metric-evidence.md](metric-evidence.md) | How a metric judge reads evidence, and the text of each misuse message                                                |
| [mcp.md](mcp.md)                         | SDK-free MCP offerings, calls, turn placement, limits, projection helpers and metric recipes                          |
| [calibration.md](calibration.md)         | The calibration report, the fixtures of the metric recipes and of real data, and the run options                      |
| [dag.md](dag.md)                         | Decision graphs, strict node calls, conversation windows and calibration identity                                     |
| [reporters.md](reporters.md)             | The events and XML of the JUnit reporters, and the events and spans of the OpenTelemetry reporters, in both languages |
| [mlflow.md](mlflow.md)                   | What the MLflow reporter and the prompt loader send                                                                   |
| [studio-protocol.md](studio-protocol.md) | The Studio child protocol, version 1                                                                                  |
| [steps-judge.md](steps-judge.md)         | Frozen evaluation steps, integer grades, score bands and strict mode                                                  |
| [streams.md](streams.md)                 | Streaming tasks: `fromStream`, `from_async_stream` and `from_stream`                                                  |

## Folders

- `schemas/`: JSON Schemas for events, cases, trial logs and the Studio protocol. `events.schema.json` contains the event order and span shape; [Agent spans](agent-spans.md) adds rules a schema cannot express. Tests validate produced events against the schema.
- `fixtures/`: inputs and expected results for the implementations. The contract files name their fixtures. Use relative stack frames, not local machine paths; `pnpm check:docs` checks this.
- `judge-templates/` and `generation-templates/`: versioned prompt data. Their READMEs specify the [judge](judge-templates/README.md) and [generation](generation-templates/README.md) contracts, including label pass rules and per-case expected labels.
