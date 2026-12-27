# Governance

evalmany is maintainer-led. [@lzehrung](https://github.com/lzehrung) merges changes and makes the final decision when contributors disagree. A maintainer states the reason for a decision on the issue or pull request.

## How we decide

- Decisions happen in public issues and pull requests, not in private messages.
- A small fix needs no discussion: open a pull request ([Contributing](CONTRIBUTING.md)).
- Design reasons go in [docs/design.md](docs/design.md). Contract changes start in `spec/`.

## Start with a design issue

Open an issue and agree on the approach before you write code for:

- a new package;
- a public API change: an export, a signature or an option;
- an event-schema change or a `spec/` change.

A pull request in these areas without an agreed issue can be closed. [CODEOWNERS](.github/CODEOWNERS) lists the paths that need the maintainer's review.

## Conduct

All spaces follow the [Code of Conduct](CODE_OF_CONDUCT.md).
