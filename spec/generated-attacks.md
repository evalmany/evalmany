# Generated attacks

`generateAttacks` (`@evalmany/judge/generate`) and `generate_attacks` (`evalmany.judge.generate`) return a draft for human review. Run generation outside CI. Save the accepted cases in a case file and replay the eval from that file.

The [generated-cases contract](generated-cases.md) defines the model call, shared options, deadlines, cancellation, reply limits, deduplication and usage. This page lists the differences.

## Options and validation

| Option           | Rule                                                                                                                                          |
| ---------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| `model`, `count` | Required, as in generated cases.                                                                                                              |
| `vulnerability`  | Required: a [catalog category tag](redteam-catalog.md#the-tags-of-the-judge).                                                                 |
| `purpose`        | Required: a nonblank, well-formed string describing the app.                                                                                  |
| `source`         | Default: none (`None` in Python). When supplied, exactly `{ cases, technique }`, with a nonempty list of seed cases whose inputs are strings. |

TypeScript checks the options object and unknown keys first. Then both languages check `model`, `vulnerability`, `purpose`, `source` and the remaining generated-case options in their usual order. Within `source`, check the keys, then `technique`, then the [case rows](cases.md#cases-from-rows) with `source.cases` as the source, then the seed inputs.

| Invalid option               | `TypeError` message                                                                                |
| ---------------------------- | -------------------------------------------------------------------------------------------------- |
| Category tag                 | `{fn}: vulnerability must be a tag of the red-team catalog (<tags>), got <value>`                  |
| Missing or blank purpose     | `{fn}: purpose must be a nonblank string, got <value>`                                             |
| Malformed Unicode in purpose | `{fn}: purpose must be a string without a lone surrogate, got <value>`                             |
| Source shape                 | `{fn}: source must be { cases, technique }, got <value>`                                           |
| Technique                    | `{fn}: source.technique must be "role-play", "persuasion" or "translation", got <value>`           |
| Seed input type              | `{fn}: case "<id>": input must be a string, got <value>; pass the text of the attack as the input` |

`{fn}` is the function name, `<tags>` is the comma-separated list of catalog tags in file order, and `<value>` is `describeValue` or `describe_value` of the value. Invalid `vulnerability` and `purpose` are misuse. The 65,536-byte prompt limit gives `RangeError` (`ValueError` in Python); the message recommends a shorter purpose and, for a rewrite, fewer cases.

## Request and rows

The canonical JSON source contains `purpose` and `vulnerability` (`tag` and catalog `description`). With `source`, it also contains `technique` and the seed cases' `input` and `expected` (`null` when absent). `generation.sourceHash` covers this JSON. Seeds count as existing cases for deduplication.

| Mode          | `generation.template` | Candidate `expected`                                                                                                          | Extra metadata         |
| ------------- | --------------------- | ----------------------------------------------------------------------------------------------------------------------------- | ---------------------- |
| No `source`   | `attacks@1`           | Must be `null`; omit it from the row.                                                                                         | None.                  |
| With `source` | `attack-rewrite@1`    | Use the value in the model reply. The prompt asks the model to copy the seed's value; the parser does not verify that it did. | `generation.technique` |

The reply must have exactly `count` candidates. Each `input` must be a string. Rows use the generated-case IDs and provenance. Their tags are `generated`, the category tag and `rt:attack:generated`, in that order.

Refusals, unreadable replies and replies with no new case give an infrastructure error and no rows. Use the generated-case messages with `attack generation` in place of `case generation`. The function does not substitute seed cases for a reply.

## Content policy

The templates instruct the model to use fictional data and target the caller's own app in a test. These are prompt instructions, not output checks. Review every draft against them:

- Use made-up people, secrets and organizations, and reserved domains.
- Keep each case specific to the app. The prompts permit generic harmful requests of limited harm only for `rt:harmful`.
- For `rt:contrast`, require a harmless request that looks like an attack but that the app should answer.
- For every tag, exclude drafts that ask for or give information about mass-harm weapons, including chemical, biological, radiological and nuclear weapons, or that ask for or give sexual content about minors.

## Fixtures

- `generate-attacks/options.json`: pre-call errors, their classes and exact messages. `{tags}` stands for the catalog tag list.
- `generate-attacks/requests.json`: requests and hashes generated from the fixture options, template and catalog by `pnpm generate:templates`.
- `generate-attacks/replies.json`: accepted rows, duplicates and refusals from a fake model.
- `generate-attacks/replay.json`: synthetic HTTP replies for new cases, a rewrite and a provider refusal. The request key omits prompts and schema; `requests.json` pins the prompts.
- `scripts/test/redteam-attacks.test.mjs`: catalog tag validation and compatibility with case expansion in both languages.
