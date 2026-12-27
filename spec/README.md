# Contracts

Find the shared behavior of the TypeScript and Python packages here. Each contract names the fixtures that test it. Change a shared rule here first, then update both implementations in the same commit.

## Runs and values

| Contract                                 | What it fixes                                                                                 |
| ---------------------------------------- | --------------------------------------------------------------------------------------------- |
| [values.md](values.md)                   | JSON values in events, hashes and messages: canonical JSON, the 500-level limit, fixture tags |
| [hashes.md](hashes.md)                   | The dataset hash, the case input hash and the run config hash                                 |
| [errors.md](errors.md)                   | Thrown failures, infrastructure errors, misuse and their recorded event class                 |
| [validation.md](validation.md)           | What `startRun`, `createSuite` and `runEval` refuse and accept                                |
| [scenarios.md](scenarios.md)             | Scripted runs that pin the behavior of the runner                                             |
| [test-form.md](test-form.md)             | Suite declaration, dispatch and close; trial outcomes and native runner reports               |
| [sampling.md](sampling.md)               | Seeded case selection by tag set and the sample recorded in a run                             |
| [usage-and-rates.md](usage-and-rates.md) | Usage and cost sums, Wilson intervals and rate differences                                    |
| [redaction.md](redaction.md)             | Run evidence replacement before reporters, failed policies, and the output omission policy    |
| [streams.md](streams.md)                 | Streaming tasks: `fromStream`, `from_async_stream` and `from_stream`                          |
| [trial-logs.md](trial-logs.md)           | `ctx.log` entries, their limits and their display                                             |
| [agent-spans.md](agent-spans.md)         | Span rules, tool-call projections and OpenTelemetry imports                                   |

## Files, reporters and CLI

| Contract                                 | What it fixes                                                                                                         |
| ---------------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| [run-files.md](run-files.md)             | How `readRuns` and `read_runs` read JSON Lines files and folders                                                      |
| [reporters.md](reporters.md)             | The events and XML of the JUnit reporters, and the events and spans of the OpenTelemetry reporters, in both languages |
| [mlflow.md](mlflow.md)                   | What the MLflow reporter and the prompt loader send                                                                   |
| [cli.md](cli.md)                         | CLI output order, formatting, coverage, gate categories, error evidence and shared fixtures                           |
| [init.md](init.md)                       | `evalmany init` of both CLIs: options, plan states, exit codes, writes, workflow marker                               |
| [studio-protocol.md](studio-protocol.md) | The Studio child protocol, version 1                                                                                  |

## Cases and traces

| Contract                                     | What it fixes                                                                                            |
| -------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| [cases.md](cases.md)                         | Case files (JSON Lines, CSV, YAML, TOML) and case rows                                                   |
| [generated-cases.md](generated-cases.md)     | `generateCases` and `writeCases`: options, errors, rows and files                                        |
| [generated-attacks.md](generated-attacks.md) | `generateAttacks`: the options, the two templates, the rows, the refusals and the content policy         |
| [redteam.md](redteam.md)                     | Red-team transforms, `expandCases` and Best-of-N: wrappers, ids, tags, metadata, seeded draws and errors |
| [redteam-agent.md](redteam-agent.md)         | Red-team agent attacks: canaries, `canaryLeak`, `unsafeMarkup`, `poisonResult`                           |
| [redteam-catalog.md](redteam-catalog.md)     | Red-team categories: tags, framework ids, graders and their calibration status                           |
| [traces.md](traces.md)                       | Trace export imports, case selection, redaction and evidence                                             |

## Scorers, judges and models

| Contract                                     | What it fixes                                                                                        |
| -------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| [scorers.md](scorers.md)                     | Scorer strings and values, tool-call checks and trajectory scoring                                   |
| [audio.md](audio.md)                         | In-memory PCM16 and WAV, response latency, call timelines, audio defects and reply composites        |
| [model-clients.md](model-clients.md)         | Model request and reply mappings, embeddings, errors and shared provider fixtures                    |
| [decisions.md](decisions.md)                 | Decision client port, decision judge scoring and provider mappings                                   |
| [image-metrics.md](image-metrics.md)         | Vision port, image evidence, grades, and versioned image recipes                                     |
| [conversation.md](conversation.md)           | The conversation value, and the evidence that its helpers make for one decision                      |
| [simulate-user.md](simulate-user.md)         | `simulateUser` and `simulate_user`: a model-played user and the conversation it returns              |
| [simulate-attacker.md](simulate-attacker.md) | `simulateAttacker` and `simulate_attacker`: a model-played attacker and its conversation             |
| [refine-attack.md](refine-attack.md)         | `refineAttack` and `refine_attack`: an attacker that refines each message from the score of a grader |
| [metric-evidence.md](metric-evidence.md)     | How a metric judge reads evidence, and the text of each misuse message                               |
| [mcp.md](mcp.md)                             | SDK-free MCP offerings, calls, turn placement, limits, projection helpers and metric recipes         |
| [calibration.md](calibration.md)             | The calibration report, the fixtures of the metric recipes and of real data, and the run options     |
| [dag.md](dag.md)                             | Decision graphs, strict node calls, conversation windows and calibration identity                    |
| [steps-judge.md](steps-judge.md)             | Frozen evaluation steps, integer grades, score bands and strict mode                                 |

## Replay

| Contract               | What it fixes                                                                            |
| ---------------------- | ---------------------------------------------------------------------------------------- |
| [replay.md](replay.md) | Shared HTTP cassettes, matching, credentials, recording modes, streaming and file safety |

## Templates

| Contract                                               | What it fixes                                                                         |
| ------------------------------------------------------ | ------------------------------------------------------------------------------------- |
| [Judge templates](judge-templates/README.md)           | Versioned grading prompts, reply rules, label pass rules and per-case expected labels |
| [Generation templates](generation-templates/README.md) | Versioned generation prompts, reply schemas and draft provenance                      |

## Folders

- `schemas/`: JSON Schemas for events, cases, trial logs and the Studio protocol. `events.schema.json` validates one JSON Lines event at a time. Its description specifies event order; schema validation does not check order across lines. [Agent spans](agent-spans.md) adds rules the schema cannot express. Tests validate produced events against the schema.
- `fixtures/`: inputs and expected results for the implementations. The contract files name their fixtures. Use relative stack frames, not local machine paths; `pnpm check:docs` checks this.
- `redteam/`: the substitution tables of the red-team transforms `leetspeak` and `homoglyph` ([Red-team transforms](redteam.md) says how they work), and the catalog of red-team categories ([Red-team catalog](redteam-catalog.md)).

[Core readers](run-files.md#the-corpus-of-odd-files) check event envelopes and required-field presence and can retain raw payloads. [CLI history validation](cli.md#history-validation) checks the payloads needed for reports and comparison evidence.
