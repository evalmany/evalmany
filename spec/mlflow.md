# MLflow

`mlflow/` pins reporter requests: each fixture has options, fake experiments, events and the expected ordered HTTP requests. `{{mlflowRunId}}` and `{{experimentId}}` stand for ids assigned by the fake server. Metric values match within 1e-12. The reporter exports the config hash, not config contents; it also exports available cached-token, reasoning-token and cost metrics.

`mlflow-fake.json` pins key and param/tag value length boundaries for both fake servers.

A name that comes from your data is cut by whole characters, in UTF-16 code units as JavaScript counts them: a key at 250 units (`odd-names.json`, with an astral letter at the cut) and `stack_trace` at 1000 units (a test in each language, with an emoji at the cut). A pair of surrogates stays whole or goes, because a lone surrogate is no valid key or UTF-8 text.

Both packages check `host` and a literal `token` when a reporter, `uploadJsonl` / `upload_jsonl` or `loadPrompt` / `load_prompt` is made; a token callback's result is checked before each request. An error about them says what kind of value it got (`a number`, `an object`, `a blank string`, `a URL with a query or a fragment`), never the value: a token or the password of a URL is a secret. A `host` that has a user name or a password is refused, because neither default transport can send it and a request error would print it. The time limit of a request covers the token function.

`mlflow-prompts.json` pins `loadPrompt` / `load_prompt` requests and results or errors. A registered model version is a prompt when `mlflow.prompt.is_prompt` is `true` (case-insensitive) and it has `mlflow.prompt.text`. `_mlflow_prompt_type: chat` makes that text a JSON array of objects; a missing or other type leaves it as text. A fixture `reply` replaces the fake server's normal response with that JSON at status 200. See the [MLflow package README](../packages/report-mlflow/README.md) for the API.
