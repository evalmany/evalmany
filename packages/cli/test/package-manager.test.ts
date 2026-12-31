import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runManager } from '../src/commands/package-manager.js';

describe.skipIf(process.platform !== 'win32')('Windows package manager shims', () => {
  let dir: string;
  let received: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'evalmany-manager-'));
    received = join(dir, 'argv.json');
    vi.stubEnv('PATH', dir);
    vi.stubEnv('EVALMANY_TEST_NODE', process.execPath);
    vi.stubEnv('EVALMANY_TEST_SEGMENT', 'other-folder');
    writeFileSync(join(dir, 'npm.cmd'), '@echo off\r\n"%EVALMANY_TEST_NODE%" probe.cjs %*\r\n');
    writeFileSync(
      join(dir, 'probe.cjs'),
      "require('node:fs').writeFileSync('argv.json', JSON.stringify(process.argv.slice(2)));\n",
    );
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
  });

  it('forwards a replay report path with literal percent signs', () => {
    const args = [
      'run',
      'eval',
      '--',
      '--reporter=json',
      `--outputFile=${join(dir, '%EVALMANY_TEST_SEGMENT% & results', 'replay.json')}`,
    ];
    expect(runManager('npm', args, dir).status).toBe(0);
    expect(JSON.parse(readFileSync(received, 'utf8'))).toEqual(args);
  });

  it.each(['"', '\r', '\n', '\0'])(
    'rejects a Windows argument containing %j before launch',
    (char) => {
      expect(() => runManager('npm', [`report${char}`], dir)).toThrow(
        /Windows.*quote.*CR.*LF.*NUL/,
      );
      expect(existsSync(received)).toBe(false);
    },
  );
});
