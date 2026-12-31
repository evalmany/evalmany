// The smallest repository that `generate` accepts, for the tests that change what it holds.
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

/** A repository of the smallest shape that `generate` accepts, whose checklist row cites `source`. */
export function smallRepository(root, source) {
  const page = (title) => `# ${title}\n\nA paragraph.\n\n## A part\n\nMore.\n`;
  const readme = [
    '# evalmany',
    '',
    '**Evals in your own tests.**',
    '',
    'The first paragraph.',
    '',
    '> Early alpha: names and formats can change.',
    '',
    '```sh',
    'npm install evalmany',
    '```',
    '',
    '```ts',
    '// example.test.ts',
    'run();',
    '```',
    '',
    '```sh',
    'npx vitest run evals',
    '```',
    '',
    '```text',
    'output',
    '```',
    '',
    '## Why evalmany',
    '',
    '- **A reason.** Because.',
    '',
    '## Start here',
    '',
    '- [The guide](docs/guide.md)',
    '',
    '## Requirements and install',
    '',
    'What each runner needs.',
    '',
    '| Runner | Install | Run |',
    '| --- | --- | --- |',
    '| pytest | `pip install pytest-evalmany` | `python -m pytest` |',
    '',
    '## Packages',
    '',
    'Most projects need the core.',
    '',
    '| Package | Role |',
    '| --- | --- |',
    '| [`@evalmany/core`](packages/core/README.md) | The core. |',
    '',
  ].join('\n');
  const fact = (url) => ({
    value: 'A claim',
    source: url,
    retrieved: '2026-01-01',
    method: 'Read it',
    verified: true,
  });
  const row = {
    feature: 'First',
    status: 'parity',
    tool: fact('https://example.com/a'),
    evalmany: fact(source),
  };
  const comparison = {
    snapshot: '2026-01-01',
    notes: [],
    tools: [{ name: 'DeepEval', facts: { version: fact('https://example.com/deepeval') } }],
    checklistNotes: {},
    checklists: { DeepEval: { first: row } },
    features: {},
  };
  const files = {
    'README.md': readme,
    'docs/guide.md': page('Guide'),
    // The status legend of a comparison page links this heading.
    'docs/design.md': `${page('Design')}\n## 3. Goals and non-goals\n\nText.\n`,
    'docs/migrating.md': page('Migrating'),
    'docs/comparison.json': JSON.stringify(comparison),
    'CONTRIBUTING.md': page('Contributing'),
    'spec/README.md': [
      '# Shared contracts',
      '',
      'A paragraph.',
      '',
      '## Runs and values',
      '',
      '| Contract | What it fixes |',
      '| --- | --- |',
      '| [values.md](values.md) | Values |',
      '',
      '## Folders',
      '',
      '- `templates/`: [its README](templates/README.md) is a contract.',
      '',
    ].join('\n'),
    'spec/values.md': page('Values'),
    'spec/templates/README.md': page('Templates'),
    'spec/templates/a.v1.json': '{}\n',
    'examples/history/outcomes/README.md': page('Full PR comments'),
    'examples/metric-recipes/results/SUMMARY.md': page('How well do the judges agree with people?'),
    'packages/core/README.md': page('@evalmany/core'),
    'python/core/README.md': page('evalmany-core'),
    'examples/minimal/README.md': page('Example: minimal'),
  };
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, name)), { recursive: true });
    writeFileSync(join(root, name), text);
  }
}
