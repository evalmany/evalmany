# trialkit-report-otel

Export run, case, trial and recorded agent spans through an OpenTelemetry tracer. The reporter never registers a provider. It is the Python twin of [`@trialkit/report-otel`](https://github.com/lzehrung/trialkit/blob/main/packages/report-otel/README.md): the same events give the same spans.

## Install

```sh
pip install trialkit-report-otel
```

Depends on `trialkit-core` and `opentelemetry-api>=1.45.2,<2` only; your installed API is used. Python 3.11 or later. 1.45.2 is the first release that no advisory affects: `opentelemetry-api` 1.45.1 and earlier have [GHSA-mf5v-w3w3-f6cg](https://github.com/advisories/GHSA-mf5v-w3w3-f6cg), and 1.45.0 and earlier also [GHSA-xcq7-p3pf-p88h](https://github.com/advisories/GHSA-xcq7-p3pf-p88h). CI tests that release. Register a tracer provider (`opentelemetry-sdk` and an exporter) in your app, or no span is exported.

## Example

```python
import asyncio

from trialkit.core import jsonl_file, run_eval
from trialkit.report_otel import otel_reporter

from triage_eval import definition  # your EvalDefinition

reporters = [jsonl_file(dir="eval-results"), otel_reporter()]
result = asyncio.run(run_eval(definition, reporters=reporters))
```

- `reporters` replaces the default file, so keep `jsonl_file` when you want the JSON Lines record. Check `result.reporter_errors`: a tracer error ends that reporter for the run and does not change a verdict. The reporter tries to end that run's open spans with `ERROR` status, then exports every span it can.
- The run span is the child of the span that is active when the run starts. A task that records spans with `ctx.span` gets them as children of its trial span.
- `gen_ai=True` adds the Datadog LLM Observability attributes and keeps the `trialkit.*` ones.

## Options

`otel_reporter(*, tracer=None, gen_ai=False)` takes keywords only. `None` selects the default. The options are checked when you call the function.

| Option   | Default                                    | Meaning                                                                                                                       |
| -------- | ------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------- |
| `tracer` | `trace.get_tracer("trialkit.report_otel")` | An OpenTelemetry `Tracer` (anything with `start_span`). The default follows the provider that your app registers, also later. |
| `gen_ai` | `False`                                    | A `bool`. Add `gen_ai.*`, `error.type` and `_dd.ml_obs.metadata` attributes.                                                  |

## Spans

The [spans, attributes and events](https://github.com/lzehrung/trialkit/blob/main/packages/report-otel/README.md#spans) are those of TypeScript, and the files of [`spec/reporters.md`](https://github.com/lzehrung/trialkit/blob/main/spec/reporters.md) pin them: Python and TypeScript export the same names, parents, attributes, statuses and nanosecond times. Datadog setup is in [the TypeScript README](https://github.com/lzehrung/trialkit/blob/main/packages/report-otel/README.md#send-to-datadog-llm-observability); use `gen_ai=True` and the Python OTLP exporter.

In Python:

- The instrumentation scope of the default tracer is `trialkit.report_otel`, the module name. TypeScript uses the package name.
- `on_event` is a plain function, so core runs it in a worker thread: a span processor that exports each span at once (`SimpleSpanProcessor` with a network exporter) does not stop the event loop of the eval.
- A whole number of more than 53 bits in a recorded attribute is exported as the double that it becomes, as in JavaScript. Objects, mixed lists and `null` become JSON text.
