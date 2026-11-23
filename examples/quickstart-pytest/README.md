# Example: quickstart for pytest

A pytest eval of a support-message router. Each case repeats, the verdict is a majority, and hand-written replies keep the run offline. No API key and no network call.

From the repository root, after `uv sync`:

```sh
uv run pytest examples/quickstart-pytest -v
```

From this directory, `pnpm test -v` runs the same tests with the root Python environment (`uv run --project ../.. pytest -c pyproject.toml -v`). `pnpm typecheck` checks the app, the fake and the tests with `mypy --strict`. The router tests print:

```text
test_router.py::test_password_reset PASSED (3/3 trials passed)           [ 60%]
test_router.py::test_duplicate_charge PASSED (3/4 trials passed)         [ 70%]
test_router.py::test_upload_crash PASSED (3/4 trials passed)             [ 80%]
test_router.py::test_email_change PASSED (3/4 trials passed)             [ 90%]
test_router.py::set checks PASSED                                        [100%]
```

- `trials=5` and `verdict="majority"`. Early stop ends a case at three passes or three failures. A wrong answer or invalid model JSON fails a trial. Infrastructure errors stay separate.
- The set checks require a pass rate of at least 0.75, and every case tagged `regression` to pass. `-k "duplicate or checks"` runs the case `test_duplicate_charge` and the set checks: `set checks` shows `PASSED`, and the warning `pass rate: skip — partial: 1 of 4 cases ran` says that the check `pass rate` was skipped (`partial_checks="skip"`), not passed. `-k duplicate` alone deselects `set checks`, so no check runs.
- The replies are written by hand, not recorded. They show trial counts. To compare trial rates, set `early_stop=False` and use the same trial policy on both sides. The adapter writes JSON Lines to `eval-results/` in the working directory. The tests annotate the fixture `eval_run` with `RunFixture` from `trialkit.pytest` and the output with the `Reply` type of the app.

## Files

| File             | Role                                                                                     |
| ---------------- | ---------------------------------------------------------------------------------------- |
| `app.py`         | One model call through a small protocol, then a JSON parse. The eval runs this function. |
| `fake_model.py`  | Canned replies in order, including wrong routes and JSON that a token limit cut off.     |
| `test_router.py` | `describe_eval("support-router", ...)` and one test per message.                         |
| `test_app.py`    | Ordinary pytest for the parser.                                                          |
| `conftest.py`    | Puts this folder on the import path.                                                     |

Next: [minimal Vitest](../minimal/README.md), [replay](../replay/README.md), [history and PR gates](../history/README.md), [black-box HTTP](../blackbox/README.md).
