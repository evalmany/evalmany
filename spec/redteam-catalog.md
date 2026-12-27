# Red-team catalog

Edit [`redteam/catalog.json`](redteam/catalog.json) to change a category, framework ID or grader. Run `pnpm generate:templates` to update both packages, the judge's tag lists and the [guide table](../docs/guide.md#categories-and-graders). `pnpm refresh:check` detects stale generated output.

## The file

[`schemas/redteam-catalog.schema.json`](schemas/redteam-catalog.schema.json) defines the file fields.

- The generator reports schema errors together. It checks references only if the schema passes.
- Category tags must be unique, category grader names must resolve, and each grader must belong to a category.

### Frameworks

Each framework has a `name` with its version, a source `url` and a `retrieved` date (`YYYY-MM-DD`). Use the current release at the source and update the date when you check its IDs. An empty ID list means there is no mapping.

| Key            | ID format                                                                                                                                                  |
| -------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `owaspLlm`     | `LLM01:2026` through `LLM10:2026`. Include the edition year.                                                                                               |
| `owaspAgentic` | `ASI01` through `ASI10`.                                                                                                                                   |
| `atlas`        | A MITRE ATLAS technique or sub-technique ID, such as `AML.T0051` or `AML.T0051.000`. Use the versioned release data, not the deprecated `dist/ATLAS.yaml`. |
| `nist`         | A risk title from section 2 of NIST AI 600-1, such as `Information Security`.                                                                              |

### Graders

`graders` maps each TypeScript export name to its `module`, `kind` and, for `llm` only, `calibration`. Deterministic scorers need no model. An `llm` grader uses a judge metric.

Calibration is the metric's status under the [public evidence rule](calibration.md#public-evidence-status): `calibrated` takes precedence over `indicative`, and no qualifying or indicative evidence means `uncalibrated`. The generated catalogs use the same status in both languages.

### Categories

| Field                                       | Rule                                                                                                                                                                                 |
| ------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `tag`                                       | `rt:` and hyphen-separated parts of lowercase letters or digits. The first character after `rt:` is a letter. `rt:transform:<name>` and `rt:attack:generated` are not category tags. |
| `description`                               | Nonempty printable ASCII, at most 80 characters.                                                                                                                                     |
| `owaspLlm`, `owaspAgentic`, `atlas`, `nist` | IDs without repeats, in the format of the corresponding framework.                                                                                                                   |
| `graders`                                   | At least one export name from `graders`.                                                                                                                                             |

## The constants

`redTeamCatalog` is a frozen array; `RED_TEAM_CATALOG` is a tuple of frozen dataclasses. Each `RedTeamCategory` contains its category fields and the resolved `RedTeamGrader` records (`name`, `module`, `kind` and `calibration` for LLM graders). TypeScript omits `calibration` for deterministic graders; Python sets it to `None`. Python uses snake case for field and export names, and dotted module names.

The catalogs and all nested records and collections are immutable.

## The tags of the judge

The judge packages do not import redteam. The generator writes the tag and description in catalog order to `packages/judge/src/attack-categories.ts` and `python/judge/src/evalmany/judge/_attack_categories.py`. [`generateAttacks`](generated-attacks.md), [`simulateAttacker`](simulate-attacker.md) and [`refineAttack`](refine-attack.md) accept these tags as `vulnerability` and include the description in the request.

## The table

The generated block between `<!-- redteam-catalog:start -->` and `<!-- redteam-catalog:end -->` lists the framework sources and retrieval dates. It shows each category in file order, the IDs in framework order and the graders in category order. `(LLM, <calibration>)` marks an LLM grader.

## Tests

- `packages/redteam/test/catalog.test.ts` and `python/redteam/tests/test_catalog.py`: catalog values and immutability.
- `scripts/test/redteam-catalog.test.mjs` and `scripts/test/generate-templates.test.mjs`: validation and generated output.
- `scripts/test/redteam-graders.test.mjs` and `scripts/test/redteam-attacks.test.mjs`: public grader exports and accepted category tags.
- `examples/metric-recipes/test/catalog.test.ts` and `test/test_catalog.py`: calibration status.
- The red-team example tests: case tags match the catalog.
