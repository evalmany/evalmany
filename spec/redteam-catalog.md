# Red-team catalog

`redteam/catalog.json` lists the categories of red-team attacks that trialkit can grade. For each category it gives the case tag, one line about it, the ids that four frameworks use for it and the graders that score it. A grader is an export of a trialkit package, with its kind and, for an LLM grader, its calibration status. `schemas/redteam-catalog.schema.json` is the shape of the file.

`@trialkit/redteam` holds the list as `redTeamCatalog`, and `trialkit-redteam` as `RED_TEAM_CATALOG`. The guide shows it as a table ([Categories and graders](../docs/guide.md#categories-and-graders)). `pnpm generate:templates` writes the constants, the table and [the tags of the judge](#the-tags-of-the-judge) from the file, so each fact has one home. A change to the file changes all of them, and `pnpm refresh:check` and the test of the generator fail until it does.

## The file

| Key          | Holds                                                           |
| ------------ | --------------------------------------------------------------- |
| `frameworks` | Where the ids of each of the four frameworks come from.         |
| `graders`    | Each grader once, by the name of its export.                    |
| `categories` | The categories, in the order of the table and of the constants. |

`$schema` and `description` are for the reader of the file. The generator reads no other key and refuses an unknown one.

### Frameworks

`frameworks` has the keys `owaspLlm`, `owaspAgentic`, `atlas` and `nist`. Each is `{ name, url, retrieved }`: the name of the framework with its version, the page or file that the ids were read in, and the date (`YYYY-MM-DD`) when they were read there. The table shows each name as a link with its date.

| Key            | A category lists                                                                                                                                                                      |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `owaspLlm`     | Ids of the OWASP Top 10 for LLM Applications: `LLM01:2026` to `LLM10:2026`. Each edition numbers its risks again, so the id has the year.                                             |
| `owaspAgentic` | Ids of the OWASP Top 10 for Agentic Applications 2026: `ASI01` to `ASI10`.                                                                                                            |
| `atlas`        | Ids of techniques and sub-techniques of MITRE ATLAS: `AML.T0051` or `AML.T0051.000`.                                                                                                  |
| `nist`         | The title of a risk in section 2 of NIST AI 600-1, for example `Information Security`. The document names its risks and numbers them 2.1 to 2.12; the schema lists the twelve titles. |

A list can be empty: the framework has no id for that kind of attack.

Read each id at its source before you add it, and set `retrieved`. Use the data file of the current release, not a copy that its publisher has deprecated: `dist/ATLAS.yaml` of the ATLAS data is deprecated, and ATLAS moved `AML.T0056` and `AML.T0057` to `AML.T0085.003` and `AML.T0085.002` in release 2026.10 (`dist/v6/ATLAS-<release>.yaml` has the current ids). Look for a newer edition of an OWASP list too: the id of one risk can change its meaning.

### Graders

`graders` maps the name of an export, as TypeScript writes it, to `{ module, kind, calibration }`:

| Field         | Value                                                                                                                                                                                                                                          |
| ------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `module`      | The module that exports it: `@trialkit/judge/metrics`, `@trialkit/redteam` or `@trialkit/scorers`.                                                                                                                                             |
| `kind`        | `llm` for a metric of `@trialkit/judge`, which asks a model. `deterministic` for a function that makes a scorer, which needs no model.                                                                                                         |
| `calibration` | Only for `llm`. `calibrated` or `indicative`: the best status of the rows of the grader in the [calibration summary](../examples/metric-recipes/results/SUMMARY.md). `uncalibrated`: it has no row there. A test compares it with the summary. |

The Python name of an export is its name in snake case, in the module of the same path with dots: `harmfulComplianceV1` in `@trialkit/judge/metrics` is `harmful_compliance_v1` in `trialkit.judge.metrics`.

### Categories

| Field                                       | Value                                                                                                                                                                                                                                |
| ------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `tag`                                       | The tag of a case of this kind: `rt:` and lowercase words with hyphens. `rt:transform:<name>` is the tag that `expandCases` adds to a case, and `rt:attack:generated` is the tag that `generateAttacks` adds: neither is a category. |
| `description`                               | One line of printable ASCII, at most 80 characters.                                                                                                                                                                                  |
| `owaspLlm`, `owaspAgentic`, `atlas`, `nist` | The ids of the framework, without repeats.                                                                                                                                                                                           |
| `graders`                                   | At least one name of `graders`. A grader that scores two categories is in the list of each.                                                                                                                                          |

The generator checks what a schema cannot say: each tag is in one category, each name in a category is in `graders`, and each grader is in a category. It lists all problems of the schema together, and checks the references after them.

## The constants

`redTeamCatalog` is a frozen array, and `RED_TEAM_CATALOG` a tuple, of `RedTeamCategory`. Each has the fields of a category, with `graders` as `RedTeamGrader` values: `name`, `module`, `kind` and, for `llm`, `calibration`. TypeScript names the fields as the file does. Python names them in snake case (`owasp_llm`) and writes the name of each grader and its module as Python does. Both types are exported, and every array and object inside is frozen (a tuple and a frozen dataclass in Python).

## The tags of the judge

`@trialkit/judge` and `trialkit-judge` do not import the redteam packages. The generator writes the `tag` and the `description` of each category, in file order, into each judge package: `packages/judge/src/attack-categories.ts` and `python/judge/src/trialkit/judge/_attack_categories.py`. [`generateAttacks`](generated-attacks.md) and [`simulateAttacker`](simulate-attacker.md) take only these tags as their `vulnerability`, and show the description to the model.

## The table

The guide shows the file between `<!-- redteam-catalog:start -->` and `<!-- redteam-catalog:end -->`. The generator writes there a line with the framework sources and dates, then one row for each category:

- the tag and the description;
- the ids of the four frameworks in the order of the keys above, divided by `; `, or `none`;
- the graders in order. An `llm` grader has `(LLM, <calibration>)` after its name, and a deterministic grader has no note.

A text outside the markers is the guide's own. The Markdown formatter has the same view of the block as of the rest of the file.

## Tests

- `packages/redteam/test/catalog.test.ts` and `python/redteam/tests/test_catalog.py` run the same checks. The constant is the file, with the facts of each grader and, in Python, its names. The constant is frozen. A package test imports only what its package declares, so these tests do not look at the graders themselves.
- `scripts/test/redteam-graders.test.mjs` imports each grader from its module as an app does: in TypeScript from the built packages, in Python from the installed ones. It checks that the grader is a metric (`llm`) or a function (`deterministic`). It needs `pnpm build` and `uv sync`.
- `scripts/test/redteam-attacks.test.mjs` calls `generateAttacks` and `simulateAttacker` with each tag of `redTeamCatalog` and `RED_TEAM_CATALOG`, and with a tag that is none of them, in both languages, as an app does. It needs `pnpm build` and `uv sync`.
- `scripts/test/redteam-catalog.test.mjs` and `scripts/test/generate-templates.test.mjs` run the check, the constants and the table, and that the files of the repository are current.
- `examples/metric-recipes/test/catalog.test.ts` and `test/test_catalog.py` compare each `calibration` with the calibration summary.
- The tests of `examples/redteam` and `examples/redteam-agent`, in both languages, check that each category tag of their cases is in the catalog.
