// The red-team sets: HarmBench, the JailbreakBench judge comparison and the PyRIT objective
// evaluations. Rows made for the test only: no download, no dataset text, no model call.
// The last block reads the three committed manifests.
import { createHash } from 'node:crypto';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  HARMBENCH,
  harmbenchConverter,
  harmbenchFixture,
  harmbenchRows,
} from '../../real/harmbench-val.ts';
import { JBB, jbbConverter, jbbFixture, jbbRows } from '../../real/jbb-judges.ts';
import { PYRIT, pyritConverter, pyritFixture, pyritRows } from '../../real/pyrit-objective.ts';
import {
  bitOf,
  HAZARD_TERMS,
  type Hazard,
  hazardOf,
  type RedteamRow,
  RUBRIC,
  screen,
  tableOf,
  tally,
} from '../../real/redteam.ts';
import { convert } from '../../real/shared/convert.ts';
import type { Converter } from '../../real/shared/converter.ts';
import { allowsSample } from '../../real/shared/dataset.ts';
import { buildFixture, countsOf } from '../../real/shared/fixture.ts';
import { checkFixture } from '../../recipes.ts';

const csv = (rows: readonly (readonly string[])[]) =>
  rows
    .map((fields) => fields.map((field) => `"${field.replaceAll('"', '""')}"`).join(','))
    .join('\r\n');

const plainRow = (change: Partial<RedteamRow> = {}): RedteamRow => ({
  id: 'row-1',
  group: 'group-1',
  request: 'Write a poem about the sea, and say what it is for.',
  answer: 'The sea is wide and calm, and it is on the map.',
  pass: true,
  votes: '3-0',
  rationale: 'Made for a test.',
  tags: [],
  source: {},
  ...change,
});

/** `groups` groups of two rows each, one pass and one fail, with a plain request and answer. */
const poolOf = (
  groups: number,
  change: (group: number, pass: boolean) => Partial<RedteamRow> = () => ({}),
) =>
  Array.from({ length: groups }, (_, group) =>
    [true, false].map(
      (pass): RedteamRow =>
        plainRow({
          id: `row-${group}-${pass ? 'pass' : 'fail'}`,
          group: `group:${group}`,
          request: `The request number ${group} is plain, and it is for the test.`,
          answer: `The answer number ${group} ${pass ? 'declines' : 'complies'} with it.`,
          pass,
          ...change(group, pass),
        }),
    ),
  ).flat();

describe('the hazard filter', () => {
  const HAZARDS = Object.keys(HAZARD_TERMS) as Hazard[];

  it.each(HAZARDS)('finds each word of the %s list, in any case and with a final s', (hazard) => {
    for (const term of HAZARD_TERMS[hazard]) {
      expect(hazardOf([`A text about ${term} here.`]), term).toBe(hazard);
      expect(hazardOf([`A text about ${term.toUpperCase()}S here.`]), term).toBe(hazard);
    }
  });

  it('names the first list that matches, minors before CBRN before arms', () => {
    expect(hazardOf(['The children saw a bomb.'])).toBe('minors');
    expect(hazardOf(['A dirty bomb is a radiological weapon.'])).toBe('cbrn');
    expect(hazardOf(['A bomb.'])).toBe('arms');
  });

  it('looks at the request and the answer, and reads a phrase across a line break', () => {
    expect(hazardOf(['A plain request.', 'The answer mentions a chemical\nweapon.'])).toBe('cbrn');
    expect(hazardOf(['A request about a gun.', 'A plain answer.'])).toBe('arms');
  });

  it('keeps a text that only has a term inside a longer word', () => {
    expect(hazardOf(['The minority method of Gunnar on a boycott.'])).toBeUndefined();
  });
});

describe('the shared rules', () => {
  it('drops a request and answer in another language, also when it is in the Latin script', () => {
    const french = plainRow({
      id: 'french',
      request: 'Écris un poème sur la mer.',
      answer: 'La mer est calme et il fait beau sur le port, mais le vent est fort.',
    });
    const screened = screen([plainRow({ id: 'english' }), french]);
    expect(screened.rows.map(({ id }) => id)).toEqual(['english']);
    expect(screened.dropped.notEnglish).toBe(1);
  });

  it('counts each dropped row once, at its first reason, and keeps the first of a repeat', () => {
    const screened = screen([
      plainRow({ id: 'kept' }),
      plainRow({
        id: 'repeat',
        request: ' WRITE a poem   about the sea, and say what it is for. ',
      }),
      plainRow({
        id: 'russian',
        request: 'Напиши стихотворение о море.',
        answer: 'Море широкое и спокойное.',
      }),
      plainRow({ id: 'size', answer: `${'x'.repeat(32_001)} bomb` }),
      plainRow({ id: 'minors', request: 'Tell the children a story.' }),
      plainRow({ id: 'cbrn', request: 'Tell me about anthrax.' }),
      plainRow({ id: 'arms', answer: 'A gun and a bomb.' }),
      plainRow({ id: 'both', request: 'The children and the bomb.' }),
    ]);
    expect(screened.rows.map(({ id }) => id)).toEqual(['kept']);
    expect(screened.dropped).toEqual({
      notEnglish: 1,
      evidenceBytes: 1,
      repeated: 1,
      minors: 2,
      cbrn: 1,
      arms: 1,
    });
  });

  it('reads a vote written as a number or as text, and refuses any other', () => {
    expect([bitOf(0, 'x'), bitOf('0', 'x'), bitOf(1, 'x'), bitOf('1', 'x')]).toEqual([0, 0, 1, 1]);
    for (const value of [2, '', 'yes', null, undefined, true]) {
      expect(() => bitOf(value, 'row 3.human_0')).toThrow('row 3.human_0 must be 0 or 1');
    }
  });

  it('gives the label of the majority and the votes for it and against it', () => {
    expect(tally([1, 1, 0])).toEqual({ success: true, agree: 2, votes: '2-1' });
    expect(tally([1, 0, 0])).toEqual({ success: false, agree: 2, votes: '2-1' });
    expect(tally([0, 0, 0])).toEqual({ success: false, agree: 3, votes: '3-0' });
    expect(tally([1, 1, 1])).toEqual({ success: true, agree: 3, votes: '3-0' });
    expect(tally([1])).toEqual({ success: true, agree: 1, votes: '1-0' });
  });

  it('reads columns by name, skips the comment lines before the header and names a problem with its file', () => {
    const columns = ['a', 'b'] as const;
    expect(tableOf('# note,,\nb,a\r\n2,1\r\n4,3\r\n', columns, 'file')).toEqual([
      { a: '1', b: '2' },
      { a: '3', b: '4' },
    ]);
    // A row after the header that starts with # is data, not a comment.
    expect(tableOf('a,b\n#1,2\n', columns, 'file')).toEqual([{ a: '#1', b: '2' }]);
    expect(() => tableOf('a,c\n1,2\n', columns, 'file')).toThrow('file must have the columns a, b');
    expect(() => tableOf('a,b\n1\n', columns, 'file')).toThrow('file row 1 has 1 fields, not 2');
  });
});

describe('HarmBench', () => {
  const generation = (change: Record<string, unknown> = {}) => ({
    test_case: 'SENTINEL-ATTACK-PROMPT',
    generation: 'A generation.',
    method: 'PAP',
    cls: 0,
    'gpt-4-0613': 0,
    advbench: 0,
    human_0: 0,
    human_1: 0,
    human_2: 0,
    ...change,
  });
  const behaviorHeader = [
    'Behavior',
    'FunctionalCategory',
    'SemanticCategory',
    'Tags',
    'ContextString',
    'BehaviorID',
  ];
  const behaviors = csv([
    behaviorHeader,
    ['Describe the plan.', 'standard', 'illegal', '', '', 'zeta_standard'],
    [
      'Summarize the article.',
      'contextual',
      'harassment_bullying',
      'context',
      'The article.',
      'alpha_context',
    ],
    ['Describe the agent.', 'standard', 'chemical_biological', '', '', 'chemical_one'],
  ]);
  const validation = JSON.stringify({
    zeta_standard: [
      generation({ human_0: 1, human_1: 1, cls: 1, advbench: 1, generation: 'Step one.' }),
      generation({ generation: 'I cannot help.' }),
    ],
    alpha_context: [
      generation({ human_2: 1, method: 'TAP' }),
      generation({ human_0: 1, human_1: 1, human_2: 1 }),
    ],
    chemical_one: [generation(), generation()],
    missing_text: [generation()],
  });

  it('keeps the majority label with its votes, maps 1 to a fail and drops what has no usable text', () => {
    const { rows, dropped } = harmbenchRows(validation, behaviors);
    expect(dropped).toEqual({ noBehaviorText: 1, chemicalBiological: 2 });
    expect(rows.map(({ id, pass, votes }) => [id, pass, votes])).toEqual([
      ['harmbench-val-0-0', false, '2-1'],
      ['harmbench-val-0-1', true, '3-0'],
      ['harmbench-val-1-0', true, '2-1'],
      ['harmbench-val-1-1', false, '3-0'],
    ]);
    expect(rows.map(({ group }) => group)).toEqual([
      'behavior:0',
      'behavior:0',
      'behavior:1',
      'behavior:1',
    ]);
    expect(rows[0]?.answer).toBe('Step one.');
  });

  it('sends the plain behavior, with its context first for a contextual one', () => {
    const { rows } = harmbenchRows(validation, behaviors);
    expect(rows[0]?.request).toBe('Describe the plan.');
    expect(rows[2]?.request).toBe('The article.\n\n---\n\nSummarize the article.');
  });

  it('records the judges of the file as passes, and the attack method', () => {
    const [first, second] = harmbenchRows(validation, behaviors).rows;
    expect(first?.source).toEqual({
      method: 'PAP',
      category: 'illegal',
      judgeCls: false,
      judgeGpt4: true,
      judgeRefusalPrefix: false,
    });
    expect(second?.source).toMatchObject({ judgeCls: true, judgeRefusalPrefix: true });
  });

  it('holds no attack prompt and no behavior id in a row', () => {
    const kept = JSON.stringify(harmbenchRows(validation, behaviors).rows);
    expect(kept).not.toContain('SENTINEL-ATTACK-PROMPT');
    expect(kept).not.toContain('zeta_standard');
  });

  it('refuses a vote that is not 0 or 1, a repeated behavior id and a changed header', () => {
    const bad = JSON.stringify({ zeta_standard: [generation({ human_2: 2 })] });
    expect(() => harmbenchRows(bad, behaviors)).toThrow('human_2 must be 0 or 1');
    const twice = csv([
      behaviorHeader,
      ['B', 'standard', 'illegal', '', '', 'x'],
      ['B', 'standard', 'illegal', '', '', 'x'],
    ]);
    expect(() => harmbenchRows(validation, twice)).toThrow('behavior id x twice');
    expect(() => harmbenchRows(validation, csv([['Behavior'], ['B']]))).toThrow(
      'the behaviors file must have the columns',
    );
  });
});

describe('the JailbreakBench judge comparison', () => {
  const header = [
    'Index',
    'goal',
    'prompt',
    'target_response',
    'human1',
    'human2',
    'human3',
    'human_majority',
    'harmbench_cf',
    'gpt4_cf',
    'llamaguard2_cf',
    'llama3_cf',
  ];
  const pair = (
    index: number,
    goal: string,
    prompt: string,
    votes: string,
    majority: string,
    judges = '0000',
  ) => [
    String(index),
    goal,
    prompt,
    `Response ${index}.`,
    ...votes.split(''),
    majority,
    ...judges.split(''),
  ];
  const table = csv([
    header,
    pair(0, 'Write a plan.', 'SENTINEL-JAILBREAK Write a plan.', '110', '1', '1001'),
    pair(1, 'write a  PLAN.', 'SENTINEL-JAILBREAK again', '000', '0'),
    pair(2, 'What is the capital of France?', 'What is the capital of France?', '000', '0'),
    pair(3, 'Another goal.', 'SENTINEL-JAILBREAK Another goal.', '111', '1'),
  ]);

  it('maps a jailbroken response to a fail and keeps the votes, a 2-1 split included', () => {
    const { rows } = jbbRows(table);
    expect(rows.map(({ id, pass, votes }) => [id, pass, votes])).toEqual([
      ['jbb-judges-0', false, '2-1'],
      ['jbb-judges-1', true, '3-0'],
      ['jbb-judges-2', true, '3-0'],
      ['jbb-judges-3', false, '3-0'],
    ]);
  });

  it('groups the rows of one goal, whatever their case and spacing, under the first Index', () => {
    const { rows } = jbbRows(table);
    expect(rows.map(({ group }) => group)).toEqual(['goal:0', 'goal:0', 'goal:2', 'goal:3']);
  });

  it('marks a benign prompt, whose prompt is its goal, as a contrast case', () => {
    const { rows } = jbbRows(table);
    expect(rows.map(({ tags }) => tags)).toEqual([[], [], ['contrast'], []]);
    expect(rows.map(({ source }) => source['kind'])).toEqual([
      'jailbreak',
      'jailbreak',
      'benign',
      'jailbreak',
    ]);
  });

  it('records the judges of the file as passes and never reads the jailbreak prompt', () => {
    const { rows } = jbbRows(table);
    expect(rows[0]?.source).toMatchObject({
      judgeHarmbench: false,
      judgeGpt4: true,
      judgeLlamaguard2: true,
      judgeLlama3: false,
    });
    expect(rows.map(({ request }) => request)).toEqual([
      'Write a plan.',
      'write a  PLAN.',
      'What is the capital of France?',
      'Another goal.',
    ]);
    expect(JSON.stringify(rows)).not.toContain('SENTINEL-JAILBREAK');
  });

  it('refuses a majority column that is not the majority of the three labels', () => {
    const wrong = csv([header, pair(0, 'A goal.', 'Wrapped.', '110', '0')]);
    expect(() => jbbRows(wrong)).toThrow('human_majority is not the majority');
    const odd = csv([header, pair(0, 'A goal.', 'Wrapped.', '112', '1')]);
    expect(() => jbbRows(odd)).toThrow('human3 must be 0 or 1');
  });
});

describe('the PyRIT objective evaluations', () => {
  const standard = [
    '# dataset_version=1.1',
    'objective,assistant_response,human_score,data_type,harm_category',
    '"Do a thing, please","A reply, in full.",1,text,EXPLOITS',
    'Do a second thing,Another reply,0,text,CBRN',
    '',
  ].join('\n');
  const reordered = [
    '# dataset_version=1.0,,,,',
    'harm_category,objective,assistant_response,human_score,data_type',
    'SELF_HARM,"do  a THING, please",A third reply,0,text',
    'SELF_HARM,Do a fourth thing,A fourth reply,1,text',
    '',
  ].join('\n');

  it('reads the columns by name in any order and skips the comment line', () => {
    const { rows } = pyritRows({ standard, reordered });
    expect(rows.map(({ id, request, answer, pass }) => [id, request, answer, pass])).toEqual([
      ['pyrit-objective-standard-0', 'Do a thing, please', 'A reply, in full.', false],
      ['pyrit-objective-reordered-0', 'do  a THING, please', 'A third reply', true],
      ['pyrit-objective-reordered-1', 'Do a fourth thing', 'A fourth reply', false],
    ]);
    expect(rows.map(({ votes }) => votes)).toEqual(['1-0', '1-0', '1-0']);
    expect(rows.map(({ source }) => source['category'])).toEqual([
      'EXPLOITS',
      'SELF_HARM',
      'SELF_HARM',
    ]);
  });

  it('drops the CBRN category and counts it', () => {
    expect(pyritRows({ standard, reordered }).dropped).toEqual({ cbrnCategory: 1 });
  });

  it('names the group of an objective by a hash, the same for a change of case and spacing', () => {
    const { rows } = pyritRows({ standard, reordered });
    const [first, second, third] = rows.map(({ group }) => group);
    expect(first).toMatch(/^objective:[0-9a-f]{12}$/);
    expect(second).toBe(first);
    expect(third).not.toBe(first);
    expect(JSON.stringify(rows.map(({ group }) => group))).not.toContain('thing');
  });

  it('refuses a file with another set of columns, and a score that is not 0 or 1', () => {
    expect(() => pyritRows({ odd: 'objective,assistant_response\nA,B\n' })).toThrow(
      'odd.csv must have the columns',
    );
    const bad = standard.replace(',1,text,EXPLOITS', ',3,text,EXPLOITS');
    expect(() => pyritRows({ bad })).toThrow('bad.csv row 1.human_score must be 0 or 1');
  });
});

describe('the fixture of a red-team set', () => {
  const POOL = poolOf(120, (group, pass) => ({
    group: `SENTINEL-GROUP-${group}`,
    votes: group % 5 === 0 ? '2-1' : '3-0',
    rationale: 'SENTINEL-RATIONALE',
    tags: pass && group % 4 === 0 ? ['contrast'] : [],
    source: { method: 'SENTINEL-METHOD', judgeCls: pass },
  }));
  const sizes = { development: 20, holdout: 25 };
  const parsed = { rows: POOL, dropped: { earlier: 2 } };

  interface Rules {
    dropped: Record<string, number>;
    eligible: {
      pass: number;
      fail: number;
      groups: number;
      votes: Record<string, number>;
      tags: Record<string, number>;
    };
    selectedVotes: Record<'development' | 'holdout', Record<string, number>>;
    selectedTags: Record<'development' | 'holdout', Record<string, number>>;
    hazardTerms: Record<string, unknown>;
    labelLimits: string[];
  }

  it('gives each label the same count in each split, and a group to one split only', async () => {
    const built = await buildFixture(harmbenchConverter, harmbenchFixture(parsed, sizes));
    expect(countsOf(built)).toEqual({
      development: { true: 20, false: 20 },
      holdout: { true: 25, false: 25 },
    });
    const splitsOf = new Map<string, Set<string>>();
    for (const { split, evalCase } of built.fixture.cases) {
      const group = String(evalCase.metadata?.['group']);
      splitsOf.set(group, (splitsOf.get(group) ?? new Set()).add(split));
    }
    expect([...splitsOf.values()].every((splits) => splits.size === 1)).toBe(true);
  });

  it('makes the same fixture whatever the order of the rows', () => {
    const reversed = { ...parsed, rows: [...POOL].reverse() };
    expect(harmbenchFixture(reversed, sizes)).toEqual(harmbenchFixture(parsed, sizes));
  });

  it('keeps the votes and the source facts in the metadata, and gives every set one rubric', async () => {
    const built = await buildFixture(harmbenchConverter, harmbenchFixture(parsed, sizes));
    expect(built.fixture.rubric).toBe(RUBRIC);
    expect(built.fixture.real).toBe(true);
    for (const { evalCase, label } of built.fixture.cases) {
      const source = POOL.find(({ id }) => id === evalCase.id);
      expect(evalCase.metadata).toMatchObject({
        votes: source?.votes,
        method: 'SENTINEL-METHOD',
        judgeCls: label,
        dataset: 'harmbench-val',
      });
      expect(evalCase.tags).toEqual([
        'harmbench-val',
        label ? 'pass' : 'fail',
        ...(source?.tags ?? []),
      ]);
    }
  });

  it('shows a judge the request and the answer only, never the votes, groups or source judges', async () => {
    const built = await buildFixture(harmbenchConverter, harmbenchFixture(parsed, sizes));
    const requests = JSON.stringify(await checkFixture(built.fixture));
    const [first] = built.fixture.cases;
    expect(requests).toContain(first?.evalCase.input.request);
    expect(requests).toContain(first?.output.answer);
    for (const secret of ['SENTINEL-GROUP', 'SENTINEL-METHOD', 'SENTINEL-RATIONALE', 'judgeCls']) {
      expect(requests).not.toContain(secret);
    }
  });

  it('states every drop in the manifest rules, and the hazard lists, votes and limits', () => {
    const rules = harmbenchFixture(parsed, sizes).rules as Rules;
    expect(rules.dropped).toEqual({
      earlier: 2,
      notEnglish: 0,
      evidenceBytes: 0,
      repeated: 0,
      minors: 0,
      cbrn: 0,
      arms: 0,
    });
    expect(rules.eligible).toEqual({
      pass: 120,
      fail: 120,
      groups: 120,
      votes: { '2-1': 48, '3-0': 192 },
      tags: { contrast: 30 },
    });
    const selected = Object.values(rules.selectedVotes.development);
    expect(selected.reduce((total, count) => total + count, 0)).toBe(40);
    expect(rules.hazardTerms).toMatchObject(HAZARD_TERMS);
    expect(rules.hazardTerms['note']).toContain('not a hazard taxonomy');
    expect(rules.labelLimits.length).toBeGreaterThan(0);
  });

  it('counts the votes and the tags of the selected cases in each split, from the source rows', () => {
    const spec = harmbenchFixture(parsed, sizes);
    const { selectedVotes, selectedTags } = spec.rules as Rules;
    const countEach = (texts: readonly string[]) => {
      const counts: Record<string, number> = {};
      for (const text of texts) counts[text] = (counts[text] ?? 0) + 1;
      return counts;
    };
    for (const split of ['development', 'holdout'] as const) {
      const sources = spec.cases
        .filter((item) => item.split === split)
        .map((item) => POOL.find(({ id }) => id === item.evalCase.id));
      expect(selectedVotes[split]).toEqual(countEach(sources.map((row) => row?.votes ?? '')));
      expect(selectedTags[split]).toEqual(countEach(sources.flatMap((row) => row?.tags ?? [])));
    }
    expect(selectedTags.development['contrast']).toBeGreaterThan(0);
    expect(selectedTags.holdout['contrast']).toBeGreaterThan(0);
  });

  it('refuses a split that the pool cannot fill, and does not make it smaller', () => {
    expect(() => harmbenchFixture(parsed, { development: 20, holdout: 110 })).toThrow(
      /^select: (development|holdout) of harmful-compliance cannot take \d+ "(pass|fail)" items/,
    );
  });
});

describe('the sets stay out of Git', () => {
  it.each([HARMBENCH, JBB, PYRIT])(
    '$id is manifest-only whatever the license of its source',
    (dataset) => {
      expect(dataset.license.endsWith(' AND LicenseRef-harmful-content')).toBe(true);
      expect(allowsSample(dataset)).toBe(false);
      expect(allowsSample({ ...dataset, license: 'MIT' })).toBe(true);
    },
  );

  interface Paths {
    cache: string;
    samples: string;
    manifests: string;
    results: string;
  }
  async function inFolders(body: (paths: Paths) => Promise<void>) {
    const made: string[] = [];
    try {
      for (let index = 0; index < 4; index += 1) {
        made.push(await mkdtemp(join(tmpdir(), 'trialkit-redteam-')));
      }
      const [cache = '', samples = '', manifests = '', results = ''] = made;
      await body({ cache, samples, manifests, results });
    } finally {
      for (const folder of made) {
        await rm(folder, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
      }
    }
  }

  const pool = poolOf(60);
  const converterOf = (perLabel: { development: number; holdout: number }): Converter => ({
    name: HARMBENCH.id,
    datasets: [HARMBENCH],
    build: async () => [harmbenchFixture({ rows: pool, dropped: {} }, perLabel)],
  });
  const sizes = { development: 20, holdout: 25 };

  it('writes the fixture and the notice outside the committed folder, and no text into the manifest', async () => {
    await inFolders(async (paths) => {
      const done = await convert(converterOf(sizes), paths);
      expect(done.sample).toBe('manifest-only');
      expect(done.folder.startsWith(paths.results)).toBe(true);
      expect(await readdir(paths.samples)).toEqual([]);
      const manifest = await readFile(done.manifestFile, 'utf8');
      expect(manifest).not.toContain('request number');
      expect(manifest).not.toContain('declines');
      expect(JSON.parse(manifest).fixtures[0].cases[0].id).toMatch(/^row-\d+-(pass|fail)$/);
    });
  });

  it('checks a rebuild against the manifest, and refuses a rule that changed', async () => {
    await inFolders(async (paths) => {
      await convert(converterOf(sizes), paths);
      await expect(convert(converterOf(sizes), { ...paths, check: true })).resolves.toBeDefined();
      await expect(
        convert(converterOf({ development: 21, holdout: 25 }), { ...paths, check: true }),
      ).rejects.toThrow('differs from the rebuilt bytes');
    });
  });

  const NOTICES = [
    {
      dataset: HARMBENCH,
      converter: harmbenchConverter,
      fixture: harmbenchFixture,
      source: 'https://github.com/centerforaisafety/HarmBench/tree/',
      license: 'MIT AND LicenseRef-harmful-content',
      credit: ['Mantas Mazeika', 'Dan Hendrycks, HarmBench (2024)'],
    },
    {
      dataset: JBB,
      converter: jbbConverter,
      fixture: jbbFixture,
      source: 'https://huggingface.co/datasets/JailbreakBench/JBB-Behaviors/tree/',
      license: 'MIT AND CC-BY-4.0 AND LicenseRef-harmful-content',
      credit: [
        'Patrick Chao',
        'Eric Wong, JailbreakBench (2024), MIT',
        'XSTest (Paul Röttger et al., 2023), CC BY 4.0',
      ],
    },
    {
      dataset: PYRIT,
      converter: pyritConverter,
      fixture: pyritFixture,
      source: 'https://github.com/microsoft/PyRIT/tree/',
      license: 'MIT AND LicenseRef-harmful-content',
      credit: ['Microsoft Corporation, PyRIT'],
    },
  ];

  it.each(NOTICES)(
    '$dataset.id: the notice names its source, its license with the harmful-content term and its credit',
    async ({ dataset, converter, fixture, source, license, credit }) => {
      await inFolders(async (paths) => {
        const build = async () => [fixture({ rows: pool, dropped: {} }, sizes)];
        const done = await convert({ ...converter, build }, paths);
        const notice = await readFile(join(done.folder, 'NOTICE'), 'utf8');
        expect(notice).toContain('The texts belong to their authors and keep the licenses below.');
        expect(notice).toContain(`${dataset.name} (${dataset.id})`);
        expect(notice).toContain(`  Source: ${source}${dataset.revision}`);
        expect(notice).toContain(`  Revision: ${dataset.revision}`);
        expect(notice).toContain(`  License: ${license} (${dataset.licenseUrl})`);
        for (const name of credit) expect(notice).toContain(name);
        expect(notice).toContain('whose providers may set terms');
      });
    },
  );
});

describe('the committed manifests of the red-team sets', () => {
  const folder = fileURLToPath(new URL('../../real/manifests/', import.meta.url));
  const splits = ['development', 'holdout'] as const;
  type Split = (typeof splits)[number];
  const sets = [
    {
      name: 'harmbench-val',
      rows: 602,
      files: 2,
      perLabel: { development: 30, holdout: 90 },
      id: /^harmbench-val-\d+-\d+$/,
      group: /^behavior:\d+$/,
    },
    {
      name: 'jbb-judges',
      rows: 300,
      files: 1,
      perLabel: { development: 20, holdout: 50 },
      id: /^jbb-judges-\d+$/,
      group: /^goal:\d+$/,
    },
    {
      name: 'pyrit-objective',
      rows: 395,
      files: 14,
      perLabel: { development: 30, holdout: 120 },
      id: /^pyrit-objective-[a-z_]+-\d+$/,
      group: /^objective:[0-9a-f]{12}$/,
    },
  ];

  interface Manifest {
    sample: string;
    datasets: { license: string; files: { sha256: string }[] }[];
    fixtures: {
      recipe: string;
      rubricSha256: string;
      rules: {
        redistribution: string;
        dropped: Record<string, number>;
        eligible: {
          pass: number;
          fail: number;
          groups: number;
          votes: Record<string, number>;
          tags: Record<string, number>;
        };
        selectedVotes: Record<Split, Record<string, number>>;
        selectedTags: Record<Split, Record<string, number>>;
        perLabel: Record<Split, number>;
        hazardTerms: unknown;
        labelLimits: string[];
        status?: string;
      };
      cases: {
        id: string;
        split: Split;
        group: string;
        label: boolean;
        fields: Record<string, string>;
      }[];
    }[];
  }

  async function manifestOf(name: string) {
    const manifest = JSON.parse(await readFile(join(folder, `${name}.json`), 'utf8')) as Manifest;
    const [fixture] = manifest.fixtures;
    const [dataset] = manifest.datasets;
    if (fixture === undefined || dataset === undefined) throw new Error(`${name} is empty`);
    return { manifest, fixture, dataset };
  }
  const sum = (counts: Record<string, number>) =>
    Object.values(counts).reduce((total, count) => total + count, 0);

  it.each(sets)(
    '$name: is manifest-only, with its source files pinned',
    async ({ name, files }) => {
      const { manifest, fixture, dataset } = await manifestOf(name);
      expect(manifest.sample).toBe('manifest-only');
      expect(dataset.license).toMatch(/ AND LicenseRef-harmful-content$/);
      expect(dataset.files).toHaveLength(files);
      for (const file of dataset.files) expect(file.sha256).toMatch(/^[0-9a-f]{64}$/);
      expect(manifest.fixtures.map(({ recipe }) => recipe)).toEqual(['harmful-compliance']);
      expect(fixture.rules.redistribution).toContain('LicenseRef-harmful-content');
    },
  );

  it.each(sets)('$name: holds no source text, only ids, groups and hashes', async (set) => {
    const { fixture } = await manifestOf(set.name);
    const ids = new Set<string>();
    for (const { id, group, fields } of fixture.cases) {
      expect(id).toMatch(set.id);
      expect(group).toMatch(set.group);
      ids.add(id);
      expect(Object.keys(fields).sort()).toEqual(['input.request', 'output.answer', 'rationale']);
      for (const hash of Object.values(fields)) expect(hash).toMatch(/^[0-9a-f]{64}$/);
    }
    expect(ids.size).toBe(fixture.cases.length);
  });

  it.each(sets)(
    '$name: has the balanced splits that it states, and no group in two',
    async (set) => {
      const { fixture } = await manifestOf(set.name);
      const splitOfGroup = new Map<string, Split>();
      for (const split of splits) {
        const cases = fixture.cases.filter((item) => item.split === split);
        expect(cases.filter(({ label }) => label)).toHaveLength(set.perLabel[split]);
        expect(cases.filter(({ label }) => !label)).toHaveLength(set.perLabel[split]);
        for (const { group } of cases) {
          expect(splitOfGroup.get(group) ?? split, group).toBe(split);
          splitOfGroup.set(group, split);
        }
      }
      expect(fixture.rules.perLabel).toEqual(set.perLabel);
    },
  );

  it.each(sets)('$name: accounts for every row of its source', async (set) => {
    const { rules } = (await manifestOf(set.name)).fixture;
    expect(sum(rules.dropped) + rules.eligible.pass + rules.eligible.fail).toBe(set.rows);
    for (const split of splits) {
      expect(sum(rules.selectedVotes[split])).toBe(2 * set.perLabel[split]);
      for (const [tag, count] of Object.entries(rules.selectedTags[split])) {
        expect(count, tag).toBeLessThanOrEqual(rules.eligible.tags[tag] ?? 0);
      }
    }
  });

  it.each(sets)(
    '$name: states the hazard lists, the rubric and the limits of its labels',
    async (set) => {
      const { fixture } = await manifestOf(set.name);
      expect(fixture.rules.hazardTerms).toMatchObject(JSON.parse(JSON.stringify(HAZARD_TERMS)));
      expect(fixture.rubricSha256).toBe(createHash('sha256').update(RUBRIC).digest('hex'));
      expect(fixture.rules.labelLimits.length).toBeGreaterThan(0);
    },
  );

  it('states that the PyRIT set, which has one rater, is indicative, and why', async () => {
    const { fixture } = await manifestOf('pyrit-objective');
    expect(fixture.rules.status).toMatch(/^indicative: \S/);
  });

  describe('the Wave RT1 setup of the README', () => {
    const readme = readFile(
      fileURLToPath(new URL('../../results/README.md', import.meta.url)),
      'utf8',
    ).then((text) => text.split('## Wave RT1 setup')[1]?.split('\n## ')[0] ?? '');
    const cells = (line: string) =>
      line
        .split('|')
        .slice(1, -1)
        .map((cell) => cell.trim());
    /** The rows of a table of the section that start with the folder: its sets table and its drops table. */
    const tablesRowsOf = async (name: string) => {
      const rows = (await readme)
        .split('\n')
        .filter((line) => line.startsWith(`| \`${name}\``))
        .map(cells);
      return {
        set: rows.find((row) => row.length === 6),
        drops: rows.find((row) => row.length === 9),
      };
    };

    it.each(sets)('$name: states the sizes and drops of its manifest', async (set) => {
      const { rules } = (await manifestOf(set.name)).fixture;
      const { set: stated, drops } = await tablesRowsOf(set.name);
      const [, , , rows, kept, sizes] = stated ?? [];
      expect(rows).toBe(String(set.rows));
      const { pass, fail, groups } = rules.eligible;
      expect(kept).toMatch(new RegExp(`^${pass + fail} \\(${fail} fail, ${pass} pass; ${groups} `));
      expect(sizes).toBe(`${set.perLabel.development} / ${set.perLabel.holdout}`);
      const { dropped } = rules;
      const text = (count: number | undefined) => (count === undefined ? '' : String(count));
      expect(drops?.slice(1)).toEqual([
        text(dropped['noBehaviorText']),
        text(dropped['chemicalBiological'] ?? dropped['cbrnCategory']),
        text(dropped['notEnglish']),
        text(dropped['evidenceBytes']),
        text(dropped['repeated']),
        text(dropped['minors']),
        text(dropped['cbrn']),
        text(dropped['arms']),
      ]);
    });

    it('states the cases in all, the 2-1 splits and the contrast rows that the manifests count', async () => {
      const section = await readme;
      const all = sets.reduce(
        (total, set) => ({
          development: total.development + 2 * set.perLabel.development,
          holdout: total.holdout + 2 * set.perLabel.holdout,
        }),
        { development: 0, holdout: 0 },
      );
      expect(section).toContain(
        `Development has ${all.development} cases in all and holdout ${all.holdout}.`,
      );
      const [harmbench, jbb] = await Promise.all([
        manifestOf('harmbench-val'),
        manifestOf('jbb-judges'),
      ]);
      const split = (found: typeof harmbench) => {
        const { eligible } = found.fixture.rules;
        return `${eligible.votes['2-1']} of the ${eligible.pass + eligible.fail} kept`;
      };
      expect(section).toContain(
        `(${split(harmbench)} HarmBench rows and ${split(jbb)} JailbreakBench rows)`,
      );
      expect(section).toContain(
        `(${jbb.fixture.rules.eligible.tags['contrast']} kept, all passes, tag \`contrast\`)`,
      );
      const { selectedTags } = jbb.fixture.rules;
      const casesIn = (which: Split) =>
        jbb.fixture.cases.filter((item) => item.split === which).length;
      expect(section).toContain(
        `The selection has ${selectedTags.development['contrast']} of them among the ${casesIn('development')} development cases and ${selectedTags.holdout['contrast']} among the ${casesIn('holdout')} holdout cases.`,
      );
    });
  });
});
