# trialkit comparison comment

A GitHub Action that posts the Markdown of `trialkit compare` to a pull request as one comment. It updates the comment only for runs of the current PR head. The action is one JavaScript file with no dependencies, [`comment.mjs`](comment.mjs): read it before you give it a token that can write pull requests.

## Use

Run `trialkit compare --format markdown --out comparison.md` in one job and keep the file. Post it from a second job that has no checkout of the pull request and one right, `pull-requests: write`:

```yaml
comment:
  needs: compare
  if: ${{ !cancelled() && github.event.pull_request.head.repo.full_name == github.repository }}
  runs-on: ubuntu-latest
  permissions:
    pull-requests: write
  steps:
    # Download the comparison to runner.temp/comparison with id: download_comparison
    # and continue-on-error: true.
    - uses: lzehrung/trialkit/action@<40-hex SHA of the release commit> # v0.1.0
      continue-on-error: true # a comment that fails to post must not fail the job
      with:
        file: ${{ steps.download_comparison.outcome == 'success' && format('{0}/comparison/comparison.md', runner.temp) || '' }}
```

`trialkit init` writes a workflow with both jobs. This repository's [check.yml](../.github/workflows/check.yml) runs the action from its own path (`uses: ./action`).
The generated comparison job explicitly checks out the PR head and base SHAs that the comment footer names. A custom workflow should use those refs too if it wants the same provenance.

| Input    | Default                     | Meaning                                                                                                                                                                                                                               |
| -------- | --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `file`   | Omitted                     | The `--out` file of `trialkit compare --format markdown`. A relative path starts in the workspace.                                                                                                                                    |
| `marker` | `<!-- trialkit-compare -->` | The first line of the comment, which the next run looks for. Hidden when it is an HTML comment. One line of at most 64,512 characters: the comment keeps the rest for the comparison. Use another one for each package of a monorepo. |
| `token`  | `${{ github.token }}`       | A token that can write pull requests.                                                                                                                                                                                                 |
| `author` | `github-actions[bot]`       | The login that wrote the comments, for a token of an app. `github.token` is one. For the token of another app, give its bot, such as `my-app[bot]`.                                                                                   |

The output `url` is the address of the comment.

## What it does

| Situation                                                      | Result                                                                                                                                                                                                                              |
| -------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| No comment of the token's account has the marker as first line | Posts the comment: the marker, the comparison, and a line with the head and base commits of the pull request                                                                                                                        |
| One has                                                        | Edits it (the oldest, when there are several). A comment that someone else wrote with the marker is left alone                                                                                                                      |
| `file` is omitted, or the file is missing or blank             | Replaces the comment with `Not compared` and a link to the workflow run. Leave `file` empty when download was skipped or failed, even if a file reached the destination.                                                            |
| The event head differs from the current head                   | Writes a notice without changing the comment, even when the run has no comparison.                                                                                                                                                  |
| The comment would have more than 65,536 characters             | Cuts the comparison at the last line boundary that fits, or inside the line when none fits. Links the workflow run and writes a UTF-8 summary capped at 1 MiB, including its final newline. GitHub refuses a longer body or summary |
| The event has no pull request (`push`)                         | Writes a notice and ends with exit code 0                                                                                                                                                                                           |
| The pull request is from a fork, under `pull_request`          | Writes a notice and ends with exit code 0: the token is read-only. Comments on fork pull requests need a `workflow_run` design, which this action does not have                                                                     |
| A GitHub request fails or times out outside the head check     | Fails the step with the message of GitHub. A 403 `Resource not accessible by integration` says to give the job `permissions: pull-requests: write`                                                                                  |

If GitHub cannot verify the current PR head, the action writes the comparison to the job summary and warns without changing the comment. Other GitHub API failures still fail the step. A comparison that is too long for the comment goes to the job summary before any API request.

Anyone can write a comment that starts with the marker, so the action edits only comments that its own account wrote. A user token is its own account: `GET /user` names it, and `author` is ignored. An app token has no user (`github.token` is one): GitHub refuses `GET /user` with 403, and the account is `author`, which is `github-actions[bot]` by default, the writer of the comments of `github.token`. With the token of another app, set `author` to its bot, such as `my-app[bot]`. The type of an account is no proof: another bot with the marker is not edited. Any other answer to `GET /user`, such as 401 or 500, fails the step.

When a newly posted comment has a different author from the expected account, the action warns that the next run cannot find it and names the `author` to set.

When the summary is also truncated, both it and the comment say so. This standalone action does not upload a full-report artifact or promise one exists: publish the comparison file separately if you need the complete report. Generated workflows do upload that file as their comparison artifact.

## Pin the action by commit SHA

A tag can move, and a commit SHA cannot. Pin `uses:` to the full SHA of a release commit, and write the version after it in a comment:

```yaml
- uses: lzehrung/trialkit/action@<40-hex SHA of the release commit> # v0.1.0
```

1. Find the commit of the release. For an annotated tag, `git ls-remote https://github.com/lzehrung/trialkit 'refs/tags/v0.1.0^{}'` prints it. `gh api repos/lzehrung/trialkit/commits/v0.1.0 --jq .sha` prints it for any tag.
2. Write all 40 characters. A policy that requires pinned actions accepts nothing shorter.
3. Keep the comment with the version. Dependabot (`package-ecosystem: github-actions`, see [dependabot.yml](../.github/dependabot.yml)) opens a pull request for each new release and changes the SHA and the comment together.

There is no floating tag such as `v0`. Each release has one `v<version>` tag, which is also the version of the `trialkit` CLI, and `trialkit init` pins the action to the commit of its own release. Update the action pin and the `file` input together when adopting the download check above.
