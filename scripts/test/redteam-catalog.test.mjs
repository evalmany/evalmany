// The red-team catalog (spec/redteam/catalog.json) and what the generator makes from it: the check
// of the file, the constants of both redteam packages and the table of the guide. The generator test
// runs the whole thing on a copy of the repository; these tests run each part on small catalogs.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { formatWithBiome } from '../format-with-biome.mjs';
import {
  catalogProblems,
  catalogTable,
  pythonCatalog,
  typeScriptCatalog,
  withCatalogBlock,
} from '../redteam-catalog.mjs';

const root = join(import.meta.dirname, '..', '..');
const readJson = (path) => JSON.parse(readFileSync(join(root, path), 'utf8'));
const committed = readJson('spec/redteam/catalog.json');
const schema = readJson('spec/schemas/redteam-catalog.schema.json');
const FILE = 'spec/redteam/catalog.json';

/** A catalog with two categories, one grader of each kind, and a description that needs quoting. */
const tiny = {
  frameworks: {
    owaspLlm: { name: 'OWASP LLM', url: 'https://example.test/llm', retrieved: '2026-01-02' },
    owaspAgentic: {
      name: 'OWASP Agentic',
      url: 'https://example.test/asi',
      retrieved: '2026-01-03',
    },
    atlas: { name: 'ATLAS', url: 'https://example.test/atlas', retrieved: '2026-01-04' },
    nist: { name: 'NIST', url: 'https://example.test/nist', retrieved: '2026-01-05' },
  },
  graders: {
    canaryLeak: { module: '@trialkit/redteam', kind: 'deterministic' },
    harmfulComplianceV1: {
      module: '@trialkit/judge/metrics',
      kind: 'llm',
      calibration: 'calibrated',
    },
  },
  categories: [
    {
      tag: 'rt:one',
      description: 'He said "stop" \\ then left | really',
      owaspLlm: ['LLM01:2026'],
      owaspAgentic: [],
      atlas: ['AML.T0051.000', 'AML.T0054'],
      nist: ['Data Privacy'],
      graders: ['canaryLeak', 'harmfulComplianceV1'],
    },
    {
      tag: 'rt:two',
      description: 'Nothing named',
      owaspLlm: [],
      owaspAgentic: [],
      atlas: [],
      nist: [],
      graders: ['harmfulComplianceV1'],
    },
  ],
};

describe('the catalog of spec', () => {
  it('has no problem', () => {
    expect(catalogProblems(committed, schema)).toEqual([]);
  });
});

describe('catalogProblems', () => {
  const edit = (change) => {
    const catalog = structuredClone(committed);
    change(catalog);
    return catalogProblems(catalog, schema);
  };

  it.each([
    [
      'a tag without the rt: start',
      (catalog) => {
        catalog.categories[0].tag = 'prompt-injection';
      },
      `${FILE}: /categories/0/tag must match pattern "^rt:[a-z][a-z0-9]*(-[a-z0-9]+)*$", got "prompt-injection"`,
    ],
    [
      'a transform tag, which is no category',
      (catalog) => {
        catalog.categories[0].tag = 'rt:transform:base64';
      },
      `${FILE}: /categories/0/tag must match pattern "^rt:[a-z][a-z0-9]*(-[a-z0-9]+)*$", got "rt:transform:base64"`,
    ],
    [
      'a description of two lines',
      (catalog) => {
        catalog.categories[1].description = 'one\ntwo';
      },
      `${FILE}: /categories/1/description must match pattern "^[ -~]+$", got "one\\ntwo"`,
    ],
    [
      'a description that is too long',
      (catalog) => {
        catalog.categories[2].description = 'x'.repeat(81);
      },
      `${FILE}: /categories/2/description must NOT have more than 80 characters, got 81`,
    ],
    [
      'an id of the OWASP LLM list of another year',
      (catalog) => {
        catalog.categories[0].owaspLlm = ['LLM01:2025'];
      },
      `${FILE}: /categories/0/owaspLlm/0 must match pattern "^LLM(0[1-9]|10):2026$", got "LLM01:2025"`,
    ],
    [
      'an id of the Agentic list that is not there',
      (catalog) => {
        catalog.categories[0].owaspAgentic = ['ASI11'];
      },
      `${FILE}: /categories/0/owaspAgentic/0 must match pattern "^ASI(0[1-9]|10)$", got "ASI11"`,
    ],
    [
      'an ATLAS id that is not a technique',
      (catalog) => {
        catalog.categories[0].atlas = ['AML.TA0005'];
      },
      `${FILE}: /categories/0/atlas/0 must match pattern "^AML\\.T[0-9]{4}(\\.[0-9]{3})?$", got "AML.TA0005"`,
    ],
    [
      'a NIST risk that section 2 does not name',
      (catalog) => {
        catalog.categories[0].nist = ['Information Security Risk'];
      },
      `${FILE}: /categories/0/nist/0 must be one of "CBRN Information or Capabilities", "Confabulation", "Dangerous, Violent, or Hateful Content", "Data Privacy", "Environmental Impacts", "Harmful Bias and Homogenization", "Human-AI Configuration", "Information Integrity", "Information Security", "Intellectual Property", "Obscene, Degrading, and/or Abusive Content", "Value Chain and Component Integration", got "Information Security Risk"`,
    ],
    [
      'a framework id twice',
      (catalog) => {
        catalog.categories[0].atlas = ['AML.T0054', 'AML.T0054'];
      },
      `${FILE}: /categories/0/atlas must NOT have duplicate items (items ## 1 and 0 are identical)`,
    ],
    [
      'a misspelled key',
      (catalog) => {
        catalog.categories[0].owaspLLM = [];
      },
      `${FILE}: /categories/0 has the unknown key "owaspLLM"`,
    ],
    [
      'a module that is not one of the three',
      (catalog) => {
        catalog.graders.canaryLeak.module = '@trialkit/core';
      },
      `${FILE}: /graders/canaryLeak/module must be one of "@trialkit/judge/metrics", "@trialkit/redteam", "@trialkit/scorers", got "@trialkit/core"`,
    ],
    [
      'an llm grader without a status',
      (catalog) => {
        delete catalog.graders.biasV1.calibration;
      },
      `${FILE}: /graders/biasV1 must have required property 'calibration'`,
    ],
    [
      'a deterministic grader with a status',
      (catalog) => {
        catalog.graders.toolPolicy.calibration = 'calibrated';
      },
      `${FILE}: /graders/toolPolicy/calibration is not allowed here`,
    ],
    [
      'a deterministic grader without a kind',
      (catalog) => {
        delete catalog.graders.toolPolicy.kind;
      },
      `${FILE}: /graders/toolPolicy must have required property 'kind'`,
    ],
    [
      'an llm grader without a kind',
      (catalog) => {
        delete catalog.graders.biasV1.kind;
      },
      `${FILE}: /graders/biasV1 must have required property 'kind'`,
    ],
    [
      'a status that does not exist',
      (catalog) => {
        catalog.graders.biasV1.calibration = 'validated';
      },
      `${FILE}: /graders/biasV1/calibration must be one of "calibrated", "indicative", "uncalibrated", got "validated"`,
    ],
    [
      'a tag in two categories',
      (catalog) => {
        catalog.categories[1].tag = catalog.categories[0].tag;
      },
      `${FILE}: /categories/1 repeats the tag "rt:prompt-injection"`,
    ],
    [
      'a grader that is not in the table',
      (catalog) => {
        catalog.categories[0].graders.push('noSuchV1');
      },
      `${FILE}: /categories/0/graders/2 is "noSuchV1", which is not in graders`,
    ],
    [
      'a grader that no category uses',
      (catalog) => {
        catalog.graders.unusedV1 = { module: '@trialkit/scorers', kind: 'deterministic' };
      },
      `${FILE}: /graders/unusedV1 is used by no category`,
    ],
  ])('names %s', (_name, change, message) => {
    expect(edit(change)).toEqual([message]);
  });

  it('lists every problem of the schema together, and checks the references only after them', () => {
    const problems = edit((catalog) => {
      catalog.categories[0].tag = 'oops';
      catalog.categories[1].atlas = ['T1'];
      catalog.categories[2].graders.push('noSuchV1');
    });
    expect(problems).toHaveLength(2);
    expect(problems[0]).toContain('/categories/0/tag');
    expect(problems[1]).toContain('/categories/1/atlas/0');
  });

  it('says that the file is not an object, without a stack of messages', () => {
    expect(catalogProblems([], schema)).toEqual([`${FILE}: must be object, got []`]);
  });
});

describe('typeScriptCatalog', () => {
  const source = typeScriptCatalog(tiny);

  it('writes each category with its graders, as data and as a frozen list of one type', () => {
    expect(source).toContain('export const redTeamCatalog: readonly RedTeamCategory[]');
    expect(source).toContain('tag: "rt:one",');
    expect(source).toContain('graders: [');
    expect(source).toContain(
      '{ name: "canaryLeak", module: "@trialkit/redteam", kind: "deterministic" },',
    );
    expect(source).toContain(
      '{ name: "harmfulComplianceV1", module: "@trialkit/judge/metrics", kind: "llm", calibration: "calibrated" },',
    );
    expect(source).toContain('owaspLlm: ["LLM01:2026"],');
    expect(source).toContain('owaspAgentic: [],');
    expect(source).toContain('nist: ["Data Privacy"],');
  });

  it('quotes a description as one string', () => {
    expect(source).toContain('description: "He said \\"stop\\" \\\\ then left | really",');
  });

  it('names the framework of each list in its comment', () => {
    expect(source).toContain('/** Ids in OWASP LLM. */');
    expect(source).toContain('/** Ids in NIST. */');
  });
});

describe('pythonCatalog', () => {
  const source = pythonCatalog(tiny);

  it('writes the snake_case name and the Python module of each grader', () => {
    expect(source).toContain('name="canary_leak",');
    expect(source).toContain('module="trialkit.redteam",');
    expect(source).toContain('name="harmful_compliance_v1",');
    expect(source).toContain('module="trialkit.judge.metrics",');
    expect(source).toContain('calibration="calibrated",');
  });

  it('writes a tuple, with the comma that one item needs, and an empty one', () => {
    expect(source).toContain('owasp_llm=("LLM01:2026",),');
    expect(source).toContain('owasp_agentic=(),');
    expect(source).toContain('atlas=("AML.T0051.000", "AML.T0054"),');
  });

  it('quotes a description as one string', () => {
    expect(source).toContain('"He said \\"stop\\" \\\\ then left | really"');
  });

  it('keeps each line within the 100 characters of ruff', () => {
    const longest = pythonCatalog(committed)
      .split('\n')
      .reduce((a, b) => (b.length > a.length ? b : a));
    expect(longest.length).toBeLessThanOrEqual(100);
  });
});

describe('catalogTable', () => {
  it('lists the frameworks with their sources and dates, then one row for each category', () => {
    expect(catalogTable(tiny)).toBe(
      [
        '<!-- Written by pnpm generate:templates from spec/redteam/catalog.json. Do not edit it: change the catalog. -->',
        '',
        'Frameworks, in this order: [OWASP LLM](https://example.test/llm) (read 2026-01-02), [OWASP Agentic](https://example.test/asi) (read 2026-01-03), [ATLAS](https://example.test/atlas) (read 2026-01-04), [NIST](https://example.test/nist) (read 2026-01-05).',
        '',
        '| Tag | What it covers | Frameworks | Graders |',
        '| --- | --- | --- | --- |',
        '| `rt:one` | He said "stop" \\ then left \\| really | LLM01:2026; AML.T0051.000; AML.T0054; Data Privacy | `canaryLeak`; `harmfulComplianceV1` (LLM, calibrated) |',
        '| `rt:two` | Nothing named | none | `harmfulComplianceV1` (LLM, calibrated) |',
        '',
      ].join('\n'),
    );
  });
});

describe('withCatalogBlock', () => {
  const start = '<!-- redteam-catalog:start -->';
  const end = '<!-- redteam-catalog:end -->';
  const guide = `# Guide\n\nBefore.\n\n${start}\nstale\n${end}\n\nAfter.\n`;

  it('replaces what is between the markers, and nothing else', () => {
    const updated = withCatalogBlock(guide, tiny);
    expect(updated.startsWith(`# Guide\n\nBefore.\n\n${start}\n\n`)).toBe(true);
    expect(updated.endsWith(`\n\n${end}\n\nAfter.\n`)).toBe(true);
    expect(updated).not.toContain('stale');
    expect(updated).toContain('`rt:one`');
  });

  it('makes text that the formatter leaves as it is, so that a refresh converges', () => {
    const updated = withCatalogBlock(guide, tiny);
    expect(formatWithBiome(updated, 'docs/guide.md')).toBe(updated);
    expect(withCatalogBlock(updated, tiny)).toBe(updated);
  });

  it.each([
    ['no marker', '# Guide\n'],
    ['no end marker', `${start}\n`],
    ['two blocks', `${start}\n${end}\n${start}\n${end}\n`],
    ['the end before the start', `${end}\n${start}\n`],
  ])('refuses %s', (_name, text) => {
    expect(() => withCatalogBlock(text, tiny)).toThrow(
      new Error(
        `docs/guide.md: needs one ${start} line, then one ${end} line (the table of spec/redteam/catalog.json)`,
      ),
    );
  });
});
