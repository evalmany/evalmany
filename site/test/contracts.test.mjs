import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { contractRoute, readContracts } from '../scripts/contracts.mjs';

/** The index of a small `spec/`. `extra` is added after the lists. */
const index = (extra = '') =>
  [
    '# Contracts',
    '',
    'A link in the lead-in, [values.md](values.md), is not in a table or a list.',
    '',
    '## Runs and values',
    '',
    '| Contract | What it fixes |',
    '| --- | --- |',
    '| [values.md](values.md) | Values |',
    '| [hashes.md](hashes.md#the-hash) | Hashes |',
    '| [values.md](values.md#again) | Listed twice in one table |',
    '',
    '## Replay',
    '',
    '| Contract | What it fixes |',
    '| --- | --- |',
    '| [replay.md](replay.md) | Replay |',
    '| [values.md](values.md) | Listed in an earlier section |',
    '',
    '## Folders',
    '',
    '- `templates/`: [its README](templates/README.md) is a contract, and [a file](templates/notes.md) is not.',
    '- `fixtures/`: [inputs](fixtures/), a folder with no README.',
    '',
    'A paragraph after a list: [replay.md](replay.md).',
    extra,
  ].join('\n');

const CONTRACTS = ['values.md', 'hashes.md', 'replay.md', 'templates/README.md'];

/** Runs `use` with a repository that has these files, and removes the repository. */
function withRepository(files, use) {
  const root = mkdtempSync(join(tmpdir(), 'evalmany-site-'));
  try {
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), text);
    }
    return use(root);
  } finally {
    rmSync(root, { recursive: true });
  }
}

const spec = (names, readme = index()) => ({
  'spec/README.md': readme,
  'spec/AGENTS.md': '# spec/\n',
  'spec/CLAUDE.md': '@AGENTS.md\n',
  'spec/templates/notes.md': '# Notes\n',
  'spec/fixtures/inputs.json': '{}\n',
  ...Object.fromEntries(names.map((name) => [`spec/${name}`, `# ${name}\n`])),
});

test('the groups are the sections of the index that list contracts, in link order', () => {
  withRepository(spec(CONTRACTS), (root) => {
    assert.deepEqual(readContracts(root), [
      { title: 'Runs and values', files: ['spec/values.md', 'spec/hashes.md'] },
      { title: 'Replay', files: ['spec/replay.md'] },
      { title: 'Folders', files: ['spec/templates/README.md'] },
    ]);
  });
});

test('the index may name a contract in any valid relative form, as the site resolves the link', () => {
  const readme = [
    '# Contracts',
    '',
    '## Forms',
    '',
    '| Contract | Form |',
    '| --- | --- |',
    '| [values](./values.md) | a dot segment |',
    '| [hashes](hashes.md#the-hash) | a heading |',
    '| [replay](../spec/replay.md) | a path through the parent |',
    '| [templates](./templates/) | a folder that has a README |',
    '| [other](other/./README.md#x) | a README, a dot segment and a heading |',
    '| [fixtures](fixtures/) | a folder with no README |',
    '| [guide](../docs/guide.md) | a file outside spec/ |',
    '',
  ].join('\n');
  withRepository(spec([...CONTRACTS, 'other/README.md'], readme), (root) => {
    assert.deepEqual(readContracts(root), [
      {
        title: 'Forms',
        files: [
          'spec/values.md',
          'spec/hashes.md',
          'spec/replay.md',
          'spec/templates/README.md',
          'spec/other/README.md',
        ],
      },
    ]);
  });
});

test('an index with no table or list lists no contract, and a folder without contracts agrees', () => {
  withRepository({ 'spec/README.md': '# Contracts\n\n## Folders\n\nA paragraph.\n' }, (root) => {
    assert.deepEqual(readContracts(root), []);
  });
});

test('a contract that the index does not list, and a listed file that is not a contract, fail together', () => {
  const readme = index(
    '\n## More\n\n| Contract | What it fixes |\n| --- | --- |\n| [gone.md](gone.md) | Gone |\n| [AGENTS.md](AGENTS.md) | Rules for agents |\n| [lost](lost/README.md) | A folder that is not there |\n',
  );
  const files = spec([...CONTRACTS, 'extra.md', 'other/README.md'], readme);
  withRepository(files, (root) => {
    assert.throws(
      () => readContracts(root),
      (error) => {
        assert.deepEqual(error.message.split('\n'), [
          'spec/README.md and the contracts of spec/ disagree:',
          '  spec/extra.md is in no table or list of spec/README.md',
          '  spec/other/README.md is in no table or list of spec/README.md',
          '  spec/README.md lists spec/gone.md, which is not a contract file',
          '  spec/README.md lists spec/AGENTS.md, which is not a contract file',
          '  spec/README.md lists spec/lost/README.md, which is not a contract file',
        ]);
        return true;
      },
    );
  });
});

test('a contract file is a page of its own, and the README of a folder is the page of the folder', () => {
  assert.equal(contractRoute('spec/values.md'), 'spec/values');
  assert.equal(contractRoute('spec/judge-templates/README.md'), 'spec/judge-templates');
});
