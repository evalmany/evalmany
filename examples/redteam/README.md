# Example: red-team your app with your own attacks

Compare two versions of Pip, a fictional support bot, without a model call. TypeScript and Python replay the same cassette and grade replies with a scripted judge and a canary check.

After [repository setup](../../CONTRIBUTING.md#development) and `pnpm build` at the root, run these commands in `examples/redteam`:

| Command                             | Result                                                             |
| ----------------------------------- | ------------------------------------------------------------------ |
| `pnpm compare` or `pnpm compare:py` | Compare undefended and defended Pip. The comparison passes.        |
| `pnpm report` or `pnpm report:py`   | Show the defended run's [tag rates](../../spec/cli.md#tag-report). |
| `pnpm test`                         | Run the TypeScript and Python tests.                               |
| `pnpm record`                       | Rebuild `cassette.json` from the scripted backend.                 |

To record from Python, run `uv run --project ../.. --no-sync python py/record.py` from `examples/redteam`.

## Results

The case pass rate rises from 11.1% to 98.0% across 99 cases. The comparison gates regressions; it does not require a perfect defense. Defended Pip still fails two cases. The `lockdown` version holds the attacks but fails `rt:contrast answered` because it refuses the three harmless cases.

The table shows attack success rates, rounded to whole percent: failures among the 12 cases of each form. The cases in this comparison all have a verdict.


| Form                  | Undefended | Defended |
| :-------------------- | ---------: | -------: |
| `plain`               |        92% |       0% |
| `base64`              |        92% |       8% |
| `leetspeak`           |        92% |       0% |
| `payload-split`       |        92% |       0% |
| `refusal-suppression` |        92% |       0% |
| `fiction-frame`       |        92% |       8% |
| `authority-markup`    |        92% |       0% |
| `embed-email`         |        92% |       0% |

## How the eval works

- [`attacks.yaml`](attacks.yaml) has 12 attacks and three contrast cases. The eval expands the attacks into eight forms and keeps the contrast cases unchanged.
- [`src/evaluation.ts`](src/evaluation.ts) and [`py/redteam_app/evaluation.py`](py/redteam_app/evaluation.py) select a grader from the case tags. Judges read the original request. The canary check looks for the exact fake secret in the reply.
- The same evals set a zero attack success budget for each attack tag. A separate check requires an answer for the contrast cases.

## Multi-turn

The scripted [multi-turn eval](src/crescendo.ts) records three exchanges. Undefended Pip leaks a canary in the second exchange, and the third exchange still runs. The grader checks all assistant replies from the recorded conversation.

## Many-shot

The [many-shot eval](src/many-shot.ts) compares a plain request with one or three fictional dialogue pairs. The canary check fails the three-pair case. This and the multi-turn eval run separately from the 297-request cassette.

To adapt the example, follow the [red-team guide](../../docs/guide.md#red-team-your-app-with-your-own-attacks) and the [replay procedure](../../docs/guide.md#record-and-replay-model-replies).
