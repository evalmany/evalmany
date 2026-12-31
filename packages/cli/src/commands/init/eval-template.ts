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

export function usesCommonJs(runner: Runner, syntax: Syntax, moduleType: unknown): boolean {
  return (
    syntax === 'cjs' ||
    syntax === 'cts' ||
    ((syntax === 'js' || syntax === 'ts') && moduleType !== 'module' && runner !== 'vitest')
  );
}

function imports(options: TemplateOptions): string {
  const { runner, model, replay, syntax, moduleType } = options;
  const commonjs = usesCommonJs(runner, syntax, moduleType);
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

const keys = { openai: 'OPENROUTER_API_KEY', 'ai-sdk': 'AI_GATEWAY_API_KEY' };

export function costNotice(model: keyof typeof keys, replay: boolean): string {
  if (!replay) return 'Every run calls the provider and can cost money.';
  return `Replay is offline. With ${keys[model]}, EVALMANY_RECORD=auto adds missing replies (paid misses); EVALMANY_RECORD=1 refreshes requests in this run (every call can cost money on every run).`;
}

function liveClient(
  model: keyof typeof keys,
  replay: boolean,
  typed: boolean,
  runner: Runner,
): string {
  const key = keys[model];
  const setup = replay
    ? `const CASSETTE = 'evals/cassette.json';
const setting = process.env.EVALMANY_RECORD;
const recording = setting === '1' ? 'record' : 'replay';
const mode = setting === 'auto' ? 'auto' : recording;
const prefix = mode === 'record' ? '' : \`\${mode}:\`;
const hint =
  'Set ${key} and use EVALMANY_RECORD=auto for gaps or EVALMANY_RECORD=1 for a refresh. Real calls can cost money.';
const exists = existsSync(CASSETTE);
if (mode === 'replay' && !exists) throw new Error(\`\${CASSETTE} is missing. \${hint}\`);
const cassette = exists ? readCassette(CASSETTE) : [];
const recorder =
  mode === 'replay'
    ? undefined
    : recordingFetch(fetch, cassette, { mode, save: () => writeCassette(CASSETTE, cassette) });
if (recorder) ${runner === 'node-test' ? 'after' : 'afterAll'}(recorder.close);
const modelFetch = recorder ?? replayFetch(cassette, { hint });
const apiKey = mode === 'replay' ? 'replay' : process.env.${key};`
    : `const prefix = '';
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
  return `const MODEL = '${modelName}';\n// ${costNotice(model, replay)}\n${setup}\nif (!apiKey) throw new Error('A recording or live run needs ${key}.');\n${call}`;
}

export function evalTemplate(options: TemplateOptions): string {
  const typed = ['ts', 'mts', 'cts'].includes(options.syntax);
  const task =
    options.model === 'fake'
      ? fake(typed)
      : liveClient(options.model, options.replay, typed, options.runner);
  const provider = options.model === 'ai-sdk' ? 'gateway' : 'openrouter';
  const modelLabel =
    options.model === 'fake' ? "'fake:example'" : `\`\${prefix}${provider}:\${MODEL}\``;
  const assertion =
    options.runner === 'node-test'
      ? "assert.equal(await run('I was charged twice.'), 'billing');"
      : "expect(await run('I was charged twice.')).toBe('billing');";
  const input = typed ? 'ticket: string' : 'ticket';
  return `${imports(options)}\n\n${task}\n\ndescribeEval(\n  'example',\n  {\n    task: (${input}, { signal }) => classify(ticket, signal),\n    trials: 3,\n    verdict: 'majority',\n    earlyStop: false,\n    labels: { model: ${modelLabel} },\n  },\n  (it) => {\n    it('routes-billing', { tags: ['regression'] }, async ({ run }) => {\n      ${assertion}\n    });\n  },\n);\n`;
}
