import { expect, it } from 'vitest';
import { publishedPackages } from '../published-packages.mjs';
import { scratchFolders, writeFiles } from './helpers.mjs';

const scratch = scratchFolders();

it('skips a private package, so that nothing packs, installs or lists it', () => {
  const root = scratch('published-packages-');
  writeFiles(root, {
    'packages/a/package.json': JSON.stringify({ name: 'a' }),
    'packages/b/package.json': JSON.stringify({ name: 'b', private: true }),
    'packages/c/package.json': JSON.stringify({ name: 'c', private: false }),
  });

  expect(publishedPackages(root).map(({ pkg }) => pkg.name)).toEqual(['a', 'c']);
});
