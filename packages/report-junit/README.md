# @trialkit/report-junit

Write one JUnit XML file per eval run so CI can display evals as test results. This file reporter runs in Node.js.

## Install

```sh
npm install --save-dev @trialkit/report-junit @trialkit/core
```

Requires Node.js 22.23.4 or later and TypeScript 5.4 or later. Peer: `@trialkit/core`; no other dependencies.

## Example

```ts
import { runEval } from '@trialkit/core';
import { junitFile } from '@trialkit/report-junit';
import { evaluation } from './evaluation.ts'; // your app's eval definition

await runEval(evaluation, { reporters: [junitFile({ dir: 'reports' })] });
```

- In a runner suite, `reporters` replaces the default file; add `jsonlFile({ dir: 'eval-results' })` if needed.
- Reporter errors appear in `RunResult.reporterErrors` and do not change outcomes.
- Publish the XML with a CI test-report action; on GitHub Actions use `if: always()` to publish after a failure.

## Reference

`junitFile(options)` returns a `Reporter` and writes at run completion. It keeps state per run and can serve concurrent runs. Supply exactly one of `dir` or `path` as a non-empty string; otherwise it throws `TypeError`. An existing output file is a reporter error and remains unchanged.

Publication needs filesystem hard links. If a write or close fails, fix the cause and retry: there is no final file. See the [reporter contract](https://github.com/lzehrung/trialkit/blob/main/spec/reporters.md) for publication and cleanup rules.

| Option | Default | Meaning                                                                                                                                                                                 |
| ------ | ------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `dir`  | None    | Create the directory and write `<eval name>.<run id>.xml`, with the same name rule as [`jsonlFile`](https://github.com/lzehrung/trialkit/blob/main/packages/core/README.md#node-files). |
| `path` | None    | Create parent directories and write exactly this path; an existing file is a reporter error and remains unchanged.                                                                      |

## Output

The reporter writes one `<testsuite>` named after the eval:

- **Attributes:** case counts and the run start `timestamp`.
- **Required properties:** `dataset.hash`, `trialkit.run_id`, and `trialkit.ok`.
- **Optional properties:** `trialkit.stopped_by`, `trialkit.config_hash`, and one `label.<key>` per run label.
- **Identities:** cases, set checks, and the run verdict use separate XML identities. See the [reporter contract](https://github.com/lzehrung/trialkit/blob/main/spec/reporters.md) for exact encoding and ordering.

| Outcome                         | Element                                                                              |
| ------------------------------- | ------------------------------------------------------------------------------------ |
| `pass`                          | None.                                                                                |
| `fail` / `error`                | `<failure>` / `<error>` with reason and non-passing trial, score, and error details. |
| `skip`                          | `<skipped>` with reason.                                                             |
| `xfail`                         | `<skipped>` with `known failure: <reason>`.                                          |
| `xpass`                         | Pass with the reason in `<system-out>`.                                              |
| Check `fail` / `error` / `skip` | Same elements. Only `fail` and `error` include the check value when present.         |

Case times are in seconds with three decimals. Checks have no time.

Keep JSONL for full logs, check data, config contents, usage, cost and trial metrics. The XML holds only a bounded per-trial log excerpt in `<system-out>`.
