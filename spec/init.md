# `evalmany init`

`evalmany init` sets up evals in a project. It writes an example eval, a rule that keeps the results out of Git, the manifest entries that run the eval, and a GitHub workflow that replays the evals of a pull request and of its base commit, compares them and posts the comparison.

Two CLIs implement this contract:

- The TypeScript CLI (`npx evalmany init`, [packages/cli](../packages/cli/README.md#init)) sets up Vitest, Jest and `node:test`.
- The Python CLI (`uvx evalmany init`, [python/cli](../python/cli/README.md)) sets up pytest.

This file fixes what both do the same way. [Per ecosystem](#per-ecosystem) lists what differs. A change to a shared rule starts here and in the [fixtures](#fixtures); both CLIs change in the same commit.

## Options

A value follows its option after a space or `=`. A later repetition of an option replaces an earlier one.

| Option                    | Meaning                                                                                                   |
| ------------------------- | --------------------------------------------------------------------------------------------------------- |
| `--dir <path>`            | The project folder. Default: the current folder. A folder that does not exist is created when init writes |
| `--model <client>`        | The model client of the example eval. Default: `fake`                                                     |
| `--replay`, `--no-replay` | Record and replay the calls of a real model. Default: replay. `fake` ignores both                         |
| `--pm <name>`             | The package manager. Default: detected                                                                    |
| `--ci <name>`             | `github` (default) or `none`                                                                              |
| `--install`               | Run the install command after the files are written                                                       |
| `--dry-run`               | Print the plan and the diffs. Write nothing and install nothing                                           |
| `--force`                 | Replace what differs, as [Plan](#plan) says                                                               |
| `--yes`                   | Ask no question                                                                                           |
| `-h`, `--help`            | Print the usage on stdout and exit 0                                                                      |

The TypeScript CLI also takes `--runner <name>`: `vitest`, `jest`, `node-test` or `pytest`. `--runner pytest` exits 2 and says `pytest uses the Python CLI: run uvx evalmany init`. The Python CLI has no `--runner`.

These are usage errors, with exit code 2. Each message names the option and, when there is one, its value (`--ci must be github, none, got "x"`):

- an unknown option, a missing value, or a value for an option that takes none (`--force=1`);
- a positional argument (`init takes no positional arguments`);
- `--replay` together with `--no-replay`;
- an empty `--dir`;
- a value outside the choices of `--model`, `--pm` or `--ci`.

## Questions

Init asks questions only when stdin and stdout are terminals and `--yes` is absent. An option answers its question, so a question that an option answered is never asked. The order is:

1. The model client (default `fake`).
2. Whether to replay (`yes`; only for a real model, and only without `--replay` and `--no-replay`).
3. The package manager (the detected one; only without `--pm`).
4. CI (`github`).
5. Whether to install (`no`; only without `--install`).

The TypeScript CLI asks for the runner before the model client. An empty answer takes the default. An answer outside the choices is a usage error.

Without questions (no terminal, or `--yes`), init uses the options, detection and the defaults. When detection cannot choose, init exits 2 with a usage error that names the option. This happens for two lockfiles of different package managers in one folder, for a package manager that init does not support, and, in the TypeScript CLI, for several test runners.

The TypeScript CLI detects runners from declared runner dependencies, runner config files and `node --test` scripts. If none match, it checks declared `@evalmany/vitest`, `@evalmany/jest` and `@evalmany/node-test` dependencies. One match selects that runner. Several matches at the same step require a runner choice. Installed packages do not decide which runner to select. With no match, init defaults to Vitest. Doctor uses the same detection without the default.

Before planning, init refuses a declared runner range that it can read and that excludes all supported releases, even when no runner is installed. It names the adapter's supported versions and writes nothing. It does not infer a version from local packages or from ranges it cannot read. [Runner range fixtures](fixtures/init/runner-ranges.json) cover both CLIs.

Python init exits 1 before writing when setuptools would discover both a package in the project root and `evals/` in a flat layout. This includes the default setuptools backend when a project has no declared build backend. Init checks explicit package and layout settings in `pyproject.toml`, `setup.cfg` and `setup.py` without running `setup.py`. It names the cause and prints the `[tool.setuptools.packages.find]` header and `include` list for the existing packages. Without `[project]` metadata, it also gives a `setup.cfg` filter that needs no metadata change. It does not edit packaging settings.

## Plan

Init builds the text of each file, reads the file on disk and gives it one action. Reading keeps the bytes as they are: no line ending changes.

| Action      | Meaning                                                                                                                |
| ----------- | ---------------------------------------------------------------------------------------------------------------------- |
| `create`    | The file does not exist. Init writes it                                                                                |
| `unchanged` | The file holds the text that init would write                                                                          |
| `update`    | The file differs. Init writes the new text                                                                             |
| `kept`      | The example eval exists with another text. It is the user's, so init leaves it                                         |
| `conflict`  | The file differs, and init does not replace it                                                                         |
| `remove`    | With `--force`, remove an intact owned workflow that init no longer needs, or a recognized obsolete TypeScript example |

There are two kinds of file:

- The **example eval** is written only when no file is at its path. A file with another text is `kept`, with or without `--force`: it can hold the user's evals. The row says to delete it and run init again for a new example. Init writes no cassette.
- The **workflow** is a generated file, written whole. A text that differs is a `conflict`. With `--force` it is an `update`.
- An **additive** file is edited: `.gitignore` and the manifest. Init adds what is missing and keeps everything else. A file that lacks an addition is an `update`, with or without `--force`. A manifest that holds a different value where init wants to put one is a `conflict`, which `--force` replaces (for example `scripts.eval` in `package.json`). [Per ecosystem](#per-ecosystem) says which manifest structures init cannot edit.

A row has a path, an action and, for a conflict, a detail that says why.

- The rows list the example eval, any obsolete TypeScript examples, the workflow (or its removal), `.gitignore`, then the manifest.
- Paths are relative to the Git root, or to the project folder if there is no Git root.
- The separator is `/`.

One conflict stops everything: nothing is written, nothing is removed, and the exit code is 1.

- A second run after a successful run, and after its install, gives `unchanged` for every row and exit code 0.
- [plan-states.json](fixtures/init/plan-states.json) pins the actions.

### Retiring example variants

- Jest examples use `.js` for JavaScript so that Jest 29 finds them with its default configuration. The project module type selects CommonJS or ESM. TypeScript detection is unchanged.
- With Jest selected, existing `.cjs` and `.mjs` examples are kept, even with `--force`. Init does not add a second example beside them. Rename the old example to `.js` and match the project module type to use Jest 29's default discovery.
- In other cases, when the TypeScript runner or syntax changes the example extension, init plans the retirement of other `example.eval.test.*` variants.
- A variant is recognized only if its bytes match a current generated template for its extension.
- An edited or unrecognized variant is a manual conflict even with `--force`.
- After migration, the runner must discover exactly one generated example.

## Output

Init writes these lines to stdout, in this order. A line ends with `\n`.

1. `Detected: ` and the detected items, separated by `, `. An item is a name and, when known, in parentheses where init found it (`npm (--pm)`).
2. `No workflow: live model calls require a key.`, when CI is `github`, the model is not `fake`, replay is off, and no row concerns an existing workflow.
3. One line for each row: the action, padded with spaces to 9 characters, one space, the path, and, for a row with a detail, two spaces and the detail.
4. `install   ` and the install command, in one line.
5. For a real model, a cost notice. With replay, name the provider key and both [recording switches](#the-example-eval). Without replay, say that every run calls the provider and can cost money.
6. `Docs for coding agents: https://evalmany.com/llms.txt`, the same text in both CLIs ([agent-docs.json](fixtures/init/agent-docs.json)).
7. With `--dry-run`: the diff of each row that is not `unchanged`, then `Dry run: nothing written.`. A conflict of a workflow that the user must remove by hand has no diff.
8. After the files are written: `removed   <path>` for each removed file.
9. When the run wrote nothing to install (no `--install`, and no answer `yes`): `Next: run the install command above, then ` and the command that runs the evals (`<pm> run eval`; Python: `uv run python -m pytest evals` with uv, else `python -m pytest evals`). A dry run and a conflict do not print it.

When a row conflicts, init writes `evalmany: <n> conflict(s); nothing written. <hint>` to stderr and exits 1, also with `--dry-run`. The hint is `Remove or edit the workflow manually.` when a conflict is a workflow that `--force` cannot remove, `Edit <path> manually.` when a conflict is a manifest that `--force` cannot edit, and `Run again with --force to replace them.` otherwise.

When a Python project has `requirements.txt` but no project dependencies in `pyproject.toml`, init warns once on stderr that the generated CI install uses `pyproject.toml` and suggests `uv add -r requirements.txt`.

A **diff** has one hunk. Find the common prefix, then the common suffix of the remaining lines. If all lines match, print nothing. Otherwise keep at most three lines of the prefix nearest the change and three lines of the suffix nearest the change.

```text
--- a/<path>            (--- /dev/null when the file does not exist)
+++ b/<path>            (+++ /dev/null for a removal)
@@ -<old start>,<old count> +<new start>,<new count> @@
 <each kept prefix line>
-<each old middle line>
+<each new middle line>
 <each kept suffix line>
```

The counts include context lines. A range starts at its first line (numbered from 1), or at the preceding line number if the count is zero. Context lines start with a space.

A text loses one final `\n` and splits at each `\n`, so a `\r` stays at the end of its line. A missing file has no lines. [diff.json](fixtures/init/diff.json) pins the output.

## Writes

Init changes nothing until it has the new text of every file. It writes in this order:

1. Init stages each new text in its target folder, creating missing folders as needed. It creates the temporary file `.<name>.<random>.tmp` exclusively, then writes and closes it.
2. Before changing destinations, init checks that each file still has the planned UTF-8 bytes, or that its path has no entry if the file was absent. A directory or dangling link is an entry. A conflict stops all destination changes, even with `--force`.
   Both CLIs report a changed file as `<path> changed since planning; rerun evalmany init`. The path identifies the workflow or the obsolete example, not a separate class of stale-plan error.
3. Init rechecks each removal and update just before unlinking or replacing it. It processes removals before writes. For a create, init hard-links the closed draft to the destination without replacing any entry that appeared. If the filesystem does not support the hard link, init fails instead of falling back to a replacing or partial write.

Init cleans up only drafts it created that a rename did not consume.

- It reports failures, including a leftover draft, and exits 1 without installing.
- A file that changed since planning must be reviewed before rerunning.
- The error names the failed path and what was already written or removed.
- Init does not roll back earlier changes, and the update and removal checks are not atomic with the mutations.

The text of a file keeps what init does not change: its line endings (`\r\n` when the text has one, else `\n`), its indentation, the order of its entries and its final newline or the lack of it. A new file ends with one `\n`, and uses `\n`.

After the writes, `--install` (or the answer `yes`) runs the command of the `install` row in the project folder. A dry run, and a run with a conflict, never install.

## Exit codes

| Code | Meaning                                                                                                                                               |
| ---- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| 0    | Init wrote the files, or every row was `unchanged`; a dry run with no conflict; `--help`                                                              |
| 1    | A conflict (nothing is written); an invalid manifest, failed write, failed install, missing action commit, or runner outside the range of its adapter |
| 2    | A usage error (see [Options](#options)), or a choice that init cannot make without a question (see [Questions](#questions))                           |

## The workflow

Init writes the workflow for `--ci github` and for the model `fake` or a real model with replay. For a real model without replay it writes none: a pull-request job must not hold a key.

The file is `.github/workflows/evalmany.yml` at the Git root: the nearest folder at or above the project folder that contains `.git`. Without one, init uses the project folder as the root. The project folder itself stays `--dir`.

- A project below it gets `.github/workflows/evalmany-<slug>-<hash>.yml`.
- The slug is the project basename with each UTF-16 code unit outside `A-Z`, `a-z`, `0-9`, `_` and `-` replaced by `-`, limited to 48 characters.
- The hash is the full lowercase SHA-256 of the UTF-8 repo-relative project path with `/` separators.
- Thus identical basenames and names that sanitize alike have separate workflows.
- The file name without `.yml` is the **identity**.
- [workflow-names.json](fixtures/init/workflow-names.json) pins the names.

### Marker and hash

The first line of the workflow is `# Generated by evalmany init. SHA-256: ` and the SHA-256 of all text after that line, as 64 lowercase hexadecimal digits. The hash covers the UTF-8 bytes of everything after the first `\n`. Its status is:

| Status         | When                                                                                                                    |
| -------------- | ----------------------------------------------------------------------------------------------------------------------- |
| `unrecognized` | The text does not start with the marker `# Generated by evalmany init. SHA-256: `                                       |
| `edited`       | The text starts with the marker, and has no `\n`, or the rest of the line is no hash, or it is not the hash of the rest |
| `intact`       | The text starts with the marker, and the hash is that of the rest                                                       |

Any change counts as an edit, also a change of the line endings.

- [workflow-marker.json](fixtures/init/workflow-marker.json) pins the status.
- The hashed content records its owner as `# Project: <JSON string>` after `name:`; the value is the repo-relative project path or `.` for the root.
- Init checks ownership before replacement or removal.
- A missing or different owner requires a manual conflict, even with `--force`.
- Ambiguous legacy basename-only files remain untouched.

### Removal

When init writes no workflow and a file exists at the path of the workflow, init does not leave it:

| File on disk   | Without `--force`   | With `--force`      |
| -------------- | ------------------- | ------------------- |
| `intact`       | `conflict`          | `remove`            |
| `edited`       | `conflict` (manual) | `conflict` (manual) |
| `unrecognized` | `conflict` (manual) | `conflict` (manual) |

This table applies only to a workflow owned by this project.

- Missing or different ownership is a manual conflict.
- An edited workflow can be replaced when generating a new one, but only with `--force` and matching ownership.
- [plan-states.json](fixtures/init/plan-states.json) pins the actions.

### Content

Both CLIs write a workflow with these properties, and each tests them on every golden workflow. [actionlint](https://github.com/rhysd/actionlint) accepts every golden.

#### Triggers, pins and checkouts

- The workflow runs on `pull_request` with `types: [opened, synchronize, reopened, labeled, unlabeled]`, never on `pull_request_target`. Its top-level permissions are `contents: read`.
- Every `uses:` names a full 40-digit commit SHA, with the version in a comment. The comment action `evalmany/evalmany/action` is pinned to the commit of the release that wrote the workflow (the `# v<version>` comment is the version of the CLI). A build that has no such commit refuses to write a workflow: `the CLI build has no valid action commit`, exit 1.
- In Python, an editable source checkout resolves the action commit from its Git checkout when a
  workflow is needed. If that is impossible, init refuses to write the workflow and says how to
  obtain a valid pin. A Python wheel or source distribution requires a verified commit containing
  `action/action.yml`; a wheel rebuilt from a generated source distribution keeps its embedded pin.
- The workflow holds no key and no secret.
- The first checkout explicitly uses `github.event.pull_request.head.sha`; the base checkout uses `github.event.pull_request.base.sha`. The tested trees therefore match the head/base commits in the comment footer, not GitHub's default pull-request merge ref.

#### Replay of head and base

- The job `compare` checks out the head without credentials, installs it and replays its evals, then does the same for the base in `.evalmany-base`. A base without this workflow is the first run; only that case allows a missing baseline.
- After installation and before each replay, `eval-results` must be absent or an empty real directory. The workflow refuses a nonempty directory, a link or another entry without deleting its contents. Compare never reads a side that did not complete this preparation and report its runner exit. A first run does not read the base checkout's results.
- Each replay keeps its native report and eval history. Native replay verification requires a recorded case for exit 0, and a recorded case or set check with outcome `fail` plus native failure evidence for exit 1. A terminal `error` in a case or set check fails verification on either side, even beside a quality failure. A recovered trial error does not. Missing, truncated or incomplete reports, interrupted runs and incomplete histories fail verification. Unreadable history files, invalid records and duplicate case or set-check results fail it even if the run recorded `RunCompleted`. Missing or invalid optional trace spans do not.
- Generated pytest replays use `uv run python -m pytest evals --maxfail=0` on both checkouts. The module invocation puts the project folder on the import path. A quality failure must not stop the runner before it records the remaining selected evals.
- Pytest requires parseable JUnit XML with `testsuite` totals and zero errors. Exit 0 requires a positive test count and zero failures. Exit 1 requires a positive failure count; the test count is not used for this exit. Setup, teardown and collection errors fail verification even beside recorded quality failures. A replay notice for a terminal eval error says whether a case or set check ended in error. Evalmany uses the suite totals without counting testcase elements. A failing ordinary test in `evals/` can go undetected when an eval also records a quality failure because the check does not match individual testcases to evals.
- Vitest and Jest write JSON; node:test writes TAP. Their replay checks reconcile native totals with recording totals, not individual tests. Run ordinary tests outside the generated eval selection: an ordinary pass can conceal an unrecorded eval. The checker cannot see files the runner never loaded. A recorded `xpass` is a native pass with a warning, not a native failure.
- Vitest and Jest must report exactly one failure message for each failed test; more than one means a second native failure, such as a teardown hook, that the recorded verdict cannot explain. The node:test check rejects a TAP `hookFailed` diagnostic, even beside a recorded quality failure.
- Jest must report no obsolete snapshot keys or files. A snapshot mismatch alone is not a separate runner failure; the same assertion and history rules apply.
- Vitest JSON omits unrelated unhandled errors, and node:test TAP can omit an `afterEach` error when the same test body already failed. The replay checker cannot reject errors that the native report does not show.
- On both checkouts, the node:test `eval` script creates `eval-results/` and writes a separate TAP report with `--test-reporter=tap --test-reporter-destination=eval-results/node-test.tap` before the test paths. It can also use a reporter for stdout with its own destination. A missing TAP file blocks comparison and names the required flags, even when the runner reports an exit without creating `eval-results/`. Vitest and Jest replay commands add the script-argument separator `--` only for npm. pnpm, Yarn and Bun receive the reporter options directly. [replay-commands.json](fixtures/init/replay-commands.json) pins the exact commands for every supported package manager.
- TypeScript runs the internal `_replay` command from the installed head CLI to discover the base checkout's runner with init's runner detection. It captures that runner's report and status, and `_check-replay recorded` uses the matching parser. No runner or multiple detected runners prevent base replay; the diagnostic names the project path, cause and corrective instruction. [base-replay-runners.json](fixtures/init/base-replay-runners.json) pins runner changes, nested projects and detection failures. Python uses pytest on both sides.
- Only the Python CLI checks pytest JUnit reports.

#### Compare and comment

- If replay preparation stops the step before compare, publish `Not compared: <reason>.` and exit 1. When the head has no fresh results, the reason gives the exit code of its runner (`none` when the step recorded none) and names the step `Replay the head evals`. This can happen when an expected runner exit is missing, a results directory is a link, or the base did not install.
- Otherwise `_compare-workflow` runs the same comparison as `evalmany compare --fail-on-regression --format markdown --out <file>`. Its completion receipt confirms the comparison was written; a partial file is not a comparison. Exit 0 without a receipt for the written file is an error: publish nothing, even if replay verification also failed.
- `_check-replay` verifies the native reports against the histories. If verification fails, publish **Replay failed — comparison is diagnostic.**, the available runner notices and the comparison body if it has a receipt. This exits 1 even when the body says the gate passed. If verification succeeds, keep the receipt-backed comparison and its exit status, including a failed gate.
- Publish the final result to a new location. Upload only that result as `<identity>-comparison`. `_write-summary` caps the job summary at 1 MiB of UTF-8 including its final newline. A truncated summary directs the reader to the artifact. If no final result can be published and uploaded, the comment posts `Not compared`, not a verdict from an earlier attempt.
- Inspect `evalmany init --dry-run` and review the workflow diff before updating an existing file. [Native report fixtures](fixtures/cli/replay-reports/cases.json) capture the JavaScript runner versions with normalized paths and stacks.
- [exit-evidence.json](fixtures/cli/replay-reports/exit-evidence.json) pins that a completed all-passed JavaScript report permits exit 0, not exit 1.
- [quality-exits.json](fixtures/cli/replay-reports/quality-exits.json) distinguishes terminal errors, a quality failure and recovered trial errors.
- A fatal baseline replay fails even when a completed baseline eval compares and another head eval has no baseline. [fatal-base-replay.json](fixtures/init/fatal-base-replay.json) checks final publication in both generated comparison steps.
- The step that installs the head uses the frozen form (`npm ci`, `pnpm install --frozen-lockfile`, `yarn install --frozen-lockfile`, `bun install --frozen-lockfile`, `uv sync --locked`) only when the package manager reads a lockfile for the project. That is a lockfile in the project folder, or a lockfile in a folder above it, up to the Git root, whose workspace lists the project. Otherwise it installs without the flag. The step decides this when it runs, so the text of the workflow is the same before and after the first install creates a lockfile. A workspace lists a project that has a manifest when a pattern selects the project folder and no exclusion does. The patterns are `packages` in `pnpm-workspace.yaml` (a `!` pattern excludes); `workspaces` in the `package.json` for Yarn and Bun (an array, or an object with `packages`; a `!` pattern excludes); and `members` and `exclude` in `[tool.uv.workspace]` of the `pyproject.toml` for uv, where the project needs a `[project]` table. npm looks in the project folder only. A pattern is a path from the workspace folder with `*`, `**` (any number of folders, also none), `?` and `[...]`; a leading `./` and a trailing `/` do not count. [workspace-globs.json](fixtures/init/workspace-globs.json) pins the patterns. The step that installs the base always installs without the flag (`npm install`, `pnpm install`, `yarn install`, `bun install`, `uv sync`): the base checkout may lack the lockfile, or the membership, that the head has, and a plain install follows a lockfile that applies and does not fail when there is none.
- The comparison adds `--allow-dataset-change` only when the pull request has the label `dataset-change`. It reads the label with `contains(github.event.pull_request.labels.*.name, 'dataset-change')` through a boolean environment variable, never event text in a script. A reviewer adds the label after reading the coverage line to accept deliberate input changes or removals. Adding or removing the label reruns the workflow. Coverage stays visible and the report says when the dataset change was accepted. The label never waives lost verdicts or the other comparison gates.
- The job `comment` needs `compare`, runs unless the run was cancelled and only for a pull request of the same repository, has no checkout, has the one right `pull-requests: write`, downloads the artifact and runs the comment action with the marker `<!-- <identity>-compare -->`.
- The comment action reads the artifact's comparison only when download succeeded. A skipped or failed download leaves no usable comparison, even if it extracted a file. The action checks the current PR head through the GitHub API before posting or updating. If the event head is no longer current, the existing comment stays untouched.

### Workflow agreement and workspace patterns

The workflow is the only place where the two CLIs must agree on the structure of a job. Both fill [workflow-template.yml](workflow-template.yml): one pass replaces each `{{name}}` slot with a value that the CLI computes, and a slot without a value is an error. The slots hold what differs by ecosystem: the setup steps, the install, eval and check commands, and the quoted names. A line that starts with `{{?name}}` is part of the step only when the value is `true`: the base replay step has its `env:` lines in the TypeScript workflow and not in the Python one. [workflow-fill.json](fixtures/init/workflow-fill.json) pins the rules. [The golden workflows](../packages/cli/test/init/workflows) pin the bytes.

Workspace patterns match path text case-sensitively on every operating system, not the contents of the filesystem.

- Empty path segments and a leading `./` do not count.
- Only a complete `**` segment matches multiple folders.
- `?` matches one UTF-16 unit.
- An invalid character range matches no path.

## `.gitignore`

Init puts `eval-results/` in the `.gitignore` of the project folder, unless a line of it already ignores that folder.

- The rows of [gitignore.json](fixtures/init/gitignore.json) say which text ignores it.
- A later pattern that matches the folder wins, and a `!` pattern includes it again.
- Init removes a leading `/`, a trailing `/` and a leading `**/` from a pattern; a pattern with a `/` left matches no folder at the top.
- A text that ignores the folder is `unchanged`.

Else init appends `eval-results/`:

- When the text has no final newline, init adds a line break first, and the new text has no final newline either.
- The line ending is `\r\n` when the text has a `\r\n` anywhere, and `\n` otherwise.
- A missing or empty file becomes `eval-results/\n`.

[gitignore-update.json](fixtures/init/gitignore-update.json) pins the text.

## The example eval

The eval file is a plain test of the runner with one case, `routes-billing` (`test_routes_billing` in Python), tagged `regression`. Both languages use the same policy: `trials` 3, the verdict `majority` and early stop off, so that the rates of two runs compare.

- The model `fake` cycles through canned replies. It needs no key, no network and no recording, and its label is `fake:example`.
- A real model with replay runs offline unless the user sets `EVALMANY_RECORD=auto` (add missing replies; only misses can cost money) or `EVALMANY_RECORD=1` (refresh the requests of this run; every call can cost money on every run). Both need the provider key. A key alone never records. A replay miss is an error, not a failed case. Prefix the model label with `replay:` for replay and `auto:` for a run that can mix saved and live replies. Only fresh calls use the unprefixed label.
- A real model without replay calls the model on every run. The eval fails to load without its key.

Both templates load the cassette if present and save after each capture. They use the [recording modes](replay.md#recording-modes) of the low-level recorders. A refresh keeps replies for other requests.

Python's replay template keeps its `evalmany.judge` client.

- It passes `recording_http(urllib_transport, ...)` or `replay_http(...)` as `transport`; it never patches urllib or another global.
- Init adds the bounded `evalmany-replay` requirement alongside `evalmany-judge`.
- A missing replay file means an empty cassette, so the first model call ends in infrastructure `error`.
- `--no-replay` keeps the client's default urllib transport and adds no replay requirement.
- The TypeScript CLI's `--runner pytest` directs the user to `uvx evalmany init`; only the Python initializer writes the pytest template.

## Per ecosystem

| Part            | TypeScript                                                                               | Python                                                            |
| --------------- | ---------------------------------------------------------------------------------------- | ----------------------------------------------------------------- |
| Tests           | Vitest, Jest, `node:test`                                                                | pytest                                                            |
| `--model`       | `fake`, `openai`, `ai-sdk`                                                               | `fake`, `openai`, `anthropic`                                     |
| `--pm`          | `npm`, `pnpm`, `yarn`, `bun`                                                             | `uv`, `pip`                                                       |
| Detection       | `packageManager`, lockfiles, the launcher; the runner; its installed version; the syntax | `uv.lock`, `[tool.uv]`, the launcher                              |
| Eval file       | `evals/example.eval.test.<ext>`                                                          | `evals/test_example_eval.py`                                      |
| Manifest        | `package.json`: `scripts.eval` and `scripts.eval:report`                                 | `pyproject.toml`: the requirements in `[dependency-groups]` `dev` |
| Install row     | See [Install commands](#install-commands).                                               | `uv sync`, or `pip install` with the named requirements           |
| Replay          | `@evalmany/replay`, the cassette `evals/cassette.json`                                   | `evalmany-replay`, the same file format at `evals/cassette.json`  |
| Workflow tools  | `<pm>` and Node.js, with the versions of the adapter                                     | `uv`                                                              |
| Compare command | The installed CLI (`<pm> exec evalmany compare`)                                         | `uvx evalmany@<version> compare`                                  |

The manifest rows differ in what an addition is and in what init cannot edit:

- TypeScript adds two scripts. A script that exists with another text is a conflict that `--force` replaces, and so is a `scripts` value that is not an object. A duplicate key in `package.json` is an error (exit 1): init cannot tell which value counts.
- An alpha CLI keeps the alpha in the dependency floor (`^0.1.0-alpha.1` or `>=0.1.0a1,<0.2`). A stable floor would exclude the CLI's own release.
- Python adds the requirements (`pytest-evalmany`, `evalmany`, and for a real model its client and replay) that `[dependency-groups]` `dev` and `project.dependencies` lack, each with the [release range](../docs/design.md#versions-and-metadata) of `evalmany`. A requirement with the same name in any other form stays as it is. These are conflicts that `--force` cannot replace: `dependency-groups` or its `dev` has another type, or one of them is written as an inline table or as dotted keys. The user edits `pyproject.toml`.
- A manifest that is not valid JSON or TOML is an error (exit 1), not a conflict. The message names the file by its path (the TypeScript CLI uses an absolute path in every read error). A `package.json` may start with a byte order mark, as npm allows; `init` keeps it.

### Install commands

For Python with pip, the `install` row is `pip install` and each requirement that init manages, not `--group dev`: the pip of a new virtual environment can be older than 25.1. A part with `<` or `>` prints in double quotes.

In a Jest project that uses CommonJS, `--model ai-sdk` installs `ai@^6.0.214` if `ai` is not declared. AI SDK 7 is ESM-only. For a declared `ai` dependency, init refuses a range that excludes compatible AI SDK 6 releases or an incompatible installed version and names the alternatives.

For TypeScript, the `install` row uses the detected or selected package manager:

| Manager | Command                             |
| ------- | ----------------------------------- |
| npm     | `npm install --save-dev <packages>` |
| pnpm    | `pnpm add --save-dev <packages>`    |
| Yarn    | `yarn add --dev <packages>`         |
| Bun     | `bun add --dev <packages>`          |

## Fixtures

The tests of both CLIs read [fixtures/init/](fixtures/init/). Each file is an array of rows, or an object of arrays.

| File                                                         | Rows                                                                                                                                              |
| ------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| [gitignore.json](fixtures/init/gitignore.json)               | `text` and whether it `ignored` `eval-results/`                                                                                                   |
| [gitignore-update.json](fixtures/init/gitignore-update.json) | `before` (text, or `null` for no file) and the `after` text that init writes                                                                      |
| [workflow-fill.json](fixtures/init/workflow-fill.json)       | a workflow `template`, its `values`, and the `result` or the `error`                                                                              |
| [workflow-marker.json](fixtures/init/workflow-marker.json)   | `text` of a workflow file and its `status`                                                                                                        |
| [workflow-names.json](fixtures/init/workflow-names.json)     | A project `folder` (`null` for the Git root) and the `file` of its workflow                                                                       |
| [diff.json](fixtures/init/diff.json)                         | The `display` path, the `before` and `after` text (`null` for no file), `remove`, and the `diff` text                                             |
| [plan-states.json](fixtures/init/plan-states.json)           | `files`: the `role` of a file, the `state` on disk, `force` and the `action`. `omittedWorkflow`: the same for a workflow that init does not write |
| [write-conflicts.json](fixtures/init/write-conflicts.json)   | A planned `action`, original `before` text and intervening `current` text; `null` means absent; every conflict preserves all destinations         |
| [workspace-globs.json](fixtures/init/workspace-globs.json)   | A workspace `pattern`, a folder `path` from the workspace folder, and whether the pattern `selects` it                                            |
| [pnpm-workspace.json](fixtures/init/pnpm-workspace.json)     | The `text` of a `pnpm-workspace.yaml` and the `packages` that init reads from it (only the TypeScript CLI reads this file)                        |
| [agent-docs.json](fixtures/init/agent-docs.json)             | The `line` that init prints for coding agents                                                                                                     |

`plan-states.json` names a file by its role, because the paths differ by ecosystem: `eval`, `workflow`, `ignore` and `manifest`.

- A `state` is `absent`, `same` (the text that init writes) or `different` (a text that lacks what init adds, or differs from it).
- A workflow that init does not write is `intact`, `edited` or `unrecognized`, and the rows give the arguments that omit it (`--ci none`, or `--model openai --no-replay`).
- The tests build each state in a scratch project and read the action in the row of the plan.
