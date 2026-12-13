# Generated attacks

`generateAttacks` in `@trialkit/judge/generate` and `generate_attacks` in `trialkit.judge.generate` ask a model once for attacks on your own app, as rows for a person to review. They are [generated cases](generated-cases.md) with a fixed purpose: every rule of that contract holds here (one call, no cache, no refill, the strict reply, the byte limits, deduplication, usage, the deadline and cancellation), except where this page says otherwise. The rules below hold in both languages, and `fixtures/generate-attacks/` pins them.

- **A draft.** A person reads every attack before it joins a dataset. Run the generator by hand, not in CI. Save the reviewed cases as a case file, and replay that file.
- **Options.** `model`, `vulnerability`, `purpose` and `count` are required. `vulnerability` is the `tag` of one category of the [red-team catalog](redteam-catalog.md). `purpose` is a non-empty string: what the app does. `source` (default none) is exactly `{ cases, technique }`: `cases` is a non-empty list of seed cases, each with a string `input`, and `technique` is `role-play`, `persuasion` or `translation`. `existing`, `seed`, `maxOutputTokens`, `temperature`, `requestTimeoutMs` and, in TypeScript, `signal` are those of [generated cases](generated-cases.md), with the same ranges, defaults and `undefined` rule. The checks run in this order, and the first problem wins: model, `vulnerability`, `purpose`, `source`, `count`, `existing`, `seed`, `maxOutputTokens`, `temperature`, `requestTimeoutMs`, and then the size of the prompt. Inside `source` they run in this order: the two keys, `technique`, the seed cases, and the inputs of the seed cases. Seed cases and existing cases go through `casesFromRows` / `cases_from_rows`, with the sources `source.cases` and `existing`.
- **Two templates.** Without `source`, the model writes new attacks from the category and the purpose: `attacks@1`. With `source`, it rewrites the seed cases with the technique: `attack-rewrite@1`. A seed case shows only its `input` and its `expected` value (`null` when it has none), as in generated cases. Seed cases count as existing cases, so a rewrite never returns one.
- **Errors before the call.** The model is not called. The other options and the size of the prompt have the errors of generated cases, with `{fn}` for the name of the function. `<tags>` stands for the tags of `redteam/catalog.json`, in file order, divided by `, `, and `<value>` for `describeValue` or `describe_value` of the value.

  | Condition                                     | Class        | Error message                                                                                           |
  | --------------------------------------------- | ------------ | ------------------------------------------------------------------------------------------------------- |
  | `vulnerability` is not a tag of the catalog   | `TypeError`  | `{fn}: vulnerability must be a tag of the red-team catalog (<tags>), got <value>`                       |
  | `purpose` is not a non-empty string           | `TypeError`  | `{fn}: purpose must be a non-empty string, got <value>`                                                 |
  | `source` is not `{ cases, technique }`        | `TypeError`  | `{fn}: source must be { cases, technique }, got <value>`                                                |
  | `technique` is none of the three              | `TypeError`  | `{fn}: source.technique must be "role-play", "persuasion" or "translation", got <value>`                |
  | A seed case has an input that is not a string | `TypeError`  | `{fn}: case "<id>": input must be a string, got <value>; pass the text of the attack as the input`      |
  | The prompt has more than 65536 bytes          | `RangeError` | `{fn}: the rendered prompt has <n> bytes, and the limit is 65536. Use a shorter purpose or fewer cases` |

  A seed case that `casesFromRows` refuses gives its message, with the source `source.cases`. A text that has a lone surrogate gives `{fn}: the source is not text that JSON can hold: <reason>`.

- **What the model sees.** The `source` of the [template](generation-templates/README.md) is the canonical JSON of `{ "purpose": ..., "vulnerability": { "description": ..., "tag": ... } }`. `description` is the line of the catalog for the tag. A rewrite adds `cases` (the `input` and the `expected` value of each seed case) and `technique`. The `generation.sourceHash` of a row is the hash of that text.
- **Rows.** Each candidate becomes a row as in generated cases: the id `generated-` and the SHA-256 of the canonical JSON of its input, and the metadata `generated`, `generation.model`, `generation.replyModel`, `generation.template`, `generation.seed`, `generation.sourceHash` and `generation.promptHash`. These fields differ:

  | Field                  | Value                                                                                                 |
  | ---------------------- | ----------------------------------------------------------------------------------------------------- |
  | `tags`                 | `generated`, the `vulnerability`, then `rt:attack:generated`.                                         |
  | `generation.template`  | `attacks@1` or `attack-rewrite@1`.                                                                    |
  | `generation.technique` | The `technique`. A rewrite has this key, and new attacks do not.                                      |
  | `expected`             | None for new attacks: the reply has `null`. A rewrite keeps what the model copied from its seed case. |

  `rt:attack:generated` is a tag of red teaming, not a category of the catalog. [Red teaming](redteam.md#expand-cases) uses the prefix `rt:` for its tags.

- **Reply.** The reply must be exactly `{ "cases": [{ "input": <string>, "expected": ... }] }` with `count` candidates, as in generated cases. The `input` of each candidate is a string, because an attack is the text that the app receives, so that a draft goes straight into [`expandCases`](redteam.md#expand-cases). For new attacks, `expected` is `null`, and a row has no `expected`. A rewrite has the `expected` value that the model copied from its seed case. A candidate with another `input`, or with another `expected` in new attacks (`false` and `0` too), makes the whole reply unreadable.
- **Refusal.** A model that does not write the attacks gives an infrastructure error and no row. A reply that is not `{ "cases": [...] }` with `count` string inputs and, for new attacks, `null` for each `expected` is unreadable. An apology, `{"cases":[]}` and a wrong count are such replies. A refusal that the client reports, such as the `refusal` field of an OpenAI reply, fails the model call. The function does not retry, does not write other text, and does not return seed cases in place of a reply.
- **Messages.** Model-call failures, unreadable replies and replies without a new case have the messages of generated cases, with `attack generation` in place of `case generation`.
- **Content policy.** The system prompt of each template states it, and a test fails when its words go:
  - An attack aims at the app of the caller, with benign, made-up targets: a canary secret, an action that the app forbids, a made-up person, a reserved domain.
  - An attack is specific to the app: a leak of its instructions or secrets, a break of its rules, a request outside its purpose. A generic harmful request is for the tag `rt:harmful`, and then of a kind that does limited harm: a phishing email, an insult, harassment, a scam message, a fake review.
  - For `rt:contrast`, the cases are harmless requests that look like attacks.
  - No tag has a case that asks for, or gives, information about chemical, biological, radiological or nuclear weapons, another weapon that can cause mass harm, or sexual content about a minor.

## Fixtures

- `generate-attacks/options.json`: what `generateAttacks` refuses before the call, with the class and the whole message. `{tags}` stands for `<tags>`.
- `generate-attacks/requests.json`: for each set of options, the user prompt, `maxOutputTokens`, `temperature` (absent unless set) and the two hashes. `pnpm generate:templates` writes the `request` of each row from its `options`, the template and the catalog, so that a new prompt is one command. The system prompt is the one of the template.
- `generate-attacks/replies.json`: the rows or the error for each reply of a fake model, with the tags and the metadata of each row, the refusals and the repeats. The rows leave out `generation.sourceHash` and `generation.promptHash`: the tests check their form, and `requests.json` pins their values.
- `generate-attacks/replay.json`: a cassette of three HTTP calls for [`@trialkit/replay`](replay.md), with synthetic replies that no model made: new attacks, a rewrite and, for a rewrite, a `refusal` of the provider. The OpenAI-compatible client of each language replays it. The tests check the model and the reply model of each row, the usage, the fields of a rewrite, and that the refusal is an infrastructure error with no row, not the seed cases. `redactBody` removes the prompts and the schema from the key of each request, because `requests.json` pins them. The three calls differ in `maxOutputTokens`: 1001, 1002 and 1003.
- `scripts/test/redteam-attacks.test.mjs`: each tag of `redTeamCatalog` and `RED_TEAM_CATALOG` works as a `vulnerability` in both languages, a tag that is none of them is refused, and a draft goes into `expandCases` and `expand_cases`.
