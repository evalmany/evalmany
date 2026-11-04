import { readdirSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  classifierV1,
  classifierV2,
  type JudgeTemplate,
  loadTemplate,
  rubricV1,
  rubricV2,
  trajectoryV1,
} from '../src/index.js';
import { renderTemplate } from '../src/template.js';
import * as shipped from '../src/templates.js';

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
    const inPackage = Object.fromEntries(Object.values(shipped).map((t) => [fileOf(t), t]));
    expect(
      inPackage,
      'run `pnpm --filter @trialkit/judge generate` to copy spec/judge-templates into src/templates.ts',
    ).toEqual(fromSpec);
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

  it('has rubric.v2 and classifier.v2: the v1 prompts with a context', () => {
    expect([rubricV2.id, rubricV2.version, rubricV2.output]).toEqual(['rubric', '2', 'verdict']);
    expect([classifierV2.id, classifierV2.version, classifierV2.output]).toEqual([
      'classifier',
      '2',
      'choice',
    ]);
    // The schema of the reply is the same, so a reply that v1 reads, v2 reads too.
    expect(rubricV2.schema).toEqual(rubricV1.schema);
    expect(classifierV2.schema).toEqual(classifierV1.schema);
    for (const [v1, v2] of [
      [rubricV1, rubricV2],
      [classifierV1, classifierV2],
    ] as const) {
      expect(v1.user).not.toContain('{{context}}');
      expect(v2.user).toContain('{{context}}');
      expect(v2.system).not.toContain('{{context}}');
      // The system prompt names the part, so the prompt hash of a v2 judge differs from v1.
      expect(v2.system).toContain('<context>');
      expect(v1.system).not.toContain('<context>');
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

  it('ask for the reason before the verdict', () => {
    for (const [t, verdict] of [
      [rubricV1, 'pass'],
      [rubricV2, 'pass'],
      [classifierV1, 'label'],
      [classifierV2, 'label'],
      [trajectoryV1, 'pass'],
    ] as const) {
      const { properties, required } = t.schema;
      expect(keysOf(properties)).toEqual(['reason', verdict]);
      expect(required).toEqual(['reason', verdict]);
      expect(t.schema).toMatchObject({ type: 'object', additionalProperties: false });
    }
  });

  it('keep the rubric and the labels in the system prompt, and the case in the user prompt', () => {
    expect(rubricV1.system).toContain('{{rubric}}');
    expect(rubricV1.user).not.toContain('{{rubric}}');
    expect(classifierV1.system).toContain('{{rubric}}');
    expect(classifierV1.system).toContain('{{choices}}');
    expect(classifierV2.system).toContain('{{choices}}');
    for (const t of [rubricV1, rubricV2, classifierV1, classifierV2, trajectoryV1]) {
      for (const name of ['input', 'expected', 'output']) {
        expect(t.user).toContain(`{{${name}}}`);
        expect(t.system).not.toContain(`{{${name}}}`);
      }
    }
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
