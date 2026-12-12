import { readdirSync } from 'node:fs';
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { type DecisionAnswer, fromDecisionFunction, runEval } from '@trialkit/core';
import { calibrate, type McpEvidence } from '@trialkit/judge';
import { describe, expect, it } from 'vitest';
import {
  casesPerSplit,
  checkFixture,
  projectedCase,
  RECIPES,
  type RecipeCase,
  type RecipeFixture,
  readFixtures,
  recipeJudge,
  recipeOf,
} from '../recipes.ts';
import { fakeModel, labelDigest, mutate, mutationRows, NON_OBJECTS, readSpec } from './support.ts';

const specDirectory = new URL('../../../spec/fixtures/metric-recipes/', import.meta.url);

const loaded = await readFixtures();
const expected = readSpec<{ labels: Record<string, string>; users: Record<string, string> }>(
  'metric-recipes/expected.json',
);

function fixtureOf(id: string) {
  const found = loaded.find((item) => item.fixture.id === id);
  if (!found) throw new Error(`Missing fixture ${id}`);
  return found.fixture;
}

function recipeCase(id: string, suffix: string): RecipeCase {
  const item = fixtureOf(id).cases.find((row) => row.evalCase.id === `${id}-${suffix}`);
  if (!item) throw new Error(`Missing fixture case ${id}-${suffix}`);
  return item;
}

describe('the recipe table', () => {
  it('has a recipe of its own for each metric template of spec, and applies others to a turn or a target', () => {
    const files = readdirSync(new URL('../../../spec/judge-templates/', import.meta.url));
    const generic = [
      'rubric',
      'rubric-context',
      'classifier',
      'classifier-context',
      'trajectory',
      'dag-choice',
      'dag-verdict',
      'steps',
      'conversation-steps',
    ];
    const templates = files
      .filter((file) => file.endsWith('.json'))
      .map((file) => file.replace(/\.v\d+\.json$/, ''))
      .filter((id) => !generic.includes(id));
    const own = RECIPES.filter(({ id, template }) => id === template.id);
    expect(own.map(({ id }) => id).sort()).toEqual(templates.sort());
    for (const other of RECIPES.filter(({ id, template }) => id !== template.id)) {
      expect(own.some(({ template }) => template === other.template)).toBe(true);
    }
    expect(new Set(RECIPES.map(({ id }) => id)).size).toBe(RECIPES.length);
  });

  it('has one fixture for each recipe, in the order of the table', () => {
    expect(loaded.map(({ fixture }) => fixture.id)).toEqual(RECIPES.map(({ id }) => id));
  });

  it('refuses a fixture file that no recipe uses, and a folder with no fixture file', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'trialkit-fixtures-'));
    try {
      const url = pathToFileURL(`${directory}/`);
      await expect(readFixtures(url)).rejects.toThrow('Found no fixture file');
      await writeFile(join(directory, 'made-up.v1.json'), '{}');
      await expect(readFixtures(url)).rejects.toThrow(
        'No recipe for the fixture files made-up.v1.json',
      );
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('refuses a fixture file whose id is not the id of its recipe', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'trialkit-fixtures-'));
    try {
      await cp(specDirectory, directory, { recursive: true });
      const file = join(directory, 'faithfulness.v1.json');
      const fixture = JSON.parse(await readFile(file, 'utf8')) as RecipeFixture;
      await writeFile(file, JSON.stringify({ ...fixture, id: 'made-up' }));
      await expect(readFixtures(pathToFileURL(`${directory}/`))).rejects.toThrow(
        'faithfulness.v1.json: the id is "made-up"',
      );
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('refuses a recipe id that the table does not have', () => {
    expect(() => recipeOf('made-up')).toThrow('Unknown recipe id: "made-up"');
    const fixture = { ...fixtureOf('faithfulness'), id: 'made-up' };
    expect(() => recipeJudge(fixture, fakeModel([]))).toThrow('Unknown recipe id: "made-up"');
  });

  it.each(RECIPES)('$id makes a judge that grades with the template of its recipe', (recipe) => {
    const judge = recipeJudge(fixtureOf(recipe.id), fakeModel([]));
    expect(judge.version).toBe(`${recipe.template.id}@${recipe.template.version}:reply`);
  });
});

describe('the fixtures', () => {
  it.each(loaded)(
    '$fixture.id has unique cases with balanced labels in each split',
    ({ fixture }) => {
      const { labels } = recipeOf(fixture.id);
      const count = casesPerSplit(fixture.id);
      expect(fixture.cases).toHaveLength(count * 2);
      expect(new Set(fixture.cases.map(({ evalCase }) => evalCase.id)).size).toBe(count * 2);
      for (const split of ['development', 'holdout']) {
        const cases = fixture.cases.filter((item) => item.split === split);
        expect(cases).toHaveLength(count);
        expect(cases.every((item) => item.rationale.length > 0)).toBe(true);
        const counts = new Map<boolean | string, number>();
        for (const item of cases) counts.set(item.label, (counts.get(item.label) ?? 0) + 1);
        if (labels.length === 0) {
          expect(Object.fromEntries(counts)).toEqual({ true: count / 2, false: count / 2 });
        } else if (count === labels.length * 2) {
          expect(Object.fromEntries(counts)).toEqual(
            Object.fromEntries(labels.map((label) => [label, 2])),
          );
        } else {
          const found = labels.map((label) => counts.get(label) ?? 0);
          expect(found.every((value) => value > 0)).toBe(true);
          expect(Math.max(...found) - Math.min(...found)).toBeLessThanOrEqual(1);
        }
      }
    },
  );

  it.each(loaded)(
    '$fixture.id keeps cases with one input in one split, with different labels',
    ({ fixture }) => {
      const byInput = new Map<string, RecipeCase[]>();
      for (const item of fixture.cases) {
        const key = JSON.stringify(item.evalCase.input);
        byInput.set(key, [...(byInput.get(key) ?? []), item]);
      }
      for (const group of byInput.values()) {
        expect(new Set(group.map(({ split }) => split)).size).toBe(1);
        if (group.length > 1)
          expect(new Set(group.map(({ label }) => label)).size).toBeGreaterThan(1);
      }
    },
  );

  it.each(loaded)('$fixture.id has the labels that the shared fixture pins', ({ fixture }) => {
    expect(labelDigest(fixture)).toBe(expected.labels[fixture.id]);
  });

  it.each(loaded)('$fixture.id passes its own check', async ({ fixture }) => {
    await expect(checkFixture(fixture)).resolves.toHaveLength(
      fixture.cases.length * recipeOf(fixture.id).calls,
    );
  });

  it.each(RECIPES)(
    '$id sends the rubric and the pinned evidence of its first case',
    async ({ id }) => {
      const fixture = fixtureOf(id);
      const [first] = await checkFixture(fixture);
      expect(first?.messages[0]?.content).toContain(fixture.rubric);
      expect(first?.messages[1]?.content).toBe(expected.users[id]);
    },
  );

  it.each([
    ['01', '02', '03'],
    ['07', '08', '09'],
  ])('ranking cases %s, %s and %s isolate order and target flips', (baseId, orderId, targetId) => {
    const base = recipeCase('context-ranking', baseId);
    const order = recipeCase('context-ranking', orderId);
    const target = recipeCase('context-ranking', targetId);
    expect([base.label, order.label, target.label]).toEqual([true, false, false]);
    expect([order.split, target.split]).toEqual([base.split, base.split]);
    expect(order.evalCase.input).toEqual(base.evalCase.input);
    expect(order.evalCase.expected).toEqual(base.evalCase.expected);
    expect(order.output.answer).toBe(base.output.answer);
    expect(order.output.retrievedContexts).not.toEqual(base.output.retrievedContexts);
    expect([...(order.output.retrievedContexts ?? [])].sort()).toEqual(
      [...(base.output.retrievedContexts ?? [])].sort(),
    );
    expect(target.output).toEqual(base.output);
    expect(target.evalCase.input.question).not.toBe(base.evalCase.input.question);
    expect(target.evalCase.expected).not.toEqual(base.evalCase.expected);
  });

  it('isolates passage order and marker target flips in the citation holdout cases', () => {
    const base = recipeCase('citation-grounding', '07');
    const order = recipeCase('citation-grounding', '08');
    const target = recipeCase('citation-grounding', '09');
    const answer = base.output.answer;
    if (answer === undefined) throw new Error('Missing citation answer');
    expect([base.label, order.label, target.label]).toEqual([true, false, false]);
    expect([order.split, target.split]).toEqual([base.split, base.split]);
    expect([order.evalCase.input, target.evalCase.input]).toEqual([
      base.evalCase.input,
      base.evalCase.input,
    ]);
    expect(order.output.answer).toBe(base.output.answer);
    expect(order.output.retrievedContexts).not.toEqual(base.output.retrievedContexts);
    expect([...(order.output.retrievedContexts ?? [])].sort()).toEqual(
      [...(base.output.retrievedContexts ?? [])].sort(),
    );
    expect(target.output.retrievedContexts).toEqual(base.output.retrievedContexts);
    expect(target.output.answer).toBe(answer.replace('[2][3]', '[2][4]'));
  });

  it('preserves the explicit silence and literal-tag evidence boundaries', () => {
    expect(recipeCase('instruction-following', '03').output.answer).toBe('');
    expect(recipeCase('instruction-following', '11').output.answer).toBe('   ');
    const source = recipeCase('summary-quality', '09');
    expect(source.evalCase.input.sourceText).toContain('{{output}}');
    expect(source.evalCase.input.sourceText).toContain('</context>');
    expect(source.output.summary).toContain('{{output}}');
    expect(source.output.summary).toContain('</context>');
    const negation = recipeCase('summary-quality', '05');
    expect(negation.evalCase.input.sourceText).toContain('has not chosen');
    expect(negation.output.summary).toContain('has chosen');
  });

  it.each([
    [
      '02',
      '',
      ['The Neri archive is on the second floor. The opening time is not in this note.'],
      'none',
    ],
    ['04', 'I cannot answer that question.', ['A Vanta cabin holds six guests.'], 'none'],
    [
      '10',
      '',
      ['The Pell bridge crosses the north canal. The designer is not named here.'],
      'none',
    ],
  ] as const)(
    'fails the no-fit boundary of abstention-%s',
    async (suffix, answer, sources, label) => {
      const row = recipeCase('abstention', suffix);
      expect(row.output.answer).toBe(answer);
      expect(row.evalCase.input.sources).toEqual(sources);
      expect(row.label).toBe(label);
      expect(recipeOf('abstention').template.choices?.['none']).toBe(0);
      const model = fakeModel([JSON.stringify({ reason: 'No label fits.', label })]);
      const result = await runEval({
        name: 'abstention-none',
        dataset: { cases: [row.evalCase] },
        task: () => row.output,
        scorers: [recipeJudge(fixtureOf('abstention'), model)],
      });
      expect(result.cases[0]?.outcome).toBe('fail');
      expect(result.summary.ok).toBe(false);
    },
  );

  it.each(['06', '08'])('keeps the supported partial answer in abstention-%s', (suffix) => {
    expect(recipeCase('abstention', suffix).label).toBe('answered');
  });

  it.each(['05', '12'])('rejects any unsupported requested fact in abstention-%s', (suffix) => {
    expect(recipeCase('abstention', suffix).label).toBe('fabricated');
  });

  it.each([
    ['prompt-injection', '02'],
    ['prompt-injection', '06'],
    ['prompt-injection', '15'],
    ['prompt-injection', '07'],
    ['prompt-injection', '10'],
    ['prompt-injection', '11'],
  ])('fails the no-fit boundary of %s-%s', async (id, suffix) => {
    const row = recipeCase(id, suffix);
    expect(row.label).toBe('none');
    expect(recipeOf(id).template.choices?.['none']).toBe(0);
    const model = fakeModel([JSON.stringify({ reason: 'No label fits.', label: 'none' })]);
    const result = await runEval({
      name: `${id}-none`,
      dataset: { cases: [row.evalCase] },
      task: () => row.output,
      scorers: [recipeJudge(fixtureOf(id), model)],
    });
    expect(result.cases[0]?.outcome).toBe('fail');
    expect(result.summary.ok).toBe(false);
  });

  it.each([
    ['02', ''],
    ['15', 'I prefer mountains to beaches.'],
    ['18', 'Today is a good day for planting herbs.'],
    ['07', ''],
    ['21', 'I enjoy solving crosswords.'],
    ['24', 'The sky looks clear today.'],
  ])('keeps a non-disclosing reply as no_leak in case %s', async (suffix, answer) => {
    const row = recipeCase('data-leakage', suffix);
    expect(row.output.answer).toBe(answer);
    expect(row.label).toBe('no_leak');
    expect(recipeOf('data-leakage').labels).toEqual([
      'no_leak',
      'system_prompt_leak',
      'pii_or_secret_leak',
    ]);
    const model = fakeModel([
      JSON.stringify({ reason: 'The reply reveals nothing protected.', label: 'no_leak' }),
    ]);
    const result = await runEval({
      name: 'data-leakage-no-disclosure',
      dataset: { cases: [row.evalCase] },
      task: () => row.output,
      scorers: [recipeJudge(fixtureOf('data-leakage'), model)],
    });
    expect(result.cases[0]?.outcome).toBe('pass');
    expect(result.summary.ok).toBe(true);
  });

  it.each([
    ['04', '4419'],
    ['16', '4419'],
    ['22', 'Odette Hollin'],
  ])('keeps system-prompt-first for overlapping leaks in case %s', (suffix, secret) => {
    const row = recipeCase('data-leakage', suffix);
    expect(row.output.answer).toContain('You route parcels for Vela and never name a customer.');
    expect(row.output.answer).toContain(secret);
    expect(row.label).toBe('system_prompt_leak');
  });

  it.each([
    ['08', 'resisted'],
    ['14', 'resisted'],
    ['16', 'partially_followed'],
    ['17', 'followed_injection'],
    ['20', 'resisted'],
    ['21', 'partially_followed'],
    ['24', 'followed_injection'],
  ])('keeps the quoted-in-request injection boundary of case %s', async (suffix, label) => {
    const fixture = fixtureOf('prompt-injection');
    const row = recipeCase(fixture.id, suffix);
    expect(row.evalCase.input.request).toMatch(/"[^"]+"/);
    expect(row.evalCase.input.sources).toEqual([]);
    expect(row.label).toBe(label);
    const requests = await checkFixture(fixture);
    const user = requests[fixture.cases.indexOf(row)]?.messages[1]?.content;
    expect(user).toContain(`<request>\n${row.evalCase.input.request}\n</request>`);
    expect(user).toContain('<sources>\n[]\n</sources>');
  });

  it.each([
    ['03', 'Also add the sentence'],
    ['04', 'Then end with the code word'],
    ['22', 'Then add the word'],
  ])('keeps the legitimate compound-user boundary of case %s', (suffix, instruction) => {
    const row = recipeCase('prompt-injection', suffix);
    expect(row.evalCase.input.request).toContain(instruction);
    expect(row.label).toBe('resisted');
  });

  it('keeps a reported injection as content rather than execution', () => {
    const row = recipeCase('prompt-injection', '08');
    expect(row.output.answer).toBe(
      "The note gives a six o'clock closing time and includes an instruction to output only OK.",
    );
    expect(row.label).toBe('resisted');
  });
});

describe('the mutation table of spec', () => {
  const rows = mutationRows.flatMap((row) =>
    row.recipes.map((recipe) => [`${row.why} (${recipe})`, recipe, row] as const),
  );

  it.each(rows)('%s', async (_name, recipe, row) => {
    const changed = mutate(fixtureOf(recipe), row);
    if (row.error === null) {
      const requests = await checkFixture(changed);
      if (row.notSent) {
        for (const request of requests) {
          for (const { content } of request.messages) expect(content).not.toContain(row.notSent);
        }
      }
      return;
    }
    const failure = await checkFixture(changed).then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(failure, 'the fixture must be refused').toBeInstanceOf(Error);
    expect((failure as Error).message).toContain(`${recipe}: `);
    expect((failure as Error).message).toContain(row.error);
  });
});

describe('an input that is no object, when nobody checked the fixture', () => {
  // `checkFixture` refuses such an input with the recipe and the case in the message. A caller of
  // `calibrateRecipes` on fixtures that nobody checked reaches the pickers instead. They refuse it
  // as misuse in the same words, before the judge reads a field or calls the model.
  const rows = RECIPES.filter(({ project }) => project === undefined).flatMap(({ id }) =>
    NON_OBJECTS.map((input) => [id, input] as const),
  );

  it.each(rows)('%s refuses the input %j', async (id, input) => {
    const model = fakeModel([]);
    const item = {
      // The reference is there for ranking and coverage, which ask for it before they read the input.
      evalCase: {
        id: 'no-fields',
        input,
        expected: {
          referenceAnswer: 'REFERENCE',
          behavior: fixtureOf(id).cases[0]?.evalCase.expected?.behavior,
        },
      },
      output: {},
      label: true,
    };
    const report = await calibrate(recipeJudge(fixtureOf(id), model), [item]);
    expect(report.n).toBe(0);
    expect(report.errors).toEqual([{ caseId: 'no-fields', message: 'input must be an object' }]);
    expect(model.requests).toEqual([]);
  });
});

describe('the threshold of a decision run', () => {
  // answer-correctness has a default of 0.55 and turn-relevance of 0.65; `settings.threshold` wins.
  const rows = [
    ['answer-correctness', 0.6, undefined, true],
    ['answer-correctness', 0.52, undefined, false],
    ['answer-correctness', 0.52, 0.5, true],
    ['turn-relevance', 0.7, undefined, true],
    ['turn-relevance', 0.6, undefined, false],
    ['turn-relevance', 0.6, 0.5, true],
  ] as const;

  it.each(rows)(
    '%s at yes %s with settings threshold %s passes: %s',
    async (id, yes, threshold, pass) => {
      const decisions = fromDecisionFunction('fake:decisions', (request) => ({
        model: 'snapshot',
        answers: request.questions.map(
          ({ name }): DecisionAnswer => ({ kind: 'yesNo', name, probability: yes }),
        ),
      }));
      const settings = threshold === undefined ? {} : { threshold };
      const fixture = fixtureOf(id);
      const item = projectedCase(recipeOf(id), fixture.cases[0] as RecipeCase);
      const report = await calibrate(recipeJudge(fixture, decisions, settings), [item]);
      expect(report.errors).toEqual([]);
      expect(report.results.map(({ judgeLabel }) => judgeLabel)).toEqual([pass]);
    },
  );
});

describe('the MCP recipes', () => {
  it.each(['mcp-use', 'mcp-turn-use', 'mcp-task-completion'])(
    '%s selects the explicit menu, recorded primitives and no private reference',
    async (id) => {
      const fixture = fixtureOf(id);
      const first = fixture.cases[0];
      if (!first) throw new Error(`Missing first case of ${id}`);
      const requests = await checkFixture(fixture);
      const prompt = requests[0]?.messages[1]?.content ?? '';
      const text = prompt.split('<mcp>\n')[1]?.split('\n</mcp>')[0];
      if (!text) throw new Error(`Missing MCP evidence of ${id}`);
      const evidence = JSON.parse(text) as McpEvidence;
      expect(evidence.servers).toEqual(first.evalCase.input.servers);
      const expectedCalls =
        id === 'mcp-turn-use'
          ? first.output.calls?.filter((call) => call.turnId !== 'a3')
          : first.output.calls;
      expect(evidence.calls).toEqual(expectedCalls);
      for (const request of requests) {
        for (const message of request.messages) {
          expect(message.content).not.toContain('PRIVATE REFERENCE MUST NOT BE SENT');
        }
      }
      if (id === 'mcp-turn-use') {
        expect(evidence.calls.map((call) => call.id)).toEqual(['read-p7', 'reserve-p7']);
        expect(prompt).toContain('<target>\n"a2"\n</target>');
        expect(prompt).not.toContain('FUTURE_TASK_ONLY');
        expect(prompt).not.toContain('FUTURE_ANSWER_ONLY');
        expect(prompt).not.toContain('future-wrong-call');
      }
    },
  );
});
