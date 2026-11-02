import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { dataFiles, findLocalPath, localPathProblems } from '../local-paths.mjs';

describe('findLocalPath', () => {
  it.each([
    ['a drive path with slashes', '"at task (E:/git repos/evalkit/a.ts:1:2)"', 'E:/git repos'],
    ['a drive path with a lower case letter', '"c:/work/app/a.ts"', 'c:/work'],
    [
      'a drive path that JSON writes with escaped backslashes',
      String.raw`{"cwd":"C:\\Users\\ada\\app"}`,
      String.raw`C:\\Users`,
    ],
    ['a file URL', '"at async file:///srv/app/a.js:1:2"', 'file:///srv'],
    ['a Linux home folder', '"at fn (/home/ada/app/a.js:1:2)"', '/home/ada'],
    ['a macOS home folder', '"cwd": "/Users/ada/app"', '/Users/ada'],
    ['a home folder after a space', 'in /home/runner/work', '/home/runner'],
  ])('finds %s', (_name, text, from) => {
    expect(findLocalPath(text)?.text.startsWith(from)).toBe(true);
  });

  it.each([
    ['an https URL', '{"url":"https://openrouter.ai/api/v1/chat/completions"}'],
    ['an http URL', '"http://localhost:8787/v1"'],
    [
      'a new line after a colon, which JSON writes as a backslash and an n',
      String.raw`{"input":"Invoice in EUR, 1 to 30 June:\n- Team plan"}`,
    ],
    ['a time', '{"time":"2026-11-02T04:41:05.728Z"}'],
    ['a colon after a word', '"reason":"expected: a, got: b"'],
    ['a home folder in a URL', '"https://example.com/home/ada", "https://example.com/Users/ada"'],
    ['a home folder in a longer path', '"docs/home/ada", "~/Users/ada", "../home/ada"'],
    ['a relative frame', '"at task (evals/support.eval.ts:10:15)"'],
    ['the words home and users', '"Go home. Users like it."'],
  ])('ignores %s', (_name, text) => {
    expect(findLocalPath(text)).toBeUndefined();
  });

  it('gives the line of the first match and the rest of that line', () => {
    const text = [
      '{"a":1}',
      '{"b":"https://x.test"}',
      '{"stack":"at C:\\\\w\\\\a.js"}',
      '/Users/x/',
    ].join('\n');
    expect(findLocalPath(text)).toEqual({ line: 3, text: 'C:\\\\w\\\\a.js"}' });
  });
});

/** A folder for a test, removed after it. */
function scratch() {
  const folders = [];
  afterEach(() => {
    for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
  });
  return (prefix) => {
    const folder = mkdtempSync(join(tmpdir(), prefix));
    folders.push(folder);
    return folder;
  };
}

describe('localPathProblems', () => {
  const folder = scratch();

  it('names each file that holds a local path, with the line, and no other file', () => {
    const root = folder('local-paths-');
    writeFileSync(join(root, 'clean.json'), '{"url":"https://example.com/home/"}\n');
    writeFileSync(join(root, 'stack.jsonl'), '{"a":1}\n{"stack":"at /home/ada/a.js:1:2"}\n');
    writeFileSync(join(root, 'drive.json'), '{\n  "cwd": "E:/git repos/x"\n}\n');
    expect(localPathProblems(['clean.json', 'stack.jsonl', 'drive.json'], root)).toEqual([
      'stack.jsonl:2: a local path: /home/ada/a.js:1:2"}',
      'drive.json:2: a local path: E:/git repos/x"',
    ]);
  });
});

describe('dataFiles', () => {
  const folder = scratch();

  function write(root, file, text = '{}\n') {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), text);
  }

  it('lists the tracked and the new JSON and JSON Lines files of examples/ and spec/ only', () => {
    const root = folder('data-files-');
    execFileSync('git', ['init', '--quiet'], { cwd: root });
    write(root, '.gitignore', 'ignored.json\n');
    write(root, 'spec/kept.json');
    write(root, 'spec/gone.json');
    write(root, 'spec/notes.md');
    write(root, 'packages/outside.json');
    execFileSync('git', ['add', '.'], { cwd: root });
    rmSync(join(root, 'spec/gone.json'));
    write(root, 'examples/new/history.jsonl');
    write(root, 'examples/new/ignored.json');
    expect(dataFiles(root).sort()).toEqual(['examples/new/history.jsonl', 'spec/kept.json']);
  });

  it('throws when Git lists no such file, so that a check never passes on nothing', () => {
    const root = folder('data-files-');
    execFileSync('git', ['init', '--quiet'], { cwd: root });
    expect(() => dataFiles(root)).toThrow(/lists no JSON file/);
  });
});
