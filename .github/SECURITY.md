# Security policy

Report a vulnerability privately, through a [GitHub security advisory](https://github.com/lzehrung/trialkit/security/advisories/new). Do not open a public issue or pull request for it. Name the package and its version or commit, and give the steps or a failing test that show the problem.

trialkit is pre-release (nothing is on npm or PyPI yet), so a fix lands on `main`.

The [studio](https://github.com/lzehrung/trialkit/blob/main/packages/studio/README.md#security) (`@trialkit/studio`, alpha) runs a local server, and its README states what that server must refuse. A request that the server accepts against one of those rules is a vulnerability: a wrong `Host`, no token, a cross-origin POST, or model output that runs as script in the page.
