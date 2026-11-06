# Example: quickstart for pytest

Test a support-message router with pytest. Repeat each case and use a majority verdict; hand-written fake model replies keep the example offline.

```python
pytestmark = describe_eval(
    "support-router",
    task=route,
    trials=5,
    verdict="majority",
    checks=[rate("regression pass rate", where=tag("regression")).at_least(1)],
)


@eval_case(tags=["regression"])
def test_duplicate_charge(run):
    reply = run(DUPLICATE_CHARGE)
    assert reply["intent"] == "billing"
    assert reply["escalate"] is True
```

- `app.py` calls a model through a small protocol and parses its JSON reply. The eval runs the same app code.
- `fake_model.py` supplies canned replies in order, including wrong routes and incomplete JSON. These are not model recordings.
- `test_router.py` checks the replies; `test_app.py` tests the parser with ordinary pytest.

## Run it

From the repository root, after `uv sync`:

```sh
uv run pytest examples/quickstart-pytest -v
```

From this directory, `pnpm test` uses the root Python environment:

```sh
uv run --project ../.. pytest -c pyproject.toml -v
```

`pnpm typecheck` checks the app and fake with `mypy --strict`.

Observed case output:

```text
test_router.py::test_password_reset PASSED (3/3 trials passed)
test_router.py::test_duplicate_charge PASSED (3/4 trials passed)
test_router.py::test_upload_crash PASSED (3/4 trials passed)
test_router.py::test_email_change PASSED (3/4 trials passed)
test_router.py::set checks PASSED
```

No API key or network call is needed. The adapter writes JSON Lines records to `eval-results/` in the working directory.

With `trials=5` and `verdict="majority"`, early stop ends a case at three passes or three failures. A wrong answer or invalid model JSON fails a trial; infrastructure errors stay separate.

The tagged set check requires every `regression` case to pass. To select the duplicate-charge case, add `-k duplicate`; set checks that need excluded cases do not pass on partial results.

These deterministic replies demonstrate trial counts, not real-model reliability. For trial-rate comparisons, use `early_stop=False` and the same trial policy on both sides.

## Next steps

- [Minimal Vitest example](../minimal/README.md): a recorded model reply and an LLM judge.
- [Replay](../replay/README.md): record HTTP replies and replay them offline.
- [History and PR gates](../history/README.md) and [black-box HTTP evals](../blackbox/README.md).
