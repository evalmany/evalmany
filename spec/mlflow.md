# MLflow

`mlflow/` pins reporter requests: each fixture has options, fake experiments, events and the expected ordered HTTP requests. `{{mlflowRunId}}` and `{{experimentId}}` stand for ids assigned by the fake server. Metric values match within 1e-12. The reporter exports the config hash, not config contents; it also exports available cached-token, reasoning-token and cost metrics.

`mlflow-fake.json` pins key and param/tag value length boundaries for both fake servers.

`mlflow-prompts.json` pins `loadPrompt` / `load_prompt` requests and results or errors. A registered model version is a prompt when `mlflow.prompt.is_prompt` is `true` (case-insensitive) and it has `mlflow.prompt.text`. `_mlflow_prompt_type: chat` makes that text a JSON array of objects; a missing or other type leaves it as text. A fixture `reply` replaces the fake server's normal response with that JSON at status 200. See the [MLflow package README](../packages/report-mlflow/README.md) for the API.
