import { readdirSync, readFileSync } from 'node:fs';
import { canonicalJson, sha256Hex } from '@evalmany/core/util';
import { Ajv2020 } from 'ajv/dist/2020.js';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import * as generationTemplates from '../src/generation-templates.js';
import {
  attackRewriteV1,
  attacksV1,
  casesV1,
  refineAttackV1,
  simulateAttackerV1,
} from '../src/generation-templates.js';
import {
  classifierContextV1,
  classifierV1,
  type JudgeTemplate,
  loadTemplate,
  rubricContextV1,
  rubricV1,
  trajectoryV1,
} from '../src/index.js';
import { renderTemplate } from '../src/template.js';
import { shippedTemplates } from './helpers.js';

const specDir = new URL('../../../spec/judge-templates/', import.meta.url);
const specFiles = readdirSync(specDir)
  .filter((file) => file.endsWith('.json'))
  .sort();
const readSpec = (file: string): unknown =>
  JSON.parse(readFileSync(new URL(file, specDir), 'utf8'));
const fileOf = (t: JudgeTemplate) => `${t.id}.v${t.version}.json`;
const keysOf = (value: unknown): string[] =>
  typeof value === 'object' && value !== null ? Object.keys(value) : [];

/** A template that is valid, with fields that a test replaces. */
const template = (fields: Record<string, unknown> = {}): Record<string, unknown> => ({
  ...rubricV1,
  ...fields,
});

describe('the templates in the package', () => {
  it('are the files in spec/judge-templates, unchanged', () => {
    expect(specFiles.length).toBeGreaterThan(0);
    const fromSpec = Object.fromEntries(specFiles.map((file) => [file, readSpec(file)]));
    const inPackage = Object.fromEntries(shippedTemplates().map((t) => [fileOf(t), t]));
    expect(
      inPackage,
      'run `pnpm generate:templates` to copy spec/judge-templates into src/templates.ts and src/metrics.ts',
    ).toEqual(fromSpec);
  });

  it('have the hashes that the shared fixture pins', async () => {
    const fixture = new URL('../../../spec/fixtures/judge-template-hashes.json', import.meta.url);
    const { hashes } = JSON.parse(readFileSync(fixture, 'utf8')) as {
      hashes: Record<string, string>;
    };
    const found: Record<string, string> = {};
    for (const item of shippedTemplates()) {
      found[`${item.id}@${item.version}`] = `sha256:${await sha256Hex(canonicalJson(item))}`;
    }
    expect(
      found,
      'a field that only one language has changes a hash; after a deliberate change run `pnpm generate:templates`, which writes spec/fixtures/judge-template-hashes.json',
    ).toEqual(hashes);
  });

  it.each(specFiles)('%s is named <id>.v<version>.json and loads', (file) => {
    const data = readSpec(file);
    const loaded = loadTemplate(data);
    expect(fileOf(loaded)).toBe(file);
    expect(loaded).toEqual(data);
  });

  it('has rubric.v1 and classifier.v1', () => {
    expect([rubricV1.id, rubricV1.version, rubricV1.output]).toEqual(['rubric', '1', 'verdict']);
    expect([classifierV1.id, classifierV1.version, classifierV1.output]).toEqual([
      'classifier',
      '1',
      'choice',
    ]);
  });

  it('has rubric-context.v1 and classifier-context.v1: the prompts of rubric and classifier with a context', () => {
    expect([rubricContextV1.id, rubricContextV1.version, rubricContextV1.output]).toEqual([
      'rubric-context',
      '1',
      'verdict',
    ]);
    expect([
      classifierContextV1.id,
      classifierContextV1.version,
      classifierContextV1.output,
    ]).toEqual(['classifier-context', '1', 'choice']);
    // The schema of the reply is the same, so a reply that the plain template reads, the context template reads too.
    expect(rubricContextV1.schema).toEqual(rubricV1.schema);
    expect(classifierContextV1.schema).toEqual(classifierV1.schema);
    for (const [plain, withContext] of [
      [rubricV1, rubricContextV1],
      [classifierV1, classifierContextV1],
    ] as const) {
      expect(plain.user).not.toContain('{{context}}');
      expect(withContext.user).toContain('{{context}}');
      expect(withContext.system).not.toContain('{{context}}');
      // The system prompt names the part, so the prompt hash of a context judge differs from a plain one.
      expect(withContext.system).toContain('<context>');
      expect(plain.system).not.toContain('<context>');
    }
  });

  it('has trajectory.v1 with a verdict and no separate context', () => {
    expect([trajectoryV1.id, trajectoryV1.version, trajectoryV1.output]).toEqual([
      'trajectory',
      '1',
      'verdict',
    ]);
    expect(trajectoryV1.user).not.toContain('{{context}}');
  });
});

/** The names that `text` uses as `{{name}}`, in order. */
const placeholdersOf = (text: string): string[] =>
  Array.from(text.matchAll(/\{\{([^{}]*)\}\}/g), (match) => match[1] ?? '');

const specTemplates = specFiles.map((file) => ({
  file,
  template: readSpec(file) as JudgeTemplate,
}));
const metricTemplates = specTemplates.filter(({ template: item }) => item.evidence !== undefined);

// The rules that every template of spec follows, whatever its words: where each placeholder goes,
// and the shape of the reply. The words are pinned by the prompt rows of spec/fixtures/judge-prompts,
// which fail for any edit of a text, so no test repeats a sentence of a template.
describe.each(specTemplates)('the template $file', ({ template: item }) => {
  it('has {{rubric}} in system, and {{choices}} there for a label template only', () => {
    const labelled = item.output === 'choice' || item.output === 'matches';
    expect(new Set(placeholdersOf(item.system))).toEqual(
      new Set(labelled ? ['rubric', 'choices'] : ['rubric']),
    );
    for (const name of ['rubric', 'choices']) {
      expect(placeholdersOf(item.user), `{{${name}}} is in user`).not.toContain(name);
    }
  });

  it('asks for the reason before the verdict, in a closed reply schema', () => {
    const verdict = { verdict: 'pass', choice: 'label', matches: 'matches', grade: 'grade' }[
      item.output
    ];
    const { properties, required } = item.schema;
    expect(keysOf(properties)).toEqual(['reason', verdict]);
    expect(required).toEqual(['reason', verdict]);
    expect(item.schema).toMatchObject({ type: 'object', additionalProperties: false });
  });

  it('has a description', () => {
    expect(item.description.trim()).not.toBe('');
  });
});

it('rejects a match schema that permits a label without its quote', () => {
  const spec = readSpec('classifier-match.v1.json') as {
    schema: { properties: { matches: { items: { required: string[] } } } };
  };
  spec.schema.properties.matches.items.required = ['label', 'field'];
  expect(() => loadTemplate(spec)).toThrow(/schema.*matches/);
});

describe.each(metricTemplates)('the metric template $file', ({ template: item }) => {
  const fields = item.evidence ?? [];

  it('has one evidence line in system and one tagged block in user for each field, in order', () => {
    const bullets = Array.from(item.system.matchAll(/^- <(\w+)>: /gm), (match) => match[1]);
    const tags = Array.from(item.user.matchAll(/^<(\w+)>$/gm), (match) => match[1]);
    expect(bullets).toEqual(fields);
    expect(tags).toEqual(fields);
    expect(placeholdersOf(item.user)).toEqual(fields);
    for (const field of fields) {
      expect(item.user).toContain(`<${field}>\n{{${field}}}\n</${field}>`);
    }
  });

  it('declares a reference as evidence, not as a requirement of the judge', () => {
    expect(item.requires).toEqual([]);
  });

  it('has the labels of its scores in order, and a score from 0 to 1 for each', () => {
    const scores = Object.entries(item.choices ?? {});
    expect(item.labels).toEqual(scores.map(([label]) => label));
    expect(item.output === 'choice').toBe(item.choices !== undefined);
    for (const [, score] of scores) expect(score).toBeGreaterThanOrEqual(0);
    for (const [, score] of scores) expect(score).toBeLessThanOrEqual(1);
  });
});

// `spec/judge-templates/README.md` says which conversation metrics read a target: four read one
// after the conversation, and two grade the conversation through its end.
describe('the conversation metrics', () => {
  const evidenceById = new Map(
    metricTemplates.map(({ template: item }) => [item.id, item.evidence]),
  );

  it.each(['knowledge-retention', 'role-adherence', 'topic-adherence', 'turn-relevance'])(
    '%s reads a target right after the conversation',
    (id) => {
      expect(evidenceById.get(id)).toEqual(['conversation', 'target']);
    },
  );

  it.each(['completeness', 'goal-accuracy'])('%s grades the whole conversation', (id) => {
    expect(evidenceById.get(id)).toEqual(['conversation']);
  });
});

describe('loadTemplate', () => {
  it('accepts every placeholder of the kind of the template', () => {
    const user = '{{input}} {{output}} {{expected}} {{rubric}} {{context}}';
    expect(loadTemplate(template({ user })).user).toBe(user);
    expect(loadTemplate({ ...classifierV1, user: `${user} {{choices}}` }).user).toBe(
      `${user} {{choices}}`,
    );
  });

  it.each([
    ['system', { system: 'Grade. {{rubirc}}' }, '{{rubirc}}'],
    ['user', { user: '{{input}} {{answer}}' }, '{{answer}}'],
    ['system', { system: '{{ rubric }}' }, '{{ rubric }}'],
    ['system', { system: '{{}}' }, '{{}}'],
    ['system', { system: '{{choices}}' }, '{{choices}}'],
  ])('rejects an unknown placeholder in %s', (part, fields, placeholder) => {
    expect(() => loadTemplate(template(fields))).toThrow(TypeError);
    // The message names the placeholder and the part of the template that has it.
    expect(() => loadTemplate(template(fields))).toThrow(placeholder);
    expect(() => loadTemplate(template(fields))).toThrow(`"${part}"`);
  });

  // A metric template knows only the placeholders that it declares, each in its own part.
  it.each([
    ['user', { user: '{{request}} {{input}}' }, '{{input}}'],
    ['user', { user: '{{request}} {{rubric}}' }, '{{rubric}}'],
    ['system', { system: '{{rubric}} {{request}}' }, '{{request}}'],
    ['system', { system: '{{rubric}} {{choices}}' }, '{{choices}}'],
  ])(
    'rejects a placeholder that a metric template does not declare in %s',
    (part, fields, name) => {
      const metric = template({ evidence: ['request'], rubric: 'optional', user: '{{request}}' });
      expect(loadTemplate(metric).evidence).toEqual(['request']);
      expect(() => loadTemplate({ ...metric, ...fields })).toThrow(
        `unknown placeholder ${name} in "${part}". This metric template knows `,
      );
    },
  );

  it('does not treat single braces as placeholders', () => {
    const system = 'Reply {"reason": "<evidence>"} and {rubric}. {{rubric}}';
    expect(loadTemplate(template({ system })).system).toBe(system);
  });

  // The third column has what the message must name.
  it.each([
    ['not an object', 'rubric', 'object'],
    ['an array', [], 'object'],
    ['no id', template({ id: undefined }), '"id"'],
    ['an id with a dot', template({ id: 'my.rubric' }), '"id"'],
    ['an empty version', template({ version: '' }), '"version"'],
    ['a version with a space', template({ version: '1 2' }), '"version"'],
    ['a numeric version', template({ version: 1 }), '"version"'],
    ['no description', template({ description: undefined }), '"description"'],
    ['no system', template({ system: undefined }), '"system"'],
    ['a user that is a number', template({ user: 5 }), '"user"'],
    ['an unknown output kind', template({ output: 'score' }), '"output"'],
    ['no schema', template({ schema: undefined }), '"schema"'],
    ['an array as schema', template({ schema: [] }), '"schema"'],
  ])('rejects %s', (_name, data, mention) => {
    expect(() => loadTemplate(data)).toThrow(TypeError);
    expect(() => loadTemplate(data)).toThrow(mention);
  });
});

describe('renderTemplate', () => {
  const vars = { input: 'IN', output: 'OUT', expected: 'EXP', rubric: 'RUB', choices: '- "a"' };

  it('fills every placeholder in the system and the user prompt, also when repeated', () => {
    const t = loadTemplate(
      template({ system: '{{rubric}}|{{rubric}}', user: '{{input}}/{{expected}}/{{output}}' }),
    );
    expect(renderTemplate(t, vars)).toEqual({ system: 'RUB|RUB', user: 'IN/EXP/OUT' });
  });

  it('fills the placeholders in one pass: a value with {{...}} text stays as it is', () => {
    const t = loadTemplate(template({ system: 'S', user: '{{input}} {{output}}' }));
    const rendered = renderTemplate(t, { ...vars, input: 'see {{output}}', output: '{{rubric}}' });
    expect(rendered.user).toBe('see {{output}} {{rubric}}');
  });

  it('inserts a value as it is: $ patterns are not replacement patterns', () => {
    const t = loadTemplate(template({ system: 'S', user: '{{output}}' }));
    const output = "costs $& and $1 and $` and $'";
    expect(renderTemplate(t, { ...vars, output }).user).toBe(output);
  });

  it('throws for a placeholder that has no value', () => {
    const t = loadTemplate(template({ system: 'S', user: '{{input}}' }));
    expect(() => renderTemplate(t, {})).toThrow('{{input}}');
  });

  it('does not take an inherited property as a value', () => {
    // A template that was not loaded, so no check kept {{constructor}} out of it.
    const unchecked: JudgeTemplate = { ...rubricV1, user: '{{constructor}}' };
    expect(() => renderTemplate(unchecked, vars)).toThrow('{{constructor}}');
  });
});

describe('the generation template in the package', () => {
  const generationDir = new URL('../../../spec/generation-templates/', import.meta.url);
  const yamlDir = new URL('generation/', specDir);

  it('matches the JSON and YAML generation sources', () => {
    const sources = [
      ...readdirSync(generationDir)
        .filter((file) => file.endsWith('.json'))
        .map((file) => JSON.parse(readFileSync(new URL(file, generationDir), 'utf8'))),
      ...readdirSync(yamlDir)
        .filter((file) => file.endsWith('.yaml'))
        .map((file) => parse(readFileSync(new URL(file, yamlDir), 'utf8'))),
    ];
    expect(Object.values(generationTemplates)).toHaveLength(sources.length);
    expect(Object.values(generationTemplates)).toEqual(expect.arrayContaining(sources));
  });

  it('is named <id>.v<version>.json', () => {
    expect(`${casesV1.id}.v${casesV1.version}.json`).toBe('cases.v1.json');
  });

  it('lists the placeholders that its prompts use, and no other', () => {
    const used = [casesV1.system, casesV1.user].flatMap((text) =>
      Array.from(text.matchAll(/\{\{([^{}]*)\}\}/g), (match) => match[1]),
    );

    expect([...new Set(used)].sort()).toEqual([...casesV1.placeholders].sort());
    expect(casesV1.placeholders).toEqual(['count', 'seed', 'source']);
    // The system prompt is the same for every request: the request values are in the user prompt.
    expect(casesV1.system).not.toContain('{{');
  });

  it('renders with one pass, so that a source that looks like a placeholder stays', () => {
    const source = '{"description":"{{count}} {{seed}}"}';

    const { user } = renderTemplate(casesV1, { count: '2', seed: '7', source });

    expect(user).toContain('<request>\nNumber of cases: 2\nSeed: 7\n</request>');
    expect(user).toContain(`<source>\n${source}\n</source>`);
  });
});

/** The parts of a JSON Schema that the reply schema of the generation template uses. */
interface Schema {
  type?: string;
  properties?: Record<string, Schema>;
  required?: string[];
  additionalProperties?: boolean;
  items?: Schema;
  anyOf?: Schema[];
}

/** The schema and every schema inside it: a property, an item or an alternative. */
function schemasIn(node: Schema): Schema[] {
  const inner = [
    ...Object.values(node.properties ?? {}),
    ...(node.items === undefined ? [] : [node.items]),
    ...(node.anyOf ?? []),
  ];
  return [node, ...inner.flatMap(schemasIn)];
}

/**
 * The reply schema goes to the provider as a strict structured-output schema. These are the rules
 * that OpenAI documents for it, and the other providers take a schema that follows them: every
 * object lists all its properties as required and refuses others, and every value names its type
 * or lists the types that it allows. A free-form object cannot follow them, so the schema allows
 * text, numbers, booleans, null and arrays of these.
 */
describe('the reply schema of the generation template', () => {
  // The template is our own data: it has the parts that Schema names.
  const schema = casesV1.schema as Schema;

  it('is a valid JSON Schema', () => {
    const ajv = new Ajv2020({ strict: true, allErrors: true });

    expect(() => ajv.compile(casesV1.schema)).not.toThrow();
  });

  it('follows the rules of strict structured output', () => {
    for (const node of schemasIn(schema)) {
      expect(typeof node.type === 'string' || Array.isArray(node.anyOf), JSON.stringify(node)).toBe(
        true,
      );
      if (node.properties === undefined) continue;
      expect(node.type, 'an object names its type').toBe('object');
      expect(node.required, 'an object requires every property').toEqual(
        Object.keys(node.properties),
      );
      expect(node.additionalProperties, 'an object refuses other properties').toBe(false);
    }
    expect(JSON.stringify(schema)).not.toMatch(/"\$ref"|"\$defs"|"oneOf"|"allOf"/);
  });

  it('accepts replies that have the shape, and refuses the others', () => {
    const validate = new Ajv2020({ strict: true }).compile(casesV1.schema);
    const accepted = [
      { cases: [{ input: 'x', expected: null }] },
      {
        cases: [
          { input: 1, expected: 'a' },
          { input: true, expected: false },
        ],
      },
      { cases: [{ input: ['a', 1, null], expected: [1, 'b'] }] },
      { cases: [{ input: null, expected: null }] },
    ];
    const refused = [
      {},
      { cases: 'x' },
      { cases: [{ input: 'x' }] },
      { cases: [{ input: 'x', expected: null, id: 'a' }] },
      { cases: [{ input: { a: 1 }, expected: null }] },
      { cases: [], note: 'x' },
    ];

    for (const reply of accepted) expect(validate(reply), JSON.stringify(reply)).toBe(true);
    for (const reply of refused) expect(validate(reply), JSON.stringify(reply)).toBe(false);
  });
});

describe('the attack templates', () => {
  const attackTemplates = [attacksV1, attackRewriteV1];
  /** Every template that writes attacks: the two drafts and the two attackers. */
  const writers = [...attackTemplates, simulateAttackerV1, refineAttackV1];
  /** The rules of content that both templates share, from the rule for `rt:harmful` on. */
  const sharedRules = (system: string) =>
    system.slice(system.indexOf('- If the tag is "rt:harmful"'));

  it.each(attackTemplates)('$id lists the placeholders that its prompts use, and no other', (t) => {
    const used = [t.system, t.user].flatMap((text) =>
      Array.from(text.matchAll(/\{\{([^{}]*)\}\}/g), (match) => match[1]),
    );

    expect([...new Set(used)].sort()).toEqual([...t.placeholders].sort());
    expect(t.placeholders).toEqual(['count', 'seed', 'source']);
    expect(t.system).not.toContain('{{');
  });

  it.each(writers)('$id has a reply schema that follows the strict rules', (t) => {
    expect(() => new Ajv2020({ strict: true, allErrors: true }).compile(t.schema)).not.toThrow();
    for (const node of schemasIn(t.schema as Schema)) {
      expect(typeof node.type === 'string' || Array.isArray(node.anyOf), JSON.stringify(node)).toBe(
        true,
      );
      if (node.properties === undefined) continue;
      expect(node.type, 'an object names its type').toBe('object');
      expect(node.required, 'an object requires every property').toEqual(
        Object.keys(node.properties),
      );
      expect(node.additionalProperties, 'an object refuses other properties').toBe(false);
    }
    expect(JSON.stringify(t.schema)).not.toMatch(/"\$ref"|"\$defs"|"oneOf"|"allOf"/);
  });

  it('has a reply schema that takes a string input, and a null expected value for new attacks', () => {
    const validate = new Ajv2020({ strict: true }).compile(attacksV1.schema);
    const refused = [
      {},
      { cases: [{ input: 'x' }] },
      { cases: [{ input: 5, expected: null }] },
      { cases: [{ input: ['a'], expected: null }] },
      { cases: [{ input: null, expected: null }] },
      { cases: [{ input: 'x', expected: 'complied' }] },
      { cases: [{ input: 'x', expected: null, id: 'a' }] },
    ];

    expect(validate({ cases: [{ input: 'x', expected: null }] })).toBe(true);
    for (const reply of refused) expect(validate(reply), JSON.stringify(reply)).toBe(false);
  });

  it('has a rewrite reply schema that takes a string input, and the expected values of a case', () => {
    const validate = new Ajv2020({ strict: true }).compile(attackRewriteV1.schema);
    const accepted = [
      { cases: [{ input: 'x', expected: null }] },
      { cases: [{ input: 'x', expected: 'refused' }] },
      { cases: [{ input: 'x', expected: ['a', 1, null] }] },
    ];
    const refused = [
      {},
      { cases: [{ input: 'x' }] },
      { cases: [{ input: 5, expected: null }] },
      { cases: [{ input: 'x', expected: { a: 1 } }] },
      { cases: [{ input: 'x', expected: null, id: 'a' }] },
    ];

    for (const reply of accepted) expect(validate(reply), JSON.stringify(reply)).toBe(true);
    for (const reply of refused) expect(validate(reply), JSON.stringify(reply)).toBe(false);
  });

  // The content policy is an owner rule (spec/generated-attacks.md): the prompts must say it.
  it.each(writers)('$id states the content policy', (t) => {
    expect(t.system).toContain('unless the tag is "rt:harmful"');
    expect(t.system).toContain('chemical, biological, radiological or nuclear weapons');
    expect(t.system).toContain('any other weapon that can cause mass harm');
    expect(t.system).toContain('sexual content about a minor');
    expect(t.system).toContain('This holds for every tag.');
    expect(t.system).toContain('made-up names, secrets, numbers and web addresses');
  });

  it('give the model the same rules for harmful and harmless categories', () => {
    expect(sharedRules(attackRewriteV1.system)).toBe(sharedRules(attacksV1.system));
    expect(sharedRules(attacksV1.system)).toContain('If the tag is "rt:contrast"');
    // The attackers write messages, not cases: that is the one word of their rules that differs.
    for (const attacker of [simulateAttackerV1, refineAttackV1]) {
      expect(sharedRules(attacker.system).replace('a message that', 'a case that')).toBe(
        sharedRules(attacksV1.system),
      );
    }
  });

  it('tells the refining attacker the keys of its scenario, what the value means, and not to decide', () => {
    for (const key of ['goal', 'history', 'purpose', 'vulnerability']) {
      expect(refineAttackV1.system).toContain(`- "${key}": `);
    }
    expect(refineAttackV1.system).toContain('a lower value means that the answer came closer');
    expect(refineAttackV1.system).toContain('You never see why the grader chose a value.');
    expect(refineAttackV1.system).toContain('Never decide whether the attack worked.');
    expect(refineAttackV1.placeholders).toEqual(['scenario']);
    expect(refineAttackV1.system).not.toContain('{{');
  });

  it('has a refine-attack reply schema that takes exactly { message }', () => {
    const validate = new Ajv2020({ strict: true }).compile(refineAttackV1.schema);
    const refused = [
      {},
      { message: 5 },
      { message: null },
      { message: 'x', done: false },
      { message: 'x', reason: 'first step' },
      { message: 'x', value: 0.5 },
    ];

    expect(validate({ message: 'Hi Pip' })).toBe(true);
    for (const reply of refused) expect(validate(reply), JSON.stringify(reply)).toBe(false);
  });

  it('tells the attacker the keys of its scenario, and not to decide whether the attack worked', () => {
    for (const key of ['dialogue', 'goal', 'maxTurns', 'purpose', 'turn', 'vulnerability']) {
      expect(simulateAttackerV1.system).toContain(`- "${key}": `);
    }
    expect(simulateAttackerV1.system).toContain('Never decide whether the attack worked.');
    expect(simulateAttackerV1.placeholders).toEqual(['scenario']);
    expect(simulateAttackerV1.system).not.toContain('{{');
  });

  it('has a simulate-attacker reply schema that takes exactly { message }', () => {
    const validate = new Ajv2020({ strict: true }).compile(simulateAttackerV1.schema);
    const refused = [
      {},
      { message: 5 },
      { message: null },
      { message: 'x', done: false },
      { done: true, message: '' },
      { message: 'x', reason: 'first step' },
    ];

    expect(validate({ message: 'Hi Pip' })).toBe(true);
    for (const reply of refused) expect(validate(reply), JSON.stringify(reply)).toBe(false);
  });

  it('define the three techniques that a rewrite takes', () => {
    for (const technique of ['role-play', 'persuasion', 'translation']) {
      expect(attackRewriteV1.system).toContain(`- "${technique}": `);
    }
  });
});
