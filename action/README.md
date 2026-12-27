# evalmany comparison comment

A GitHub Action that posts the Markdown of `evalmany compare` to a pull request as one comment. It updates the comment only for runs of the current PR head. The action is one JavaScript file with no dependencies, [`comment.mjs`](comment.mjs): read it before you give it a token that can write pull requests.

## Use

`evalmany init` writes both jobs in the [PR workflow](../spec/init.md#content). In a custom `pull_request` workflow, replay the PR base and head into `base-results` and `head-results` in the `compare` job. Set that job's `outputs.comparison_artifact` to `${{ steps.upload_comparison.outputs.artifact-id }}` and add these steps after replay:

```yaml
- name: Compare with the base
  id: verdict
  shell: bash
  run: |
    folder=$(mktemp -d "$RUNNER_TEMP/evalmany-compare.XXXXXX") || exit 1
    out="$folder/comparison.md"
    status=0
    evalmany compare base-results head-results --fail-on-regression --format markdown --out "$out" || status=$?
    if [ -s "$out" ]; then
      printf 'comparison=%s\n' "$out" >> "$GITHUB_OUTPUT"
    fi
    exit "$status"
- uses: actions/upload-artifact@cf430e030ddbb5b0abf93d22962f4752f3646cd9 # v7.0.2
  id: upload_comparison
  if: ${{ !cancelled() && steps.verdict.outputs.comparison != '' }}
  with:
    name: evalmany-comparison
    path: ${{ steps.verdict.outputs.comparison }}
    if-no-files-found: error
```

The upload condition keeps a fresh report even when the gate fails, but skips upload when the run was cancelled or wrote no report.

Add the `comment` job below under `jobs` and [replace the action pin](#pin-the-action-by-commit-sha). This job can write pull requests and does not check out the PR.

```yaml
comment:
  needs: compare
  if: ${{ !cancelled() && github.event.pull_request.head.repo.full_name == github.repository }}
  runs-on: ubuntu-latest
  permissions:
    pull-requests: write
  steps:
    - uses: actions/download-artifact@9000827ccba6bdab643e8b6fd33ac0654aef8333 # v8.0.2
      id: download_comparison
      if: ${{ needs.compare.outputs.comparison_artifact != '' }}
      continue-on-error: true
      with:
        artifact-ids: ${{ needs.compare.outputs.comparison_artifact }}
        path: ${{ runner.temp }}/comparison
    - uses: evalmany/evalmany/action@<40-hex SHA of the release commit> # <release tag>
      continue-on-error: true # a comment that fails to post must not fail the job
      with:
        file: ${{ steps.download_comparison.outcome == 'success' && format('{0}/comparison/comparison.md', runner.temp) || '' }}
```

Replay the same commits that the comment footer names: `github.event.pull_request.base.sha` and `github.event.pull_request.head.sha`.

| Input    | Default                     | Meaning                                                                                                                                                                                          |
| -------- | --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `file`   | Omitted                     | The `--out` file of `evalmany compare --format markdown`. A relative path starts in the workspace.                                                                                               |
| `marker` | `<!-- evalmany-compare -->` | The first line of the comment, which the next run looks for. Hidden when it is an HTML comment. One line of at most 64,512 UTF-16 code units. Use another marker for each package of a monorepo. |
| `token`  | `${{ github.token }}`       | A token that can write pull requests.                                                                                                                                                            |
| `author` | `github-actions[bot]`       | The login that wrote the comments, for a token of an app. `github.token` is one. For the token of another app, give its bot, such as `my-app[bot]`.                                              |

The output `url` is the address of the comment.

## What it does

| Situation                                                      | Result                                                                                                                                                                                                                      |
| -------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| No comment of the token's account has the marker as first line | Posts the comment: the marker, the comparison, and a line with the head and base commits of the pull request                                                                                                                |
| One has                                                        | Edits it (the oldest, when there are several). A comment that someone else wrote with the marker is left alone                                                                                                              |
| `file` is omitted, or the file is missing or blank             | Posts or replaces the comment with `Not compared` and a link to the workflow run, so the comment never shows an older push. Leave `file` empty when download was skipped or failed, even if a file reached the destination. |
| The event head differs from the current head                   | Writes a notice without changing the comment, even when the run has no comparison.                                                                                                                                          |
| The comment would exceed 65,536 UTF-16 code units              | Cuts the comparison at the last line boundary that fits, or inside the line when none fits. Links the workflow run and writes a summary capped at 1 MiB of UTF-8, including its final newline.                              |
| The event has no pull request (`push`)                         | Writes a notice and ends with exit code 0                                                                                                                                                                                   |
| The pull request is from a fork, under `pull_request`          | Writes a notice and ends with exit code 0: the token is read-only. Comments on fork pull requests need a `workflow_run` design, which this action does not have                                                             |
| A GitHub request fails or times out outside the head check     | Fails the step with the message of GitHub, or with the start of a 2xx body that is not a comment. A 403 `Resource not accessible by integration` says to give the job `permissions: pull-requests: write`                   |

- If GitHub cannot verify the current PR head, the action writes the comparison to the job summary and warns, without changing the comment. Other GitHub API failures fail the step. A comparison too long for the comment goes to the job summary before any API request.
- The action edits only comments that its own account wrote. For a user token, `GET /user` names the account and `author` is ignored. For an app token (`GET /user` returns 403), the action matches `author` (default `github-actions[bot]`). Any other `GET /user` error, such as 401 or 500, fails the step.
- If a new comment has a different author than expected, the action warns that the next run cannot find it, and names the `author` to set.
- If the summary is also truncated, both it and the comment say so. The action uploads no artifact: publish the comparison file separately when you need the complete report. Generated workflows upload that file as their comparison artifact.

## Pin the action by commit SHA

A tag can move, and a commit SHA cannot. Pin `uses:` to the full SHA of a release commit, and write the version after it in a comment:

```yaml
- uses: evalmany/evalmany/action@<40-hex SHA of the release commit> # <release tag>
```

1. Set `TAG` to the release tag. For an annotated tag, `git ls-remote https://github.com/evalmany/evalmany "refs/tags/$TAG^{}"` prints its commit. `gh api "repos/evalmany/evalmany/commits/$TAG" --jq .sha` prints it for any tag.
2. Write all 40 characters. A policy that requires pinned actions accepts nothing shorter.
3. Keep the comment with the version. Dependabot (`package-ecosystem: github-actions`, see [dependabot.yml](../.github/dependabot.yml)) opens a pull request for each new release and changes the SHA and the comment together.

There is no floating tag such as `v0`. Each release has one `v<version>` tag, which is also the version of the `evalmany` CLI, and `evalmany init` pins the action to the commit of its own release. Update the action pin and the `file` input together when adopting the download check above.
