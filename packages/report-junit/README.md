# @trialkit/report-junit

Reporter that writes JUnit XML, one file per run, so CI systems can show eval results as test results. Node.js only: it writes files. Pre-release: nothing is published yet.

## Install

```sh
npm install @trialkit/report-junit @trialkit/core
```

`@trialkit/core` is a peer dependency. This package has no runtime dependencies.

## API

### `junitFile(options)`

Returns a `Reporter` for `runEval` (`reporters: [junitFile({ dir: 'reports' })]`). It writes the file when the run completes, and keeps its state per run, so one reporter can serve several runs at the same time.

`options` takes exactly one of these:

| Option         | Meaning                                                                                                                                                                            |
| -------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `dir: string`  | Writes `<dir>/<eval name>.<run id>.xml`. The directory is created. The eval name keeps letters and digits of any script; other characters become `-`. Two runs never share a file. |
| `path: string` | Writes exactly this file. The directory is created. The file must not exist: an existing file is a reporter error, and the file is not changed. Use this for one run per file.     |

Passing both, neither, or an empty string throws a `TypeError` when `junitFile` is called.

Errors that the reporter throws, for example an existing `path`, are returned in `RunResult.reporterErrors`. They never change an outcome.

## Output

One `<testsuite>` per run, named after the eval. Its `tests`, `failures`, `errors`, `skipped`, and `time` attributes come from the run summary. `timestamp` is the start time of the run.

`<properties>` holds `dataset.hash` and each run label.

One `<testcase>` per case, with `classname` set to the eval name and `name` set to the case id. Each set check is one `<testcase>` named `set checks > <check name>`.

| Outcome                           | JUnit element                                                                                                                            |
| --------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `pass`                            | none                                                                                                                                     |
| `fail` (case)                     | `<failure message="<reason>">`: the attempts that did not pass, with each failing score and its reason, and the error when there is one. |
| `error` (case)                    | `<error message="<reason>">`: the same details.                                                                                          |
| `skip`                            | `<skipped message="<reason>"/>`                                                                                                          |
| `xfail`                           | `<skipped message="known failure: <reason>"/>`                                                                                           |
| `xpass`                           | passes, with `<system-out>` that repeats the reason, so the mark can be removed.                                                         |
| set check `fail`, `error`, `skip` | the same as the case outcomes, with the value in the element text.                                                                       |

`time` is in seconds with three decimals. It is the sum of the trial durations of a case. Set checks have no time.

Text and attribute values are escaped. Characters that XML 1.0 forbids (most control characters, and lone surrogates) are removed.

## GitHub Actions

Run the eval and publish the XML with a test-report action. This example uses `dorny/test-reporter`, a third-party action that you choose and pin. This package does not depend on it.

```yaml
name: evals
on: [pull_request]
permissions:
  contents: read
  checks: write
jobs:
  evals:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with:
          node-version: 22
      - run: npm ci
      - run: npx tsx evals/run.ts # calls runEval({ reporters: [junitFile({ dir: 'reports' })] })
      - uses: dorny/test-reporter@v1
        if: always()
        with:
          name: evals
          path: reports/*.xml
          reporter: java-junit
          fail-on-error: true
```

`if: always()` publishes the report also when the eval fails. Set `fail-on-error` to match your policy.
