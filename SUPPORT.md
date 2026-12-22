# Support

trialkit is pre-1.0 and pre-release: nothing is on npm or PyPI yet. The API can change between 0.x versions, and a fix lands on `main` rather than on an older line. Only the latest version and `main` are supported.

## Where to ask

- **A question about use:** [GitHub Discussions](https://github.com/lzehrung/trialkit/discussions). Read the [guide](docs/guide.md) and the README of the package first.
- **A bug:** [open an issue](https://github.com/lzehrung/trialkit/issues/new/choose) with a minimal reproduction. Use a fake or recorded model reply.
- **A feature or API change:** [open an issue](https://github.com/lzehrung/trialkit/issues/new/choose) that describes the problem first. See [Governance](GOVERNANCE.md).
- **A vulnerability:** report it privately. See the [security policy](.github/SECURITY.md).

## What is supported

- The runners and versions in the [README](README.md#requirements-and-install): Vitest, Jest, `node:test` and pytest, on Node.js 22.23.4+ and Python 3.11+.
- The packages in the [package tables](README.md#packages). `@trialkit/studio` is alpha and unpublished.
- Platforms: no hosted workflow runs on macOS ([Platform coverage](CONTRIBUTING.md#platform-coverage)).

We do not give help with your model provider, your prompts or the quality of your judge.
