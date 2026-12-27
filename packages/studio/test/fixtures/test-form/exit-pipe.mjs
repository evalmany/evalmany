import { spawn } from 'node:child_process';
import { readFileSync, watch, writeFileSync, writeSync } from 'node:fs';
import { dirname } from 'node:path';
import { exit as exitProcess } from 'node:process';

function install() {
  const path = process.env.EVALMANY_STUDIO_DRAFT;
  if (!path) return;
  const { config, file } = JSON.parse(readFileSync(path, 'utf8'));
  if (config.mode !== 'exit-pipe') return;
  try {
    // The runner imports this first; its test workers inherit it but must not install it again.
    writeFileSync(`${path}.exit-pipe`, String(process.pid), { flag: 'wx' });
  } catch (error) {
    if (error.code === 'EEXIST') return;
    throw error;
  }
  process.once('exit', (code) => writeSync(2, `RUNNER_EXIT_EVENT ${code}\n`));
  let exiting = false;
  const watcher = watch(dirname(file), () => {
    if (exiting) return;
    let text;
    try {
      text = readFileSync(file, 'utf8');
    } catch (error) {
      if (error.code === 'ENOENT') return;
      throw error;
    }
    if (!text.endsWith('\n')) return;
    const line = text.trimEnd().split('\n').at(-1);
    if (!line || JSON.parse(line).type !== 'RunCompleted') return;
    exiting = true;
    watcher.close();
    // This is a real teardown-timer test. An inherited pipe must survive the one-second Studio
    // cleanup grace. The holder exits on its own if the already-exited runner cannot be killed.
    const holder = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 2_000)'], {
      stdio: ['ignore', 'inherit', 'inherit'],
      detached: process.platform === 'win32',
      windowsHide: true,
    });
    // Use Node's exit directly; runners can wrap process.exit and stderr.write.
    writeSync(2, `RUNNER_EXIT 1 holder=${holder.pid}\n`);
    exitProcess(1);
  });
}

install();
