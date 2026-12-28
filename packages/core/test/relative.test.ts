import { mkdir, symlink, writeFile } from 'node:fs/promises';
import { join, relative as lexicalRelative, parse } from 'node:path';
import { expect, it } from 'vitest';
import { relative } from '../src/node/internal.js';
import { tempDir } from './helpers.js';

const drive = parse(process.cwd()).root;

it.each([
  ['ordinary', 'project', 'project/evals/run.test.ts'],
  ['sibling', 'project', 'other/run.jsonl'],
  ['UNC', String.raw`\\server\share\folder`, String.raw`\\server\share\other\run.jsonl`],
  ['other drive', 'C:\\project', 'D:\\history\\run.jsonl'],
  ['missing alias', 'project', 'missing~1/file.jsonl'],
  ['drive-relative', 'C:project', 'C:other\\file.jsonl'],
  ['cancelled alias', join(drive, 'work'), `${drive}other/short~1/../file.jsonl`],
  ['cancelled alias in base', `${drive}work/~1/../folder`, join(drive, 'other')],
])('preserves the lexical relative path: %s', (_, from, to) => {
  expect(relative(from, to)).toBe(lexicalRelative(from, to));
});

it('keeps literal tilde names and the spelling of the link that contains them', async () => {
  const root = await tempDir('evalmany-relative-');
  const target = join(root, 'target');
  await mkdir(target);
  await writeFile(join(target, 'notes~1.txt'), 'notes');
  const from = join(root, 'other');
  for (const folder of ['link~name', 'link~1']) {
    const link = join(root, folder);
    await symlink(target, link, 'junction');
    for (const name of ['notes~1.txt', 'notes.txt']) {
      const file = join(link, name);
      expect(relative(from, file)).toBe(lexicalRelative(from, file));
    }
  }
});
