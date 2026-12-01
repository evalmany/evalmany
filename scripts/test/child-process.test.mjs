import { describe, expect, it } from 'vitest';
import { CHILD_TIMEOUT_MS, exec, execFile, withTimeout } from '../child-process.mjs';

describe('the limit of a child process', () => {
  it('is in the options of each call, unless the call sets another one', () => {
    expect(withTimeout({ cwd: 'a' })).toEqual({ cwd: 'a', timeout: CHILD_TIMEOUT_MS });
    expect(withTimeout(undefined)).toEqual({ timeout: CHILD_TIMEOUT_MS });
    expect(withTimeout({ timeout: 5 })).toEqual({ timeout: 5 });
  });

  it('is five minutes: a healthy call takes seconds, and a hung one must not keep a CI slot', () => {
    expect(CHILD_TIMEOUT_MS).toBe(300_000);
  });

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

  it('passes the arguments and the output of a call that finishes', () => {
    const text = execFile(process.execPath, ['-p', '1 + 1'], { encoding: 'utf8' });

    expect(text.trim()).toBe('2');
  });
});
