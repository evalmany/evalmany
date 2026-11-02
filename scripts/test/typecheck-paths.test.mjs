import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { missingPaths } from '../typecheck-paths.mjs';

const roots = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

/** A repository with one package that imports `imports` and maps `paths`. */
function repo({ imports, paths, name = '@trialkit/thing' }) {
  const root = mkdtempSync(join(tmpdir(), 'typecheck-paths-'));
  roots.push(root);
  const dir = join(root, 'packages', 'thing');
  mkdirSync(join(dir, 'src'), { recursive: true });
  mkdirSync(join(root, 'examples'));
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name }));
  const config = `{\n  // a comment, as tsconfig files may have\n  "compilerOptions": { "paths": ${JSON.stringify(paths)} }\n}\n`;
  writeFileSync(join(dir, 'tsconfig.json'), config);
  const source = imports.map((id, i) => `import { a${i} } from '${id}';`).join('\n');
  writeFileSync(join(dir, 'src', 'index.ts'), source);
  return root;
}

describe('typecheck paths', () => {
  it('names each imported workspace module that has no path', () => {
    const root = repo({
      imports: ['@trialkit/core', '@trialkit/core/util'],
      paths: { '@trialkit/core': ['../core/src/index.ts'] },
    });
    expect(missingPaths(root)).toEqual([
      'packages/thing/tsconfig.json: no path for @trialkit/core/util',
    ]);
  });

  it('passes when every import is mapped, and ignores the package itself', () => {
    const root = repo({
      imports: ['@trialkit/core/util', '@trialkit/thing/node'],
      paths: { '@trialkit/core/util': ['../core/src/util.ts'] },
    });
    expect(missingPaths(root)).toEqual([]);
  });

  it('reads no file under node_modules or dist', () => {
    const root = repo({ imports: [], paths: {} });
    for (const skipped of ['node_modules', 'dist']) {
      const dir = join(root, 'packages', 'thing', skipped);
      mkdirSync(dir);
      writeFileSync(join(dir, 'x.ts'), "import { a } from '@trialkit/core';");
    }
    expect(missingPaths(root)).toEqual([]);
  });
});
