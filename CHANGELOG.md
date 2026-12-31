# Changelog

## 0.1.0-alpha.1 - 2026-12-31

The first alpha. Run LLM evals in your TypeScript or Python test runner, replay recorded replies offline, and compare saved runs to distinguish wrong answers from infrastructure errors.

Names, options and file formats can still change before 0.1.0. The `0.1.0-alpha.0` and `0.1.0a0` packages were early previews; use this version instead.

### Included

- **Runners:** Vitest, Jest, `node:test` and pytest, with repeated trials, verdict rules and time limits.
- **Scoring:** deterministic scorers, LLM and decision-model judges, 51 metric recipes, and calibration against human labels. The [calibration results](https://evalmany.com/evidence/calibration/) say which recipes have public evidence.
- **Replay:** record model replies once and replay them in CI without an API key.
- **CLI:** HTML, Markdown and JSON reports, a pull request gate, `init` and `doctor`.
- **Cases:** JSON Lines, YAML and TOML files, and cases from traces.
- **Reporters:** JUnit, MLflow and OpenTelemetry.
- **Red teaming:** attack transforms, detectors, and a guide to test your own app.

### Supported versions

- Node.js 22.23.4 or later, with TypeScript 5.4 or later.
- Python 3.11 or later.
- Vitest `^4.1.12 || ^5.0.3`, Jest `^29.0.0 || ^30.0.0`, pytest `>=9.0.3,<10`.

Every change is checked on Linux. The full checks also ran on Windows for this release. Nothing is tested on macOS.

### Limits

- **Not tested live:** Databricks (MLflow and Unity Gateway) and Datadog. The MLflow reporters are tested against open-source MLflow 2.22.0, 3.2.0 and 3.19.0.
- **Experimental:** voice scorers, image recipes and embedding similarity.
- **Not published:** `@evalmany/studio`.
- Test a judge on your own labeled answers before it blocks a change.
