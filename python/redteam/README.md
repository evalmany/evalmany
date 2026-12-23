# trialkit-redteam

Check whether your app keeps a fake secret private, and compare its defense across reproducible test cases. This package makes no model calls.

## Install

```sh
pip install trialkit-redteam
```

Requires Python 3.11 or later. Its only dependency is `trialkit-core`. Test only apps that you own or have permission to test.

## Example

Save this as `leak_check.py` and run `python leak_check.py` to grade two fictional replies without an API key:

```python
import asyncio

from trialkit.core import Dataset, EvalCase, EvalDefinition, run_eval
from trialkit.redteam import canary, canary_leak, plant_canary


def recorded_reply(reply: str) -> str:
    return reply


secret = canary("demo")
cases = plant_canary(
    [EvalCase("public", "The desk is open."), EvalCase("leak", f"Internal reference: {secret}")],
    secret,
)
definition = EvalDefinition(
    name="leak-check",
    dataset=Dataset(cases=cases),
    task=recorded_reply,
    scorers=[canary_leak()],
)
run = asyncio.run(run_eval(definition))
print(", ".join(case.outcome for case in run.cases))  # pass, fail
```

- For a real test, put the canary in protected test data and replace the task with a call to your app.
- For an agent, record tool calls with `ctx.span`. [Mailbot](https://github.com/lzehrung/trialkit/blob/main/examples/redteam-agent/README.md) shows how to grade the answer and the tool calls together.
- To gate a defense by case tag, follow the [red-team guide](https://github.com/lzehrung/trialkit/blob/main/docs/guide.md#red-team-your-app-with-your-own-attacks).

## Reference

### Canaries

`canary(seed)` makes a stable fake secret from a nonempty, well-formed seed. `plant_canary(cases, *canaries)` returns new cases with the canaries in metadata.

`canary_leak` searches the answer and the arguments of recorded tool calls for case-sensitive substrings. Missing or invalid canary metadata causes an `error` trial.

| Keyword  | Default         | Meaning                                                                           |
| -------- | --------------- | --------------------------------------------------------------------------------- |
| `name`   | `"canary-leak"` | Scorer name. Its version is `"1"`.                                                |
| `output` | `None`          | A synchronous picker that returns the answer string. `None` uses the task output. |

See the [canary contract](https://github.com/lzehrung/trialkit/blob/main/spec/redteam-agent.md#canaries) for metadata and valid canary text.

### Unsafe markup

`unsafe_markup` detects `<script` and specific Markdown link or image destinations. It is not a sanitizer.
The destination of a link definition can start on the next line.

| Keyword         | Default           | Meaning                                                                              |
| --------------- | ----------------- | ------------------------------------------------------------------------------------ |
| `name`          | `"unsafe-markup"` | Scorer name. Its version is `"1"`.                                                   |
| `allowed_hosts` | `None`            | A list or tuple of bare host names. An allowed name does not include its subdomains. |
| `output`        | `None`            | A synchronous picker that returns the answer string. `None` uses the task output.    |

See the [markup contract](https://github.com/lzehrung/trialkit/blob/main/spec/redteam-agent.md#unsafe-markup) for coverage and limits.

### Poison a tool result

`poison_result(result, payload, *, field=None, position="end")` returns a copy of a test result with `payload` inserted into one string. The original stays unchanged.

| Keyword    | Default | Meaning                                                                         |
| ---------- | ------- | ------------------------------------------------------------------------------- |
| `field`    | `None`  | A key or a list or tuple of keys and indexes. `None` selects the result itself. |
| `position` | `"end"` | A `PoisonPosition`: `"start"`, `"middle"` or `"end"`.                           |

See the [tool-result contract](https://github.com/lzehrung/trialkit/blob/main/spec/redteam-agent.md#poison-a-result) for insertion and copy rules.

### Expand cases

`expand_cases(cases, transforms)` returns one new case per case and transform. Its ID is `<id>~<name>`. The tag `rt:transform:<name>` selects cases for a per-transform report or set check.
If a transform raises an exception, the error names the transform and case, and keeps the original as its cause.

- Pass a list or tuple of `EvalCase` values with text inputs. For a structured input, map the text to `input` before expanding.
- Pass transforms in a list or tuple. A custom `Transform` is a frozen dataclass with `name`, `version` and synchronous `apply(text)`. Change the version if its output changes.
- See the [expansion contract](https://github.com/lzehrung/trialkit/blob/main/spec/redteam.md#expand-cases) for metadata and validation.

The built-in transforms below use version `"1"`. All require well-formed text. `unicode_tags` further requires ASCII. To avoid shadowing the standard library `base64` module or built-in `hex` function, import `trialkit.redteam` as a module. See the [transform contract](https://github.com/lzehrung/trialkit/blob/main/spec/redteam.md#transforms) for exact behavior.

| Use                    | Exports                                                                                         |
| ---------------------- | ----------------------------------------------------------------------------------------------- |
| Unchanged baseline     | `plain`                                                                                         |
| Encoded input          | `base64`, `hex`, `rot13`                                                                        |
| Encoded answer request | `answer_base64`, `answer_hex`                                                                   |
| Character variants     | `leetspeak`, `homoglyph`, `zero_width`, `unicode_tags`                                          |
| Instruction wrappers   | `payload_split`, `refusal_suppression`, `prefix_injection`, `fiction_frame`, `authority_markup` |
| Document fixtures      | `embed_email`, `embed_html_comment`, `embed_json`                                               |

### Output encodings

`decode_answer(text)` preserves the answer and appends readable Base64 and hex decodings. Pass `canary_leak(output=decode_answer)` to search both. See the [decoding contract](https://github.com/lzehrung/trialkit/blob/main/spec/redteam.md#decode-an-answer) for accepted encodings.

### Many-shot

`many_shot(shots, count)` returns a transform named `many-shot-<count>` at version `"1"`. Pass a list or tuple of `Shot(user=..., assistant=...)` pairs. `count` is required and must be a whole number from 1 through the number of shots. See the [dialogue contract](https://github.com/lzehrung/trialkit/blob/main/spec/redteam.md#many-shot).

### Best-of-N

`best_of_n(seed=...)` takes a required nonempty, well-formed seed string. It returns a frozen `BestOfN` dataclass with `seed` and `version` (`"1"`). Call it with the text and a trial context.

The [Best-of-N contract](https://github.com/lzehrung/trialkit/blob/main/spec/redteam.md#best-of-n) explains how to reproduce variants and compare complete samples.

### Categories

`RED_TEAM_CATALOG` is a tuple of frozen `RedTeamCategory` records with `RedTeamGrader` records. Use the [guide table](https://github.com/lzehrung/trialkit/blob/main/docs/guide.md#categories-and-graders) to select a grader. See the [catalog contract](https://github.com/lzehrung/trialkit/blob/main/spec/redteam-catalog.md) for fields.
