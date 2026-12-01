import { linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { main } from '../src/cli.js';

const root = new URL('../../../spec/fixtures/cli/', import.meta.url);
const aliases = JSON.parse(readFileSync(new URL('output-aliases.json', root), 'utf8')) as string[];
const folders: string[] = [];
afterEach(() => {
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});

it.each(['report', 'compare'])(
  'preserves %s source bytes through every output alias',
  async (command) => {
    for (const alias of aliases) {
      const folder = mkdtempSync(join(tmpdir(), 'trialkit-output-safety-'));
      folders.push(folder);
      const source = join(folder, 'history.jsonl');
      const bytes = readFileSync(new URL('replay-reports/passed.jsonl', root));
      writeFileSync(source, bytes);
      const head = join(folder, 'head.txt');
      writeFileSync(head, bytes.toString('utf8').replaceAll('"recorded"', '"head"'));
      mkdirSync(join(folder, 'child'));
      let output = source;
      if (alias === 'second-spelling') output = `${folder}/child/../history.jsonl`;
      if (alias === 'hard-link') {
        output = join(folder, 'alias.html');
        linkSync(source, output);
      }
      const input = alias === 'directory-input' ? folder : source;
      let stderr = '';
      const code = await main(
        [
          command,
          input,
          ...(command === 'compare' ? [head] : []),
          '--format',
          'json',
          '--out',
          output,
        ],
        {
          stdout: () => {},
          stderr: (text) => {
            stderr += text;
          },
        },
      );
      expect(code, `${alias}: ${stderr}`).toBe(2);
      expect(stderr).toContain('--out');
      expect(readFileSync(source)).toEqual(bytes);
    }
  },
);

it('allows a separate HTML report inside the input directory', async () => {
  const folder = mkdtempSync(join(tmpdir(), 'trialkit-output-safety-'));
  folders.push(folder);
  writeFileSync(
    join(folder, 'history.jsonl'),
    readFileSync(new URL('replay-reports/passed.jsonl', root)),
  );
  const output = join(folder, 'report.html');
  expect(
    await main(['report', folder, '--out', output], { stdout: () => {}, stderr: () => {} }),
  ).toBe(0);
  expect(readFileSync(output, 'utf8').toLowerCase()).toContain('<!doctype html>');
});
