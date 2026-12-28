import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import * as fs from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, expect, it, vi } from 'vitest';
import { inCi } from '../child-process.mjs';
import { runConsumer } from '../install-test.mjs';
import { withVerificationScratch } from '../verify-packages.mjs';

vi.mock('node:fs', async (original) => {
  const actual = await original();
  return { ...actual, mkdtempSync: vi.fn(actual.mkdtempSync), rmSync: vi.fn(actual.rmSync) };
});

const actualFs = await vi.importActual('node:fs');
const root = join(import.meta.dirname, '../..');
const python = join(root, '.venv/Scripts/python.exe');
const folders = new Set();

vi.mocked(fs.mkdtempSync).mockImplementation((prefix) => {
  const folder = actualFs.mkdtempSync(prefix);
  folders.add(folder);
  return folder;
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.mocked(fs.rmSync).mockReset().mockImplementation(actualFs.rmSync);
  vi.mocked(fs.mkdtempSync)
    .mockReset()
    .mockImplementation((prefix) => {
      const folder = actualFs.mkdtempSync(prefix);
      folders.add(folder);
      return folder;
    });
  for (const folder of folders) {
    actualFs.rmSync(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
  folders.clear();
});

it('removes the verifier scratch folder with busy-file retry options', async () => {
  vi.stubEnv('VERIFY_SCRATCH_ROOT', undefined);
  let scratch;
  expect(
    await withVerificationScratch(async (folder) => {
      scratch = folder;
      expect(dirname(folder)).toBe(actualFs.realpathSync.native(tmpdir()));
      fs.writeFileSync(join(folder, 'result'), 'complete');
      return 'verified';
    }),
  ).toBe('verified');
  expect(fs.existsSync(scratch)).toBe(false);
  expect(fs.rmSync).toHaveBeenCalledWith(scratch, {
    recursive: true,
    force: true,
    maxRetries: 5,
    retryDelay: 100,
  });
});

it('uses the configured scratch base without removing it', async () => {
  const base = actualFs.realpathSync.native(
    actualFs.mkdtempSync(join(tmpdir(), 'evalmany-scratch-base-')),
  );
  folders.add(base);
  vi.stubEnv('VERIFY_SCRATCH_ROOT', base);
  const scratch = await withVerificationScratch((folder) => folder);
  expect(dirname(scratch)).toBe(base);
  expect(fs.existsSync(scratch)).toBe(false);
  expect(fs.existsSync(base)).toBe(true);
});

it.each(['EBUSY', 'ENOTEMPTY'])(
  'retains the scratch path and original %s cleanup error',
  async (code) => {
    const failure = Object.assign(new Error('file remains busy'), { code });
    vi.mocked(fs.rmSync).mockImplementationOnce(() => {
      throw failure;
    });
    let scratch;
    const result = withVerificationScratch(async (folder) => {
      scratch = folder;
    });
    await expect(result).rejects.toMatchObject({
      message: `could not remove verification scratch folder ${scratch}`,
      cause: failure,
    });
    expect(fs.existsSync(scratch)).toBe(true);
  },
);

it.skipIf(process.platform !== 'win32')(
  'retries removal until a held Windows file becomes available',
  async () => {
    let holder;
    let exited;
    let scratch;
    try {
      await withVerificationScratch(async (folder) => {
        scratch = folder;
        const file = join(folder, 'held.txt');
        fs.writeFileSync(file, 'held');
        holder = spawn(
          python,
          [
            '-c',
            `import ctypes, sys, time
from ctypes import wintypes
kernel = ctypes.WinDLL('kernel32', use_last_error=True)
create = kernel.CreateFileW
create.argtypes = [wintypes.LPCWSTR, wintypes.DWORD, wintypes.DWORD, ctypes.c_void_p, wintypes.DWORD, wintypes.DWORD, ctypes.c_void_p]
create.restype = wintypes.HANDLE
close = kernel.CloseHandle
close.argtypes = [wintypes.HANDLE]
handle = create(sys.argv[1], 0x80000000, 0, None, 3, 0, None)
if handle == ctypes.c_void_p(-1).value:
    raise ctypes.WinError(ctypes.get_last_error())
print('held', flush=True)
sys.stdin.readline()
# A real timer releases the OS handle while Node's synchronous rm retries.
time.sleep(0.15)
close(handle)
`,
            file,
          ],
          { stdio: ['pipe', 'pipe', 'inherit'] },
        );
        exited = once(holder, 'exit');
        expect(String((await once(holder.stdout, 'data'))[0]).trim()).toBe('held');
        holder.stdin.end('release\n');
      });
      expect(fs.existsSync(scratch)).toBe(false);
      expect((await exited)[0]).toBe(0);
    } finally {
      if (holder && holder.exitCode === null) {
        holder.kill();
        await exited;
      }
    }
  },
);

function windowsShortPath(long) {
  return execFileSync(
    python,
    [
      '-c',
      `import ctypes, sys
from ctypes import wintypes
short = ctypes.WinDLL('kernel32', use_last_error=True).GetShortPathNameW
short.argtypes = [wintypes.LPCWSTR, wintypes.LPWSTR, wintypes.DWORD]
short.restype = wintypes.DWORD
size = short(sys.argv[1], None, 0)
if not size:
    raise ctypes.WinError(ctypes.get_last_error())
buffer = ctypes.create_unicode_buffer(size)
if not short(sys.argv[1], buffer, size):
    raise ctypes.WinError(ctypes.get_last_error())
sys.stdout.buffer.write(buffer.value.encode('utf-8'))
`,
      long,
    ],
    { encoding: 'utf8' },
  );
}

function shortPathFixture(context, createAlias = windowsShortPath) {
  const long = actualFs.mkdtempSync(join(tmpdir(), 'evalmany-short-name-regression-'));
  folders.add(long);
  const alias = createAlias(long);
  if (alias.toLowerCase() === long.toLowerCase()) {
    if (inCi()) {
      throw new Error('this CI host cannot provide a real 8.3 alias on the temporary volume');
    }
    context.skip('8.3 short names are disabled on the temporary volume');
    return undefined;
  }
  expect(alias).toMatch(/~\d/);
  expect(actualFs.realpathSync(alias)).not.toBe(actualFs.realpathSync.native(alias));
  return { long, alias };
}

it('requires a real 8.3 alias in CI when creation returns the original path', () => {
  vi.stubEnv('CI', 'true');
  const context = { skip: vi.fn() };
  const unavailable = vi.fn((path) => path);

  expect(() => shortPathFixture(context, unavailable)).toThrow(
    'this CI host cannot provide a real 8.3 alias on the temporary volume',
  );
  expect(unavailable).toHaveBeenCalledOnce();
  expect(context.skip).not.toHaveBeenCalled();
});

it('keeps the local skip reason when 8.3 alias creation returns the original path', () => {
  vi.stubEnv('CI', '');
  const context = { skip: vi.fn() };

  expect(shortPathFixture(context, (path) => path)).toBeUndefined();
  expect(context.skip).toHaveBeenCalledWith('8.3 short names are disabled on the temporary volume');
});

it('rejects a repeated run ID from two complete consumer controls', () => {
  const dir = actualFs.realpathSync.native(fs.mkdtempSync(join(tmpdir(), 'packed-run-id-')));
  const modules = join(dir, 'node_modules/@evalmany');
  fs.mkdirSync(modules, { recursive: true });
  for (const name of ['core', 'node-test']) {
    fs.symlinkSync(join(root, 'packages', name), join(modules, name), 'junction');
  }
  const preload = join(dir, 'reused-run-id.mjs');
  fs.writeFileSync(preload, "globalThis.crypto.randomUUID = () => 'same-run';\n");
  vi.stubEnv('NODE_OPTIONS', `--import=${pathToFileURL(preload).href}`);
  expect(() => runConsumer(dir, 'node-test')).toThrow(
    'node-test packed fail reused run ID same-run',
  );
});

it.skipIf(process.platform !== 'win32')(
  'keeps runner and planned files relative across Windows 8.3 aliases',
  async (context) => {
    const paths = shortPathFixture(context);
    if (paths === undefined) return;
    const { relative } = await import('@evalmany/core/internal/node');
    const folder = actualFs.realpathSync.native(paths.long);
    const file = join('evals', 'case.test.js');
    expect(relative(paths.alias, join(folder, file))).toBe(file);
    expect(relative(folder, join(paths.alias, file))).toBe(file);
    expect(relative(folder, join(paths.alias, 'notes~.jsonl'))).toBe('notes~.jsonl');
  },
);

it.skipIf(process.platform !== 'win32')(
  'runs the packed Jest consumer from an actual Windows 8.3 scratch alias',
  async (context) => {
    const paths = shortPathFixture(context);
    if (paths === undefined) return;
    const { long, alias } = paths;
    vi.mocked(fs.mkdtempSync).mockReturnValueOnce(alias);

    await withVerificationScratch(async (folder) => {
      fs.mkdirSync(join(folder, 'node_modules/@evalmany'), { recursive: true });
      for (const name of ['core', 'jest']) {
        const packed = `${name}.tgz`;
        execFileSync(
          'tar',
          ['-czf', packed, '-C', join(root, 'packages', name), 'package.json', 'dist'],
          { cwd: folder, stdio: 'pipe' },
        );
        const target = join(folder, 'node_modules/@evalmany', name);
        fs.mkdirSync(target);
        execFileSync('tar', ['-xzf', packed, '-C', `node_modules/@evalmany/${name}`], {
          cwd: folder,
          stdio: 'pipe',
        });
      }
      fs.writeFileSync(join(folder, 'package.json'), '{"private":true}');
      const fixture = createRequire(join(root, 'fixtures/jest-30/package.json'));
      fs.symlinkSync(
        dirname(fixture.resolve('jest/package.json')),
        join(folder, 'node_modules/jest'),
        'junction',
      );
      runConsumer(folder, 'jest');
      expect(folder).toBe(actualFs.realpathSync.native(alias));
    });
    expect(fs.existsSync(long)).toBe(false);
  },
);
