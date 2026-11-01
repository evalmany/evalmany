# Example: minimal

Start here. This is the smallest trialkit eval that an app can use.

- `src/classify.ts` is the production code: one model call that returns the category of a support ticket.
- `classify.eval.test.ts` is the eval: three cases, the `exact` scorer, and three trials for each case. A case passes when most trials pass (`verdict: 'majority'`).
- By default the OpenAI client gets a fake `fetch` (`fake-openai.ts`), so the test makes no network call and costs nothing. The SDK and `classify` still run.
- With `TRIALKIT_LIVE=1` and `OPENROUTER_API_KEY` set, the same eval calls a real model through [OpenRouter](https://openrouter.ai): by default `deepseek/deepseek-v4.1-flash`, so a run of 9 calls costs less than one cent. `TRIALKIT_MODEL` sets any other OpenRouter model id.

Run it from this folder:

```sh
pnpm test                                                  # the fake model
TRIALKIT_LIVE=1 OPENROUTER_API_KEY=sk-or-... pnpm test     # DeepSeek V4.1 Flash
TRIALKIT_LIVE=1 TRIALKIT_MODEL=openai/gpt-oss-120b pnpm test  # another model
```

Each case is one Vitest test, named by the case id.

Next: [`examples/support-triage`](../support-triage) shows every level: recorded replies (cassettes), a black-box eval of a service, judges, and several models.
