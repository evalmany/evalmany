# Security policy

Report a vulnerability privately, through a [GitHub security advisory](https://github.com/lzehrung/trialkit/security/advisories/new). Do not open a public issue or pull request for it. Name the package and its version or commit, and give the steps or a failing test that show the problem.

## Response targets

- We acknowledge a report within 7 days.
- Within 90 days we ship a fix or tell you our decision and why.

We credit the reporter in the advisory unless you ask us not to.

## Scope

In scope:

- The packages of this repository, released or not: the `@trialkit/*` npm packages and the `trialkit-*` and `pytest-trialkit` Python packages.
- The `trialkit` CLI.
- The [pull-request comment action](https://github.com/lzehrung/trialkit/blob/main/action/README.md).
- [Studio](https://github.com/lzehrung/trialkit/blob/main/packages/studio/README.md#security) (`@trialkit/studio`, alpha). It runs a local server, and its README states what that server must refuse. A request that the server accepts against one of those rules is a vulnerability: a wrong `Host`, no token, a cross-origin POST, or model output that runs as script in the page.

Out of scope: the example apps, and vulnerabilities in a dependency that trialkit does not expose (report those upstream).

trialkit is pre-release (nothing is on npm or PyPI yet), so a fix lands on `main`.
