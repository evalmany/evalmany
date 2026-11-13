import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const corpus = new URL('../../../spec/fixtures/read-case-files/', import.meta.url);

describe('case-file bytes and module-relative parser lookup', () => {
  it('keeps real CRLF and lone CR fixture bytes across checkout', () => {
    for (const name of ['crlf.yaml', 'toml-crlf.toml']) {
      const text = readFileSync(new URL(name, corpus), 'utf8');
      expect(text).toContain('\r\n');
      expect(text.replaceAll('\r\n', '')).not.toMatch(/[\r\n]/);
    }
    const text = readFileSync(new URL('yaml-cr-only.yaml', corpus), 'utf8');
    expect(text).toContain('\r');
    expect(text).not.toContain('\n');
  });

  for (const format of ['esm', 'cjs']) {
    it(`loads installed peers from the built ${format} module with an empty cwd`, () => {
      const directory = mkdtempSync(join(tmpdir(), 'trialkit-parser-cwd-'));
      const yaml = new URL(`../dist/${format}/yaml.js`, import.meta.url).href;
      const toml = new URL(`../dist/${format}/toml.js`, import.meta.url).href;
      const script = `
        import nodeModule from 'node:module';
        import { join } from 'node:path';
        import { fileURLToPath } from 'node:url';
        const original = nodeModule.createRequire;
        nodeModule.createRequire = (base) => {
          if (base === join(process.cwd(), 'package.json')) throw new Error('parser resolved from cwd');
          return original(base);
        };
        nodeModule.syncBuiltinESMExports();
        // Dynamic import exercises the built module only after the resolution guard is installed.
        const { readYamlCases } = await import(${JSON.stringify(yaml)});
        const { readTomlCases } = await import(${JSON.stringify(toml)});
        console.log(JSON.stringify([
          readYamlCases(fileURLToPath(${JSON.stringify(new URL('crlf.yaml', corpus).href)})),
          readTomlCases(fileURLToPath(${JSON.stringify(new URL('toml-crlf.toml', corpus).href)}))
        ]));
      `;
      try {
        const scriptPath = join(directory, 'read.mjs');
        writeFileSync(scriptPath, script);
        const output = execFileSync(process.execPath, [scriptPath], {
          cwd: directory,
          encoding: 'utf8',
        });
        const rows = JSON.parse(output) as { input: string }[][];
        expect(rows.map((cases) => cases[0]?.input)).toEqual([
          'first line\nsecond line\n',
          'one\ntwo\n',
        ]);
      } finally {
        rmSync(directory, { recursive: true, force: true });
      }
    });
  }
});
