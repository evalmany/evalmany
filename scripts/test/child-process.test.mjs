import { describe, expect, it } from 'vitest';
import {
  CHILD_TIMEOUT_MS,
  exec,
  execFile,
  formatChildFailure,
  inCi,
  withTimeout,
} from '../child-process.mjs';

describe('inCi', () => {
  it.each([
    [{ CI: 'true' }, true],
    [{ CI: '1' }, true],
    [{}, false],
    [{ CI: '' }, false],
    [{ CI: '0' }, false],
    [{ CI: 'false' }, false],
  ])('for %j is %s', (env, expected) => {
    expect(inCi(env)).toBe(expected);
  });
});

describe('the limit of a child process', () => {
  it('is in the options of each call, unless the call sets another one', () => {
    expect(withTimeout({ cwd: 'a' })).toEqual({ cwd: 'a', timeout: CHILD_TIMEOUT_MS });
    expect(withTimeout(undefined)).toEqual({ timeout: CHILD_TIMEOUT_MS });
    expect(withTimeout({ timeout: 5 })).toEqual({ timeout: 5 });
  });

  it('is five minutes: a healthy call takes seconds, and a hung one must not keep a CI slot', () => {
    expect(CHILD_TIMEOUT_MS).toBe(300_000);
  });

  function failure(run) {
    try {
      run();
    } catch (error) {
      return error;
    }
    throw new Error('expected a child failure');
  }

  // These two tests are about a real timer: the child outlives the limit that the call sets.
  it('stops a file that runs past it, with the code ETIMEDOUT', () => {
    const hang = () =>
      execFile(process.execPath, ['-e', 'setTimeout(() => {}, 3000)'], {
        stdio: 'pipe',
        timeout: 200,
      });

    expect(hang).toThrow(
      expect.objectContaining({ code: 'ETIMEDOUT', message: expect.stringContaining('0.2 s') }),
    );
  });

  it('stops a command that runs past it, with the code ETIMEDOUT', () => {
    const hang = () =>
      exec(`"${process.execPath}" -e "setTimeout(() => {}, 3000)"`, {
        stdio: 'pipe',
        timeout: 200,
      });

    expect(hang).toThrow(
      expect.objectContaining({
        code: 'ETIMEDOUT',
        message: expect.stringMatching(/^".*node.*" -e "setTimeout.* did not finish within 0\.2 s/),
      }),
    );
  });

  it('retains the timeout before partial output', () => {
    const error = {
      command: 'node probe.mjs',
      code: 'ETIMEDOUT',
      timeoutMs: 500,
      stdout: Buffer.from('progress\n'),
    };
    expect(formatChildFailure(error)).toBe('node probe.mjs did not finish within 0.5 s\nprogress');
  });

  it('keeps the nonzero exit and only the tail from each stream', () => {
    const error = failure(() =>
      execFile(
        process.execPath,
        [
          '-e',
          `
        console.log('omit stdout ' + 'x'.repeat(8000) + ' output-tail');
        console.error('omit stderr ' + 'x'.repeat(8000) + ' error-tail');
        process.exitCode = 7;
      `,
        ],
        { stdio: 'pipe' },
      ),
    );
    const text = formatChildFailure(error);
    expect(text).toMatch(/exited with 7\n/);
    const tail = text.slice(text.indexOf(' exited with 7'));
    expect(tail).toContain('output-tail');
    expect(tail).toContain('error-tail');
    expect(tail).toContain('\n…\n');
    expect(tail).not.toContain('omit');
    expect(text.length).toBeLessThan(4_500);
  });

  it('passes the arguments and the output of a call that finishes', () => {
    const text = execFile(process.execPath, ['-p', '1 + 1'], { encoding: 'utf8' });

    expect(text.trim()).toBe('2');
  });
});
