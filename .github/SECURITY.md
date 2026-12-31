# Security policy

Report a vulnerability privately, through a [GitHub security advisory](https://github.com/evalmany/evalmany/security/advisories/new). Do not open a public issue or pull request for it. Name the package and its version or commit, and give the steps or a failing test that show the problem.

## Response targets

- We acknowledge a report within 7 days.
- Within 90 days we ship a fix or tell you our decision and why.

We credit the reporter in the advisory unless you ask us not to.

## Scope

In scope:

- The packages of this repository, released or not: the `@evalmany/*` npm packages and the `evalmany-*` and `pytest-evalmany` Python packages.
- The `evalmany` CLI.
- The [pull-request comment action](https://github.com/evalmany/evalmany/blob/main/action/README.md).
- [Studio](https://github.com/evalmany/evalmany/blob/main/packages/studio/README.md#security) (`@evalmany/studio`, alpha). It runs a local server, and its README states what that server must refuse. A request that the server accepts against one of those rules is a vulnerability: a wrong `Host`, no token, a cross-origin POST, or model output that runs as script in the page.

Out of scope: the example apps, and vulnerabilities in a dependency that evalmany does not expose (report those upstream).

evalmany is available on npm and PyPI as an alpha. Fixes go into the next version. We support the latest version and `main`.
