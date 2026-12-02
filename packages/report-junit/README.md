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

await runEval(definition, { reporters: [junitFile({ dir: 'reports' })] });
```

- In a runner suite, `reporters` replaces the default file; add `jsonlFile({ dir: 'eval-results' })` if needed.
- Reporter errors appear in `RunResult.reporterErrors` and do not change outcomes.
- Publish the XML with a CI test-report action; on GitHub Actions use `if: always()` to publish after a failure.

## Reference

`junitFile(options)` returns a `Reporter` and writes at run completion. It keeps state per run and can serve concurrent runs. Supply exactly one of `dir` or `path` as a non-empty string; otherwise it throws `TypeError`. An existing output file is a reporter error and remains unchanged.

The reporter writes and closes a same-directory draft before publishing it atomically without replacement. A write or close failure leaves no final file, so the path can be retried. A concurrent winner stays unchanged. Publication requires filesystem hard links; an unavailable hard link reports an error. A cleanup failure names the remaining draft to remove.

| Option | Default | Meaning                                                                                                                                                                                 |
| ------ | ------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `dir`  | None    | Create the directory and write `<eval name>.<run id>.xml`, with the same name rule as [`jsonlFile`](https://github.com/lzehrung/trialkit/blob/main/packages/core/README.md#node-files). |
| `path` | None    | Create parent directories and write exactly this path; an existing file is a reporter error and remains unchanged.                                                                      |

## Output

A `<testsuite>` is named for the eval, has summary counts and start `timestamp`, and contains properties for `dataset.hash`, `trialkit.run_id`, `trialkit.ok`, optional `trialkit.stopped_by`, optional `trialkit.config_hash`, and each run label as `label.<key>`. Each case is a `<testcase>` with eval `classname` and case-id `name`; checks use classname `<eval name> [set checks]` and name `set checks > <check name>`. Their identities stay distinct even when display names match. A stopped run adds a failing `run` testcase with classname `<eval name> [run verdict]`, distinct from every case and check. A non-passing run with no failing or errored case or check also adds one.

Label properties use JavaScript property order in both languages: array-index keys sort numerically, then other keys keep insertion order (`01` and `4294967295` are not array indices).

| Outcome                         | Element                                                                              |
| ------------------------------- | ------------------------------------------------------------------------------------ |
| `pass`                          | None.                                                                                |
| `fail` / `error`                | `<failure>` / `<error>` with reason and non-passing trial, score, and error details. |
| `skip`                          | `<skipped>` with reason.                                                             |
| `xfail`                         | `<skipped>` with `known failure: <reason>`.                                          |
| `xpass`                         | Pass with the reason in `<system-out>`.                                              |
| Check `fail` / `error` / `skip` | Same elements. Only `fail` and `error` include the check value when present.         |

Case time is the sum of trial durations, in seconds to three decimals; checks have no time. XML diagnostics drop XML 1.0-forbidden characters. Testcase identities encode them as `_xhhhh_` (lowercase hex). An underscore before `x` and four ASCII hex digits becomes `_x005f_`, even without a closing underscore, so names stay distinct. Other name text stays unchanged.

Each case with recorded logs has a bounded, escaped per-trial excerpt in `<system-out>`. Keep JSONL for full logs, check data, config contents, usage, cost and trial metrics. No XML file is created until the run completes.

After a case or check completes, only its testcase and any bounded log excerpt remain for XML output.
