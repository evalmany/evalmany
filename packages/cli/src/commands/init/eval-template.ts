import { BRAND } from './branding.js';
import type { Model, Runner, Syntax } from './options.js';

interface TemplateOptions {
  runner: Runner;
  model: Model;
  replay: boolean;
  syntax: Syntax;
  moduleType: unknown;
}

function importRank(name: string): string {
  if (name.startsWith('node:')) return `0${name}`;
  if (name.startsWith('@')) return `1${name}`;
  return `2${name}`;
}

function compareImports(first: [string, string], second: [string, string]): number {
  const a = importRank(first[1]);
  const b = importRank(second[1]);
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

function imports(options: TemplateOptions): string {
  const { runner, model, replay, syntax, moduleType } = options;
  const commonjs =
    syntax === 'cjs' ||
    syntax === 'cts' ||
    ((syntax === 'js' || syntax === 'ts') && moduleType !== 'module' && runner !== 'vitest');
  const lines: [string, string][] = [[`{ describeEval }`, `@${BRAND}/${runner}`]];
  const records = model !== 'fake' && replay;
  const testNames = records ? '{ afterAll, expect }' : '{ expect }';
  if (runner === 'node-test') {
    lines.push(['assert', 'node:assert/strict']);
  } else {
    lines.push([testNames, runner === 'vitest' ? 'vitest' : '@jest/globals']);
  }
  if (records && runner === 'node-test') lines.push(['{ after }', 'node:test']);
  if (model === 'openai') lines.push(['OpenAI', 'openai']);
  if (model === 'ai-sdk') {
    lines.push(['{ createGateway }', 'ai']);
    lines.push(['{ aiSdkModel }', `@${BRAND}/judge/ai-sdk`]);
  }
  if (records) {
    lines.push(['{ existsSync }', 'node:fs']);
    lines.push(['{ recordingFetch, replayFetch }', `@${BRAND}/replay`]);
    lines.push(['{ readCassette, writeCassette }', `@${BRAND}/replay/node`]);
  }
  if (!commonjs) lines.sort(compareImports);
  return lines
    .map(([names, name]) => {
      if (!commonjs) return `import ${names} from '${name}';`;
      const type =
        syntax === 'cts' || syntax === 'ts'
          ? `: typeof import('${name}')${names === 'OpenAI' ? '.default' : ''}`
          : '';
      return `const ${names}${type} = require('${name}');`;
    })
    .join('\n');
}

function fake(typed: boolean): string {
  const parameter = typed ? 'ticket: string, signal: AbortSignal' : 'ticket, signal';
  return `// Replace this fake with the function that your app evaluates.\nconst replies = ['billing', 'billing', 'billing'];\nlet next = 0;\nfunction classify(${parameter}) {\n  void ticket;\n  void signal;\n  return replies[next++ % replies.length] ?? 'billing';\n}`;
}

function liveClient(model: Model, replay: boolean, typed: boolean, runner: Runner): string {
  const key = model === 'ai-sdk' ? 'AI_GATEWAY_API_KEY' : 'OPENROUTER_API_KEY';
  const setup = replay
    ? `const CASSETTE = 'evals/cassette.json';
const record = process.env.TRIALKIT_RECORD === '1';
if (!(record || existsSync(CASSETTE))) {
  throw new Error(
    \`\${CASSETTE} is missing: run with TRIALKIT_RECORD=1 and ${key} to record it.\`,
  );
}
const cassette = existsSync(CASSETTE) ? readCassette(CASSETTE) : [];
const recorder = record
  ? recordingFetch(fetch, cassette, { mode: 'auto', save: () => writeCassette(CASSETTE, cassette) })
  : undefined;
if (recorder) ${runner === 'node-test' ? 'after' : 'afterAll'}(recorder.close);
const modelFetch =
  recorder ?? replayFetch(cassette, { hint: 'Run with TRIALKIT_RECORD=1 to record it.' });
const apiKey = record ? process.env.${key} : 'replay';`
    : `const record = true;
const modelFetch = fetch;
const apiKey = process.env.${key};`;
  const parameter = typed ? 'ticket: string, signal: AbortSignal' : 'ticket, signal';
  const call =
    model === 'openai'
      ? `// Change baseURL and MODEL to use another OpenAI-compatible provider.
const client = new OpenAI({ apiKey, baseURL: 'https://openrouter.ai/api/v1', fetch: modelFetch });
async function classify(${parameter}) {
  const prompt = \`Classify this ticket as billing, bug, or other. Return only the label: \${ticket}\`;
  const result = await client.chat.completions.create(
    { model: MODEL, messages: [{ role: 'user', content: prompt }] },
    { signal },
  );
  return result.choices[0]?.message.content?.trim() ?? '';
}`
      : `const gateway = createGateway({ apiKey, fetch: modelFetch });
const client = aiSdkModel({ model: gateway(MODEL) });
async function classify(${parameter}) {
  const prompt = \`Classify this ticket as billing, bug, or other. Return only the label: \${ticket}\`;
  const result = await client.generate({ messages: [{ role: 'user', content: prompt }] }, signal);
  return result.text.trim();
}`;
  const modelName = model === 'ai-sdk' ? 'openai/gpt-4.1-mini' : 'z-ai/glm-5.3-flash';
  return `const MODEL = '${modelName}';\n${setup}\nif (!apiKey) throw new Error('A recording or live run needs ${key}.');\n${call}`;
}

export function evalTemplate(options: TemplateOptions): string {
  const typed = ['ts', 'mts', 'cts'].includes(options.syntax);
  const task =
    options.model === 'fake'
      ? fake(typed)
      : liveClient(options.model, options.replay, typed, options.runner);
  const provider = options.model === 'ai-sdk' ? 'gateway' : 'openrouter';
  const modelLabel =
    options.model === 'fake'
      ? "'fake:example'"
      : `\`\${record ? '' : 'replay:'}${provider}:\${MODEL}\``;
  const assertion =
    options.runner === 'node-test'
      ? "assert.equal(await run('I was charged twice.'), 'billing');"
      : "expect(await run('I was charged twice.')).toBe('billing');";
  const input = typed ? 'ticket: string' : 'ticket';
  return `${imports(options)}\n\n${task}\n\ndescribeEval(\n  'example',\n  {\n    task: (${input}, { signal }) => classify(ticket, signal),\n    trials: 3,\n    verdict: 'majority',\n    earlyStop: false,\n    labels: { model: ${modelLabel} },\n  },\n  (it) => {\n    it('double-charge', { tags: ['regression'] }, async ({ run }) => {\n      ${assertion}\n    });\n  },\n);\n`;
}
