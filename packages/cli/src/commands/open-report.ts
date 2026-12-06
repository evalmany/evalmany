import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { realpath } from 'node:fs/promises';
import { win32 } from 'node:path';
import { errorMessage } from '@trialkit/core/util';

export async function openReport(file: string): Promise<void> {
  try {
    const path = await realpath(file);
    const [command, ...args] = opener(path);
    const child = spawn(command, args, { shell: false, stdio: 'ignore', windowsHide: true });
    const [code, signal] = await once(child, 'close');
    if (code !== 0) throw new Error(`${command} exited with ${signal ?? code}`);
  } catch (cause) {
    throw new Error(
      `wrote ${JSON.stringify(file)} but could not open it: ${errorMessage(cause)}; open the file manually`,
      { cause },
    );
  }
}

function opener(path: string): [string, ...string[]] {
  if (process.platform !== 'win32')
    return [process.platform === 'darwin' ? 'open' : 'xdg-open', path];
  // Windows start is a cmd.exe built-in. Use the system executable without a PATH lookup.
  const root = process.env['SystemRoot'];
  if (root === undefined || !/^[A-Za-z]:[\\/]/.test(root))
    throw new Error('SystemRoot is not an absolute Windows system path');
  return [win32.join(root, 'System32', 'rundll32.exe'), 'url.dll,FileProtocolHandler', path];
}
