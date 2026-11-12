import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describeValue } from '@trialkit/core/util';
import { describe, expect, it } from 'vitest';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const script = fileURLToPath(
  new URL('../../../examples/metric-recipes/calibrate.ts', import.meta.url),
);

async function writeFakeModel(
  directory: string,
  mode: 'normal' | 'reserved' | 'unreadable' | 'later-error' = 'normal',
) {
  const modulePath = join(directory, 'model.mjs');
  const reservation =
    mode === 'reserved'
      ? `
const reportPath = new URL('./report.json', import.meta.url);
if (!existsSync(reportPath) || readFileSync(reportPath, 'utf8') !== '') {
  throw new Error('Report must be reserved before model calls.');
}
try {
  writeFileSync(reportPath, 'unexpected write', { flag: 'wx' });
  throw new Error('Report reservation must be exclusive.');
} catch (error) {
  if (error.code !== 'EEXIST') throw error;
}
`
      : '';
  await writeFile(
    modulePath,
    `
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
const calls = new URL('./calls.txt', import.meta.url);
let callsCount = 0;
if (${mode === 'reserved'} && existsSync(new URL('./report.json', import.meta.url)))
  throw new Error('Report must not exist while loading settings.');
export const settings = ${JSON.stringify(mode === 'unreadable' ? { temperature: 0.2, providerSetting: 'fictional' } : {})};
export const model = {
  get id() {
    if (${mode === 'later-error'} && callsCount >= 6)
      throw new Error('fake model later failure');
    return 'fake:cli';
  },
  async generate(request) {
${reservation}
    callsCount += 1;
    writeFileSync(calls, 'call\\n', { flag: 'a' });
    // Mutating the module's object must not change the validated metadata.
    if (${mode === 'unreadable'}) settings.providerSetting = new Set([1]);
    let json = { reason: 'Fake CLI evidence.', pass: true };
    if (request.jsonSchema.name === 'rag-context-sufficiency')
      json = { reason: 'Fake CLI evidence.', label: 'sufficient' };
    if (${mode === 'unreadable'}) json = { reason: 'Unreadable fake reply.', pass: 'yes' };
    return { text: '', model: 'fake-reply', json };
  },
};
`,
  );
  return modulePath;
}

async function overrideFixture(modulePath: string, id: string, change: string) {
  const source = await readFile(modulePath, 'utf8');
  await writeFile(
    modulePath,
    `${source}
import fsPromises from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
const originalReadFile = fsPromises.readFile;
fsPromises.readFile = async (path, ...options) => {
  const bytes = await originalReadFile(path, ...options);
  if (!String(path).endsWith(${JSON.stringify(`/metric-recipes/${id}.v1.json`)})) return bytes;
  const fixture = JSON.parse(bytes.toString());
  ${change}
  return Buffer.from(JSON.stringify(fixture));
};
syncBuiltinESMExports();
`,
  );
}

function runCalibration(directory: string, modulePath: string) {
  return spawnSync(
    process.execPath,
    [
      script,
      modulePath,
      'development',
      join(directory, 'freeze.json'),
      join(directory, 'report.json'),
    ],
    { cwd: root, encoding: 'utf8' },
  );
}

describe('person-run metric CLI with a local fake model only', () => {
  it.each([
    ['agent-step-efficiency', 'row.evalCase.input.task = 3'],
    ['agent-step-efficiency', "row.evalCase.input.tools = 'not an array'"],
    [
      'agent-step-efficiency',
      "row.evalCase.input.tools = [{ name: 'x', description: 'x', inputSchema: null }]",
    ],
    ['agent-step-efficiency', 'row.spans = []'],
    ['agent-step-efficiency', 'row.spans = null'],
    ['agent-step-efficiency', "row.spans[0].status = 'invalid'"],
    ['agent-step-efficiency', 'row.spans[0].attributes = null'],
    ['agent-plan-adherence', 'row.spans.push(row.spans[0])'],
    ['agent-plan-quality', 'delete row.output.plan'],
    ['agent-plan-quality', 'row.output.plan = 42'],
    ['agent-plan-quality', 'row.spans = {}'],
    ['agent-plan-adherence', 'delete row.evalCase.input.planSpanId'],
    ['agent-plan-adherence', "row.evalCase.input.planSpanId = '  '"],
    ['agent-plan-adherence', "row.evalCase.input.planSpanId = '\\ufeff'"],
    ['agent-plan-adherence', 'row.spans = []'],
    ['agent-plan-adherence', 'row.spans = null'],
    ['summary-quality', 'delete row.evalCase.input.request'],
    ['summary-quality', "row.evalCase.input.request = '\\ufeff'"],
    ['summary-quality', 'delete row.evalCase.input.sourceText'],
    ['summary-quality', "row.evalCase.input.sourceText = '  '"],
    ['summary-quality', "row.evalCase.input.sourceText = '\\ufeff'"],
    ['summary-quality', 'row.evalCase.input.sourceText = 7'],
    ['summary-quality', 'delete row.output.summary'],
    ['summary-quality', 'row.output.summary = 42'],
    ['instruction-following', 'delete row.evalCase.input.request'],
    ['instruction-following', 'delete row.output.answer'],
    ['instruction-following', 'row.output.answer = null'],
    ['summary-quality', "row.evalCase.input.request = 'é'.repeat(32768)"],
    ['summary-quality', "row.evalCase.input.sourceText = 'é'.repeat(32768)"],
    ['summary-quality', "row.output.summary = 'é'.repeat(32768)"],
    ['instruction-following', "row.evalCase.input.request = 'é'.repeat(32768)"],
    ['instruction-following', "row.output.answer = 'é'.repeat(32768)"],
  ])('%s preflights malformed holdout evidence before freeze or calls', async (id, change) => {
    const directory = await mkdtemp(join(tmpdir(), 'trialkit-metric-cli-'));
    try {
      const modulePath = await writeFakeModel(directory);
      await overrideFixture(
        modulePath,
        id,
        `const row = fixture.cases.find((item) => item.split === 'holdout'); ${change};`,
      );
      const result = runCalibration(directory, modulePath);
      expect(result.error).toBeUndefined();
      expect(result.status).not.toBe(0);
      const report = JSON.parse(await readFile(join(directory, 'report.json'), 'utf8'));
      expect(report.error).toContain(id);
      expect(report.completed).toEqual([]);
      expect(existsSync(join(directory, 'freeze.json'))).toBe(false);
      expect(existsSync(join(directory, 'calls.txt'))).toBe(false);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it.each([
    ['summary-quality', -4096],
    ['summary-quality', 0],
    ['summary-quality', 1],
    ['instruction-following', -4096],
    ['instruction-following', 0],
    ['instruction-following', 1],
  ])('%s handles selected evidence at byte offset %i', async (id, delta) => {
    const directory = await mkdtemp(join(tmpdir(), 'trialkit-text-cli-'));
    try {
      const modulePath = await writeFakeModel(directory);
      await overrideFixture(
        modulePath,
        id,
        `
const row = fixture.cases.find((item) => item.split === 'development');
row.evalCase.input = { request: 'REQUEST', sourceText: '' };
row.output = { summary: 'SUMMARY', answer: '' };
const evidence = ${id === 'summary-quality' ? "{ input: 'REQUEST', context: '', output: 'SUMMARY' }" : "{ input: 'REQUEST', output: '' }"};
const baseBytes = Buffer.byteLength(JSON.stringify(evidence));
const padding = 65536 - baseBytes + ${delta};
const text = 'é'.repeat(Math.floor(padding / 2)) + 'x'.repeat(padding % 2);
${id === 'summary-quality' ? 'row.evalCase.input.sourceText = text;' : 'row.output.answer = text;'}
const generate = model.generate;
model.generate = async (request) => {
  if (request.jsonSchema.name === fixture.id && request.messages[1].content.includes('REQUEST') &&
      !request.messages[1].content.includes(text)) throw new Error('Evidence was trimmed');
  return generate(request);
};
`,
      );
      const result = runCalibration(directory, modulePath);
      expect(result.error).toBeUndefined();
      expect(existsSync(join(directory, 'report.json')), result.stderr).toBe(true);
      const report = JSON.parse(await readFile(join(directory, 'report.json'), 'utf8'));
      if (delta >= 0) {
        expect(result.status).not.toBe(0);
        expect(report.error).toContain(delta === 0 ? 'projected request' : 'evidence has 65537');
        expect(existsSync(join(directory, 'freeze.json'))).toBe(false);
        expect(existsSync(join(directory, 'calls.txt'))).toBe(false);
      } else {
        expect(result.status, result.stderr).toBe(0);
        expect(report.complete).toBe(true);
      }
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it.each([
    ['conversation-turn-faithfulness', 'delete target.retrievedContexts'],
    ['conversation-turn-context-relevance', 'target.retrievedContexts = ["é".repeat(32768)]'],
    ['conversation-turn-context-ranking', 'delete row.evalCase.expected'],
    ['conversation-turn-reference-coverage', 'row.evalCase.expected = { turns: {} }'],
    ['conversation-tool-use', 'delete target.availableTools'],
    ['conversation-tool-use', 'target.spanIds = []'],
    ['conversation-tool-use', 'row.spans = []'],
    ['conversation-tool-use', "row.evalCase.input.targetTurnId = 'missing'"],
    ['conversation-tool-use', "row.label = 'pass'"],
  ])('%s preflights each malformed holdout projection', async (id, change) => {
    const directory = await mkdtemp(join(tmpdir(), 'trialkit-turn-cli-'));
    try {
      const modulePath = await writeFakeModel(directory);
      await overrideFixture(
        modulePath,
        id,
        `const row = fixture.cases.find((item) => item.split === 'holdout');
const target = row.output.conversation.turns.find((turn) => turn.id === row.evalCase.input.targetTurnId);
${change};`,
      );
      const result = runCalibration(directory, modulePath);
      expect(result.status).not.toBe(0);
      const report = JSON.parse(await readFile(join(directory, 'report.json'), 'utf8'));
      expect(report.error).toContain(id);
      expect(report.completed).toEqual([]);
      expect(existsSync(join(directory, 'freeze.json'))).toBe(false);
      expect(existsSync(join(directory, 'calls.txt'))).toBe(false);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it.each([
    ['operation', "attributes['gen_ai.operation.name'] = 'chat'"],
    ['name', "attributes['gen_ai.tool.name'] = 'different'"],
    ['arguments', "attributes['gen_ai.tool.call.arguments'] = { invoiceId: 'wrong' }"],
    ['missing arguments', "delete attributes['gen_ai.tool.call.arguments']"],
    [
      'duplicate id',
      "const duplicate = structuredClone(span); duplicate.spanId = 'conflicting-copy'; duplicate.attributes['gen_ai.tool.call.arguments'] = { invoiceId: 'wrong' }; row.spans.push(duplicate); target.spanIds.push(duplicate.spanId)",
    ],
  ])('rejects conflicting tool %s before freeze or calls', async (_field, change) => {
    const directory = await mkdtemp(join(tmpdir(), 'trialkit-turn-conflict-'));
    try {
      const modulePath = await writeFakeModel(directory);
      await overrideFixture(
        modulePath,
        'conversation-tool-use',
        `const row = fixture.cases.find((item) => item.split === 'holdout');
const target = row.output.conversation.turns.find((turn) => turn.id === row.evalCase.input.targetTurnId);
const span = row.spans.find((item) => item.attributes['gen_ai.tool.call.id'] === target.toolCalls[0].id);
const attributes = span.attributes;
${change};`,
      );
      const result = runCalibration(directory, modulePath);
      expect(result.status).not.toBe(0);
      const report = JSON.parse(await readFile(join(directory, 'report.json'), 'utf8'));
      expect(report.error).toContain('conflicts with its call');
      expect(report.completed).toEqual([]);
      expect(existsSync(join(directory, 'freeze.json'))).toBe(false);
      expect(existsSync(join(directory, 'calls.txt'))).toBe(false);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it.each([
    [
      'development',
      'missing non-target span',
      "row.spans = row.spans.filter((span) => span.spanId !== 't1-call')",
      'mapped span is missing',
    ],
    [
      'holdout',
      'missing non-target span',
      "row.spans = row.spans.filter((span) => span.spanId !== 't1-call')",
      'mapped span is missing',
    ],
    [
      'development',
      'missing non-target result mapping',
      "for (const conversation of [row.evalCase.input.conversation, row.output.conversation]) { const result = conversation.turns.find((turn) => turn.id === 't1'); if (result) delete result.spanIds; }",
      'tool results need mapped spans',
    ],
    [
      'holdout',
      'missing non-target result mapping',
      "for (const conversation of [row.evalCase.input.conversation, row.output.conversation]) { const result = conversation.turns.find((turn) => turn.id === 't1'); if (result) delete result.spanIds; }",
      'tool results need mapped spans',
    ],
    [
      'development',
      'missing non-target future decision mapping',
      "delete row.output.conversation.turns.findLast((turn) => turn.role === 'assistant').spanIds",
      'decision needs mapped spans',
    ],
    [
      'holdout',
      'missing non-target future decision mapping',
      "delete row.output.conversation.turns.findLast((turn) => turn.role === 'assistant').spanIds",
      'decision needs mapped spans',
    ],
    [
      'holdout',
      'conflicting non-target call',
      "row.spans.find((span) => span.spanId === 't1-call').attributes['gen_ai.tool.name'] = 'different'",
      'conflicts with its call',
    ],
  ])('rejects %s %s before freeze or calls', async (split, _description, change, problem) => {
    const directory = await mkdtemp(join(tmpdir(), 'trialkit-turn-mapping-'));
    try {
      const modulePath = await writeFakeModel(directory);
      await overrideFixture(
        modulePath,
        'conversation-tool-use',
        `const row = fixture.cases.find((item) => item.split === ${JSON.stringify(split)});
${change};`,
      );
      const result = runCalibration(directory, modulePath);
      expect(result.status).not.toBe(0);
      const report = JSON.parse(await readFile(join(directory, 'report.json'), 'utf8'));
      expect(report.error).toContain(problem);
      expect(report.completed).toEqual([]);
      expect(existsSync(join(directory, 'freeze.json'))).toBe(false);
      expect(existsSync(join(directory, 'calls.txt'))).toBe(false);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it.each([
    'conversation-goal-accuracy',
    'conversation-turn-faithfulness',
    'conversation-turn-context-ranking',
    'conversation-turn-reference-coverage',
    'conversation-turn-context-relevance',
    'conversation-tool-use',
    'summary-quality',
    'instruction-following',
  ])('%s rejects an oversized projected request before freeze or calls', async (id) => {
    const directory = await mkdtemp(join(tmpdir(), 'trialkit-request-cli-'));
    try {
      const modulePath = await writeFakeModel(directory);
      await overrideFixture(modulePath, id, "fixture.rubric = 'é'.repeat(32768);");
      const result = runCalibration(directory, modulePath);
      expect(result.status).not.toBe(0);
      const report = JSON.parse(await readFile(join(directory, 'report.json'), 'utf8'));
      expect(report.error).toContain('projected request');
      expect(existsSync(join(directory, 'freeze.json'))).toBe(false);
      expect(existsSync(join(directory, 'calls.txt'))).toBe(false);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it.each([
    'conversation-knowledge-retention',
    'conversation-role-adherence-all',
    'conversation-turn-relevance',
    'conversation-completeness',
    'conversation-topic-adherence',
    'conversation-goal-accuracy',
  ])('%s checks holdout transcripts and seed prefix before freezing', async (id) => {
    for (const change of [
      'delete row.output.conversation',
      "row.output.conversation.turns[0].content = 'changed seed'",
      'row.output.conversation.turns = []',
    ]) {
      const directory = await mkdtemp(join(tmpdir(), 'trialkit-conversation-cli-'));
      try {
        const modulePath = await writeFakeModel(directory);
        await overrideFixture(
          modulePath,
          id,
          `const row = fixture.cases.find((item) => item.split === 'holdout'); ${change};`,
        );
        const result = runCalibration(directory, modulePath);
        expect(result.status).not.toBe(0);
        const report = JSON.parse(await readFile(join(directory, 'report.json'), 'utf8'));
        expect(report.error).toContain(id);
        expect(report.completed).toEqual([]);
        expect(existsSync(join(directory, 'freeze.json'))).toBe(false);
        expect(existsSync(join(directory, 'calls.txt'))).toBe(false);
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    }
  });

  it.each([
    'conversation-knowledge-retention',
    'conversation-role-adherence-all',
    'conversation-turn-relevance',
    'conversation-completeness',
    'conversation-topic-adherence',
    'conversation-goal-accuracy',
  ])('%s enforces selected conversation byte boundary without trimming', async (id) => {
    for (const extra of [0, 1]) {
      const directory = await mkdtemp(join(tmpdir(), 'trialkit-conversation-cli-'));
      try {
        const modulePath = await writeFakeModel(directory);
        await overrideFixture(
          modulePath,
          id,
          `
const row = fixture.cases.find((item) => item.split === 'development');
const user = { id: 'u', role: 'user', content: 'REQUEST' };
const assistant = { id: 'a', role: 'assistant', content: '' };
row.evalCase.input.conversation = { turns: [user] };
row.output.conversation = { turns: [user, assistant] };
const envelope = { output: { turns: [{ ...user, number: 1 }, { ...assistant, number: 2 }] } };
const budget = 65536 - Buffer.byteLength(JSON.stringify(envelope)) - (${extra} === 0 ? 4096 : 0);
assistant.content = 'é'.repeat(Math.floor(budget / 2)) + 'x'.repeat(budget % 2 + ${extra});
const generate = model.generate;
let checked = false;
model.generate = async (request) => {
  if (!checked && request.jsonSchema.name === fixture.id) {
    checked = true;
    if (!request.messages[1].content.includes(assistant.content)) throw new Error('Evidence was trimmed');
  }
  return generate(request);
};`,
        );
        const result = runCalibration(directory, modulePath);
        const report = JSON.parse(await readFile(join(directory, 'report.json'), 'utf8'));
        if (extra === 0) {
          expect(result.status, result.stderr).toBe(0);
          expect(report.complete).toBe(true);
        } else {
          expect(result.status).not.toBe(0);
          expect(report.error).toContain('65537');
          expect(existsSync(join(directory, 'freeze.json'))).toBe(false);
          expect(existsSync(join(directory, 'calls.txt'))).toBe(false);
        }
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    }
  });

  it('does not count or send oversized unselected conversation metadata', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'trialkit-conversation-cli-'));
    try {
      const modulePath = await writeFakeModel(directory);
      await overrideFixture(
        modulePath,
        'conversation-turn-relevance',
        `
const row = fixture.cases.find((item) => item.split === 'development');
const user = { id: 'u', role: 'user', content: 'REQUEST' };
const assistant = { id: 'a', role: 'assistant', content: 'ANSWER', retrievedContexts: ['PRIVATE CONTEXT ' + 'é'.repeat(40000)] };
row.evalCase.input.conversation = { turns: [user] };
row.output.conversation = { turns: [user, assistant] };
const generate = model.generate;
model.generate = async (request) => {
  if (request.messages[1].content.includes('PRIVATE CONTEXT')) throw new Error('Unselected evidence was sent');
  return generate(request);
};`,
      );
      const result = runCalibration(directory, modulePath);
      expect(result.status, result.stderr).toBe(0);
      const report = JSON.parse(await readFile(join(directory, 'report.json'), 'utf8'));
      expect(report.complete).toBe(true);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('preflights both split counts before freezing or making development calls', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'trialkit-metric-cli-'));
    try {
      const modulePath = await writeFakeModel(directory);
      await overrideFixture(
        modulePath,
        'agent-plan-quality',
        "fixture.cases.find((item) => item.split === 'holdout').split = 'development';",
      );
      const result = runCalibration(directory, modulePath);
      expect(result.status).not.toBe(0);
      expect(existsSync(join(directory, 'freeze.json'))).toBe(false);
      expect(existsSync(join(directory, 'calls.txt'))).toBe(false);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it.each(['agent-step-efficiency', 'agent-plan-quality', 'agent-plan-adherence'])(
    '%s applies the evidence byte boundary without trimming',
    async (id) => {
      for (const extra of [0, 1]) {
        const directory = await mkdtemp(join(tmpdir(), 'trialkit-metric-cli-'));
        try {
          const modulePath = await writeFakeModel(directory);
          await overrideFixture(
            modulePath,
            id,
            `
const row = fixture.cases.find((item) => item.split === 'development');
const input = row.evalCase.input;
input.task = '';
const selected = { task: input.task, tools: input.tools };
if (fixture.id === 'agent-plan-adherence') selected.planSpanId = input.planSpanId;
const envelope = { input: selected, output: fixture.id === 'agent-plan-quality' ? row.output.plan : null, spans: row.spans ?? [] };
const budget = 65536 - Buffer.byteLength(JSON.stringify(envelope)) - (${extra} === 0 ? 4096 : 0);
input.task = 'é'.repeat(Math.floor(budget / 2)) + 'x'.repeat(budget % 2 + ${extra});
const generate = model.generate;
let checked = false;
model.generate = async (request) => {
  if (!checked && request.jsonSchema.name === fixture.id) {
    checked = true;
    if (!request.messages[1].content.includes(input.task)) throw new Error('Evidence was trimmed');
  }
  return generate(request);
};`,
          );
          const result = runCalibration(directory, modulePath);
          const report = JSON.parse(await readFile(join(directory, 'report.json'), 'utf8'));
          if (extra === 0) {
            expect(result.status, result.stderr).toBe(0);
            expect(report.complete).toBe(true);
          } else {
            expect(result.status).not.toBe(0);
            expect(report.error).toContain('65537');
            expect(existsSync(join(directory, 'freeze.json'))).toBe(false);
            expect(existsSync(join(directory, 'calls.txt'))).toBe(false);
          }
        } finally {
          await rm(directory, { recursive: true, force: true });
        }
      }
    },
  );

  it.each(['agent-step-efficiency', 'agent-plan-adherence'])(
    '%s counts raw span attributes before selection',
    async (id) => {
      const directory = await mkdtemp(join(tmpdir(), 'trialkit-metric-cli-'));
      try {
        const modulePath = await writeFakeModel(directory);
        await overrideFixture(
          modulePath,
          id,
          "fixture.cases.find((item) => item.split === 'holdout').spans[0].attributes.private = 'é'.repeat(32768);",
        );
        const result = runCalibration(directory, modulePath);
        expect(result.status).not.toBe(0);
        expect(existsSync(join(directory, 'freeze.json'))).toBe(false);
        expect(existsSync(join(directory, 'calls.txt'))).toBe(false);
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    },
  );

  it('counts the selected public plan in the evidence limit', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'trialkit-metric-cli-'));
    try {
      const modulePath = await writeFakeModel(directory);
      await overrideFixture(
        modulePath,
        'agent-plan-quality',
        "fixture.cases.find((item) => item.split === 'holdout').output.plan = 'é'.repeat(32768);",
      );
      const result = runCalibration(directory, modulePath);
      expect(result.status).not.toBe(0);
      expect(existsSync(join(directory, 'freeze.json'))).toBe(false);
      expect(existsSync(join(directory, 'calls.txt'))).toBe(false);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it.each(['agent-step-efficiency', 'agent-plan-quality', 'agent-plan-adherence'])(
    '%s excludes annotations and unselected fields from evidence and prompts',
    async (id) => {
      const directory = await mkdtemp(join(tmpdir(), 'trialkit-metric-cli-'));
      try {
        const modulePath = await writeFakeModel(directory);
        await overrideFixture(
          modulePath,
          id,
          `
const row = fixture.cases[0];
row.rationale = 'é'.repeat(32768);
row.evalCase.input.private = 'PRIVATE INPUT MUST NOT BE SENT';
for (const tool of row.evalCase.input.tools) tool.private = 'PRIVATE TOOL MUST NOT BE SENT';
row.output.private = 'PRIVATE OUTPUT MUST NOT BE SENT';
const generate = model.generate;
model.generate = async (request) => {
  if (request.jsonSchema.name === fixture.id && request.messages[1].content.includes('PRIVATE '))
    throw new Error('Unselected field was sent');
  return generate(request);
};`,
        );
        const result = runCalibration(directory, modulePath);
        expect(result.status, result.stderr).toBe(0);
        const report = JSON.parse(await readFile(join(directory, 'report.json'), 'utf8'));
        expect(report.complete).toBe(true);
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    },
  );

  it('treats null plan-quality spans as absent in both splits', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'trialkit-metric-cli-'));
    try {
      const modulePath = await writeFakeModel(directory);
      await overrideFixture(
        modulePath,
        'agent-plan-quality',
        "fixture.cases[0].spans = null; fixture.cases.find((item) => item.split === 'holdout').spans = null;",
      );
      const result = runCalibration(directory, modulePath);
      expect(result.status, result.stderr).toBe(0);
      const report = JSON.parse(await readFile(join(directory, 'report.json'), 'utf8'));
      expect(report.complete).toBe(true);
      expect(
        report.reports.find((item: { id: string }) => item.id === 'agent-plan-quality'),
      ).toMatchObject({
        n: 6,
        errors: [],
      });
      expect(existsSync(join(directory, 'freeze.json'))).toBe(true);
      expect(
        (await readFile(join(directory, 'calls.txt'), 'utf8')).split('\n').filter(Boolean),
      ).toHaveLength(168);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it.each([
    "fixture.cases[0].evalCase.input.planSpanId = 'not-in-the-trajectory';",
    "fixture.cases[0].spans[0].attributes['gen_ai.output.messages'] = [];",
  ])('treats absent public plan evidence as a judgeable negative, not misuse', async (change) => {
    const directory = await mkdtemp(join(tmpdir(), 'trialkit-metric-cli-'));
    try {
      const modulePath = await writeFakeModel(directory);
      await overrideFixture(modulePath, 'agent-plan-adherence', change);
      const result = runCalibration(directory, modulePath);
      expect(result.status, result.stderr).toBe(0);
      const report = JSON.parse(await readFile(join(directory, 'report.json'), 'utf8'));
      expect(report.complete).toBe(true);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it.each([
    ['rag-context-relevance', 'row.output.retrievedContexts'],
    ['rag-context-ranking', 'row.output.retrievedContexts'],
    ['rag-reference-coverage', 'row.output.retrievedContexts'],
    ['context-alignment', 'row.evalCase.input.idealContexts'],
    ['citation-grounding', 'row.output.retrievedContexts'],
  ])('%s refuses an oversized selected list before freeze or calls', async (id, field) => {
    const directory = await mkdtemp(join(tmpdir(), 'trialkit-metric-cli-'));
    try {
      const modulePath = await writeFakeModel(directory);
      await overrideFixture(
        modulePath,
        id,
        `const row = fixture.cases.find((item) => item.split === 'holdout'); ${field} = ['é'.repeat(32768)];`,
      );
      const result = runCalibration(directory, modulePath);
      expect(result.error).toBeUndefined();
      expect(result.status).not.toBe(0);
      expect(existsSync(join(directory, 'freeze.json'))).toBe(false);
      expect(existsSync(join(directory, 'calls.txt'))).toBe(false);
      const report = JSON.parse(await readFile(join(directory, 'report.json'), 'utf8'));
      expect(report.error).toContain(`${id}-07`);
      expect(report.error).toContain('numbered contexts');
      expect(report.error).toContain('65536');
      expect(report.completed).toEqual([]);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it.each([0, 1])(
    'accepts fitting context and refuses %i byte over the evidence limit',
    async (extra) => {
      const directory = await mkdtemp(join(tmpdir(), 'trialkit-metric-cli-'));
      try {
        const modulePath = await writeFakeModel(directory);
        await overrideFixture(
          modulePath,
          'rag-context-ranking',
          `
const row = fixture.cases.find((item) => item.split === 'development');
const budget = 65536 - Buffer.byteLength(JSON.stringify([{ id: 1, text: '' }])) - (${extra} === 0 ? 4096 : 0);
const text = 'é'.repeat(Math.floor(budget / 2)) + 'x'.repeat((budget % 2) + ${extra});
row.output.retrievedContexts = [text];
const generate = model.generate;
let checked = false;
model.generate = async (request) => {
  if (!checked && request.jsonSchema.name === 'rag-context-ranking' &&
      request.messages[1].content.includes(row.evalCase.input.question)) {
    checked = true;
    if (!request.messages[1].content.includes(text)) throw new Error('Context was trimmed');
  }
  return generate(request);
};
`,
        );
        const result = runCalibration(directory, modulePath);
        expect(result.error).toBeUndefined();
        const report = JSON.parse(await readFile(join(directory, 'report.json'), 'utf8'));
        if (extra === 0) {
          expect(result.status, result.stderr).toBe(0);
          expect(report.complete).toBe(true);
          expect(
            (await readFile(join(directory, 'calls.txt'), 'utf8')).split('\n').filter(Boolean),
          ).toHaveLength(168);
        } else {
          expect(result.status).not.toBe(0);
          expect(report.error).toContain('65537');
          expect(existsSync(join(directory, 'freeze.json'))).toBe(false);
          expect(existsSync(join(directory, 'calls.txt'))).toBe(false);
        }
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    },
  );

  it('ignores an oversized unselected retrieved list for context alignment', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'trialkit-metric-cli-'));
    try {
      const modulePath = await writeFakeModel(directory);
      await overrideFixture(
        modulePath,
        'context-alignment',
        "fixture.cases[0].output.retrievedContexts = ['é'.repeat(32768)];",
      );
      const result = runCalibration(directory, modulePath);
      expect(result.status, result.stderr).toBe(0);
      const report = JSON.parse(await readFile(join(directory, 'report.json'), 'utf8'));
      expect(report.complete).toBe(true);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it.each(['rag-context-ranking', 'rag-reference-coverage'])(
    '%s refuses a bad holdout reference during development before freeze or calls',
    async (id) => {
      const directory = await mkdtemp(join(tmpdir(), 'trialkit-metric-cli-'));
      try {
        const modulePath = await writeFakeModel(directory);
        await overrideFixture(
          modulePath,
          id,
          "fixture.cases.find((item) => item.split === 'holdout').evalCase.expected.referenceAnswer = '  ';",
        );
        const result = runCalibration(directory, modulePath);
        expect(result.error).toBeUndefined();
        expect(result.status).not.toBe(0);
        expect(existsSync(join(directory, 'freeze.json'))).toBe(false);
        expect(existsSync(join(directory, 'calls.txt'))).toBe(false);
        const report = JSON.parse(await readFile(join(directory, 'report.json'), 'utf8'));
        expect(report.error).toContain(`${id}-07`);
        expect(report.error).toContain('expected.referenceAnswer');
        expect(report.completed).toEqual([]);
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    },
  );
  it.each(['file', 'directory'])(
    'refuses an existing report %s before model calls',
    async (kind) => {
      const directory = await mkdtemp(join(tmpdir(), 'trialkit-metric-cli-'));
      try {
        const modulePath = await writeFakeModel(directory);
        const reportPath = join(directory, 'report.json');
        if (kind === 'file') await writeFile(reportPath, 'keep existing report');
        else await mkdir(reportPath);
        const result = runCalibration(directory, modulePath);
        expect(result.error).toBeUndefined();
        expect(result.status).not.toBe(0);
        expect(existsSync(join(directory, 'calls.txt'))).toBe(false);
        if (kind === 'file')
          expect(await readFile(reportPath, 'utf8')).toBe('keep existing report');
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    },
  );

  it('creates a complete report at a fresh path', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'trialkit-metric-cli-'));
    try {
      const modulePath = await writeFakeModel(directory);
      const source = await readFile(modulePath, 'utf8');
      await writeFile(
        modulePath,
        `${source}\nObject.assign(settings, { text: 'fictional \\u{1d11e}', count: 2, flag: false, bad: null, '\\u{1d11e}': 'named' });\n`,
      );
      const result = runCalibration(directory, modulePath);
      expect(result.error).toBeUndefined();
      expect(result.status, result.stderr).toBe(0);
      const report = JSON.parse(await readFile(join(directory, 'report.json'), 'utf8'));
      expect(report.complete).toBe(true);
      expect(report.settings).toEqual({
        text: 'fictional \u{1d11e}',
        count: 2,
        flag: false,
        bad: null,
        '\u{1d11e}': 'named',
      });
      expect(report.reports).toHaveLength(28);
      const coverage = report.reports.find(
        (item: { id: string }) => item.id === 'conversation-tool-use',
      ).coverage;
      expect(coverage).toMatchObject({ expected: 6, scored: 6 });
      expect(coverage.targets).toHaveLength(6);
      expect(coverage.targets[0]).toMatchObject({
        parentCaseId: 'conversation-tool-use-01',
        turnId: 'a3',
        caseId: 'conversation-tool-use-01::a3',
        verdict: true,
      });
      expect(
        (await readFile(join(directory, 'calls.txt'), 'utf8')).split('\n').filter(Boolean),
      ).toHaveLength(168);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('loads settings before reservation and reserves before model calls', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'trialkit-metric-cli-'));
    try {
      const modulePath = await writeFakeModel(directory, 'reserved');
      const result = runCalibration(directory, modulePath);
      expect(result.error).toBeUndefined();
      expect(result.status, result.stderr).toBe(0);
      const report = JSON.parse(await readFile(join(directory, 'report.json'), 'utf8'));
      expect(report.complete).toBe(true);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('keeps a saved incomplete report when the fake model gives unreadable replies', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'trialkit-metric-cli-'));
    try {
      const modulePath = await writeFakeModel(directory, 'unreadable');
      const result = runCalibration(directory, modulePath);
      expect(result.error).toBeUndefined();
      expect(result.status).not.toBe(0);
      const report = JSON.parse(await readFile(join(directory, 'report.json'), 'utf8'));
      expect(report.error).toContain('Calibration is incomplete');
      expect(report.completed).toHaveLength(28);
      const frozen = JSON.parse(await readFile(join(directory, 'freeze.json'), 'utf8'));
      expect(report).toMatchObject({ ...frozen, split: 'development' });
      expect(report.model).toBe('fake:cli');
      expect(report.settings).toEqual({ temperature: 0.2, providerSetting: 'fictional' });
      expect(report.recipes).toHaveLength(28);
      const applications: Record<string, string> = {
        'conversation-turn-faithfulness': 'rag-faithfulness',
        'conversation-turn-context-ranking': 'rag-context-ranking',
        'conversation-turn-reference-coverage': 'rag-reference-coverage',
        'conversation-turn-context-relevance': 'rag-context-relevance',
        'conversation-tool-use': 'agent-tool-appropriateness',
      };
      for (const recipe of report.recipes) {
        expect(recipe).toMatchObject({
          template: `${applications[recipe.id] ?? recipe.id}@1`,
          templateHash: expect.stringMatching(/^sha256:[a-f0-9]{64}$/),
          promptHash: expect.stringMatching(/^sha256:[a-f0-9]{64}$/),
          fixtureRevision: '1',
          fixtureHash: expect.stringMatching(/^sha256:[a-f0-9]{64}$/),
        });
      }
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it.each(['module', 'freeze'])('handles a %s error without model calls', async (stage) => {
    const directory = await mkdtemp(join(tmpdir(), 'trialkit-metric-cli-'));
    try {
      const modulePath = await writeFakeModel(directory);
      if (stage === 'module') await writeFile(modulePath, 'throw new Error("fake module failed");');
      else await writeFile(join(directory, 'freeze.json'), '{}');
      const result = runCalibration(directory, modulePath);
      expect(result.error).toBeUndefined();
      expect(result.status).not.toBe(0);
      if (stage === 'module') {
        expect(result.stderr).toContain('fake module failed');
        expect(existsSync(join(directory, 'report.json'))).toBe(false);
      } else {
        const record = JSON.parse(await readFile(join(directory, 'report.json'), 'utf8'));
        expect(record.error).toContain('Error: Frozen model');
        expect(record.completed).toEqual([]);
      }
      expect(existsSync(join(directory, 'calls.txt'))).toBe(false);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it.each([
    { name: 'bigint', expression: '1n', value: 1n },
    { name: 'set', expression: 'new Set([1])', value: new Set([1]) },
    { name: 'bytes', expression: 'new Uint8Array([1, 2])', value: new Uint8Array([1, 2]) },
    { name: 'nested bigint', expression: '({ nested: 1n })', value: { nested: 1n } },
    { name: 'undefined', expression: 'undefined', value: undefined },
    { name: 'function', expression: '() => 1', value: () => 1 },
    { name: 'symbol', expression: 'Symbol("setting")', value: Symbol('setting') },
    {
      name: 'toJSON value',
      expression: '({ toJSON() { return []; } })',
      value: {
        toJSON() {
          return [];
        },
      },
    },
    { name: 'nested object', expression: '({ enabled: true })', value: { enabled: true } },
    { name: 'NaN', expression: 'NaN', value: Number.NaN },
    { name: 'lone high surrogate', expression: "'\\ud800'", value: '\ud800' },
    { name: 'lone low surrogate', expression: "'\\udfff'", value: '\udfff' },
  ])('refuses invalid flat settings before reservation or calls: $name', async (row) => {
    const directory = await mkdtemp(join(tmpdir(), 'trialkit-metric-cli-'));
    try {
      const modulePath = await writeFakeModel(directory);
      const source = await readFile(modulePath, 'utf8');
      await writeFile(modulePath, `${source}\nsettings.providerSetting = ${row.expression};\n`);
      const result = runCalibration(directory, modulePath);
      expect(result.error).toBeUndefined();
      expect(result.status).not.toBe(0);
      expect(existsSync(join(directory, 'report.json'))).toBe(false);
      expect(existsSync(join(directory, 'freeze.json'))).toBe(false);
      expect(existsSync(join(directory, 'calls.txt'))).toBe(false);
      expect(result.stderr).toContain(
        'settings.providerSetting must be a well-formed string, finite number, boolean or null',
      );
      if (typeof row.value === 'function') expect(result.stderr).toContain('got () =>');
      else expect(result.stderr).toContain(`got ${describeValue(row.value)}`);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('refuses a settings toJSON hook instead of converting the top object to an array', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'trialkit-metric-cli-'));
    try {
      const modulePath = await writeFakeModel(directory);
      const source = await readFile(modulePath, 'utf8');
      await writeFile(modulePath, `${source}\nsettings.toJSON = () => [];\n`);
      const result = runCalibration(directory, modulePath);
      expect(result.error).toBeUndefined();
      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain('settings');
      expect(existsSync(join(directory, 'report.json'))).toBe(false);
      expect(existsSync(join(directory, 'freeze.json'))).toBe(false);
      expect(existsSync(join(directory, 'calls.txt'))).toBe(false);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it.each([
    {
      name: 'symbol key',
      statement: "settings[Symbol('hidden')] = 'hidden';",
      message: 'settings keys must be well-formed strings, got Symbol(hidden)',
    },
    {
      name: 'lone high surrogate key',
      statement: "settings['\\ud800'] = 'hidden';",
      message: 'settings keys must be well-formed strings, got "\\ud800"',
    },
    {
      name: 'lone low surrogate key',
      statement: "settings['\\udfff'] = 'hidden';",
      message: 'settings keys must be well-formed strings, got "\\udfff"',
    },
    {
      name: 'non-enumerable scalar',
      statement: "Object.defineProperty(settings, 'hidden', { value: 1 });",
      message: 'settings.hidden must be enumerable',
    },
    {
      name: 'non-enumerable toJSON',
      statement: "Object.defineProperty(settings, 'toJSON', { value: () => [] });",
      message: 'settings.toJSON must be enumerable',
    },
  ])('refuses a $name before reservation or calls', async (row) => {
    const directory = await mkdtemp(join(tmpdir(), 'trialkit-metric-cli-'));
    try {
      const modulePath = await writeFakeModel(directory);
      const source = await readFile(modulePath, 'utf8');
      await writeFile(modulePath, `${source}\n${row.statement}\n`);
      const result = runCalibration(directory, modulePath);
      expect(result.error).toBeUndefined();
      expect(result.status).not.toBe(0);
      expect(existsSync(join(directory, 'report.json'))).toBe(false);
      expect(existsSync(join(directory, 'freeze.json'))).toBe(false);
      expect(existsSync(join(directory, 'calls.txt'))).toBe(false);
      expect(result.stderr).toContain(row.message);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('saves finished recipe reports when the fake model fails before a later recipe', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'trialkit-metric-cli-'));
    try {
      const modulePath = await writeFakeModel(directory, 'later-error');
      const result = runCalibration(directory, modulePath);
      expect(result.error).toBeUndefined();
      expect(result.status).not.toBe(0);
      const record = JSON.parse(await readFile(join(directory, 'report.json'), 'utf8'));
      expect(record.error).toBe('Error: fake model later failure');
      expect(record.completed).toHaveLength(1);
      expect(record.completed[0].n).toBe(6);
      expect(
        (await readFile(join(directory, 'calls.txt'), 'utf8')).split('\n').filter(Boolean),
      ).toHaveLength(6);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('writes a failure record without reading a throwing error name getter', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'trialkit-metric-cli-'));
    try {
      const modulePath = await writeFakeModel(directory);
      await writeFile(
        modulePath,
        `
const failure = {
  message: 'original failure',
  get name() { throw new Error('error name must not be read'); },
};
export const settings = {};
export const model = {
  get id() { throw failure; },
  async generate() { throw new Error('model must not be called'); },
};
`,
      );
      const result = runCalibration(directory, modulePath);
      expect(result.error).toBeUndefined();
      expect(result.status).not.toBe(0);
      const record = JSON.parse(await readFile(join(directory, 'report.json'), 'utf8'));
      expect(record).toEqual({
        split: 'development',
        error: 'Error: original failure',
        completed: [],
      });
      expect(existsSync(join(directory, 'calls.txt'))).toBe(false);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('preserves a replacement report when the fake model replaces the reservation and fails', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'trialkit-metric-cli-'));
    try {
      const modulePath = await writeFakeModel(directory);
      await writeFile(
        modulePath,
        `
import { renameSync, writeFileSync } from 'node:fs';
const report = new URL('./report.json', import.meta.url);
export const settings = {};
export const model = {
  get id() {
    renameSync(report, new URL('./reserved-report.json', import.meta.url));
    writeFileSync(report, 'replacement report', { flag: 'wx' });
    throw new Error('fake model replacement failure');
  },
  async generate() { throw new Error('model must not be called'); },
};
`,
      );
      const result = runCalibration(directory, modulePath);
      expect(result.error).toBeUndefined();
      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain('fake model replacement failure');
      expect(await readFile(join(directory, 'report.json'), 'utf8')).toBe('replacement report');
      const failure = JSON.parse(await readFile(join(directory, 'reserved-report.json'), 'utf8'));
      expect(failure).toEqual({
        split: 'development',
        error: 'Error: fake model replacement failure',
        completed: [],
      });
      expect(existsSync(join(directory, 'calls.txt'))).toBe(false);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('refuses a dangling report symlink before model calls', async ({ skip }) => {
    const directory = await mkdtemp(join(tmpdir(), 'trialkit-metric-cli-'));
    try {
      const modulePath = await writeFakeModel(directory);
      const reportPath = join(directory, 'report.json');
      const targetPath = join(directory, 'missing-target.json');
      try {
        await symlink(targetPath, reportPath, 'file');
      } catch (error) {
        const { code } = error as NodeJS.ErrnoException;
        // Only OS permission or unsupported-filesystem errors can skip this regression.
        if (code && ['EPERM', 'EACCES', 'ENOSYS', 'ENOTSUP', 'EOPNOTSUPP'].includes(code))
          skip(`The OS refuses to create file symlinks: ${code}`);
        throw error;
      }
      const result = runCalibration(directory, modulePath);
      expect(result.error).toBeUndefined();
      expect(result.status).not.toBe(0);
      expect(existsSync(join(directory, 'calls.txt'))).toBe(false);
      expect((await lstat(reportPath)).isSymbolicLink()).toBe(true);
      expect(existsSync(targetPath)).toBe(false);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});
