// Interrupt handling for the contract driver. Detached writers stay alive after their
// runner exits or is killed. One inherits the runner's stdout once that runner is gone.
// One drops stdio while its runner is still working. Neither writer exits on its own.
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, watch, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import { scratchFolders } from './helpers.mjs';

const scratch = scratchFolders();
const contractHref = pathToFileURL(join(import.meta.dirname, '../contract.mjs')).href;

const writerSource = `import { appendFileSync, existsSync, writeFileSync } from 'node:fs';
const [pidFile, logFile, lockPath, inherited] = process.argv.slice(2);
writeFileSync(pidFile, String(process.pid));
setInterval(() => {
  if (!existsSync(lockPath)) appendFileSync(logFile, 'unlocked\\n');
}, 5);
appendFileSync(logFile, 'started\\n');
if (inherited === 'inherit') process.stdout.write('started\\n');
`;

const runnerSource = `import { appendFileSync, existsSync } from 'node:fs';
import { spawn } from 'node:child_process';
const [writerScript, pidFile, logFile, lockPath] = process.argv.slice(2);
appendFileSync(logFile, 'working\\n');
const writer = spawn(process.execPath, [writerScript, pidFile, logFile, lockPath], {
  detached: true,
  stdio: 'ignore',
  windowsHide: true,
});
writer.unref();
setInterval(() => {
  if (!existsSync(lockPath)) appendFileSync(logFile, 'unlocked\\n');
}, 5);
`;

const inheritedRunnerSource = `import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
const [writerScript, leaderFile, pidFile, logFile, lockPath] = process.argv.slice(2);
writeFileSync(leaderFile, String(process.pid));
const writer = spawn(process.execPath, [writerScript, pidFile, logFile, lockPath, 'inherit'], {
  detached: true,
  stdio: ['ignore', 'inherit', 'ignore'],
  windowsHide: true,
});
writer.unref();
`;

const secondSource = `import { writeFileSync } from 'node:fs';
writeFileSync(process.argv[2], 'started');
`;

function driverSource() {
  return `import { readFileSync, writeFileSync, existsSync, watch } from 'node:fs';
import { dirname, join } from 'node:path';
import { acquireWorkspaceLocks, launch } from ${JSON.stringify(contractHref)};

const [mode, first, second, scriptDir, pidFile, logFile, startedFile, resultFile] =
  process.argv.slice(2);

function waitFor(file, text) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = () => {
      if (settled || !existsSync(file) || !readFileSync(file, 'utf8').includes(text)) return;
      settled = true;
      watcher.close();
      resolve();
    };
    const watcher = watch(dirname(file), finish);
    watcher.on('error', (error) => {
      if (settled) return;
      settled = true;
      watcher.close();
      reject(error);
    });
    finish();
  });
}

const release = acquireWorkspaceLocks([first, second]);
const lockPath = join(first, '.contract-lock');

try {
  if (mode === 'normal') {
    const result = await launch(['-e', 'console.log("ready")']);
    writeFileSync(
      resultFile,
      JSON.stringify({
        exitCode: result.exitCode,
        signal: result.signal,
        stdout: result.stdout,
        error: result.error ? { code: result.error.code, message: result.error.message } : null,
      }),
    );
    release();
    process.exit(0);
  }
  if (mode === 'exited') {
    const result = await launch(['-e', 'process.exit(0)']);
    writeFileSync(
      resultFile,
      JSON.stringify({
        exitCode: result.exitCode,
        signal: result.signal,
        error: result.error ? { code: result.error.code, message: result.error.message } : null,
      }),
    );
    process.emit('SIGINT');
    process.emit('SIGINT');
    throw new Error('signal handler returned');
  }
  if (mode === 'spawn-error') {
    const result = await launch(['-e', 'process.exit(0)'], {
      cwd: join(first, 'missing-cwd'),
    });
    writeFileSync(
      resultFile,
      JSON.stringify({
        exitCode: result.exitCode,
        signal: result.signal,
        error: result.error ? { code: result.error.code, message: result.error.message } : null,
      }),
    );
    process.emit('SIGINT');
    throw new Error('signal handler returned');
  }
  if (mode === 'interrupt') {
    const pending = launch([
      join(scriptDir, 'runner.mjs'),
      join(scriptDir, 'writer.mjs'),
      pidFile,
      logFile,
      lockPath,
    ]);
    await waitFor(logFile, 'started');
    process.emit('SIGINT');
    process.emit('SIGTERM');
    await launch([join(scriptDir, 'second.mjs'), startedFile]);
    await pending;
    await new Promise(() => {});
  }
  throw new Error(\`unknown mode \${mode}\`);
} catch (error) {
  console.error(error);
  process.exit(1);
}
`;
}

function pipeDriverSource() {
  return `import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { acquireWorkspaceLocks, launch } from ${JSON.stringify(contractHref)};

const [root, runner, writer, leaderFile, pidFile, logFile] = process.argv.slice(2);
const lockPath = join(root, '.contract-lock');

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error.code === 'ESRCH') return false;
    throw error;
  }
}

try {
  acquireWorkspaceLocks([root]);
  const pending = launch([runner, writer, leaderFile, pidFile, logFile, lockPath]);
  while (!existsSync(logFile) || !readFileSync(logFile, 'utf8').includes('started')) {
    await setTimeout(5);
  }
  const leader = Number(readFileSync(leaderFile, 'utf8'));
  if (!Number.isInteger(leader) || leader <= 0) throw new Error('missing leader pid');
  while (alive(leader)) await setTimeout(5);
  const writerPid = Number(readFileSync(pidFile, 'utf8'));
  if (!Number.isInteger(writerPid) || writerPid <= 0 || !alive(writerPid)) {
    throw new Error('writer exited with its parent');
  }
  process.emit('SIGINT');
  await pending;
  await new Promise(() => {});
} catch (error) {
  console.error(error);
  process.exit(1);
}
`;
}

function install(dir) {
  writeFileSync(join(dir, 'writer.mjs'), writerSource);
  writeFileSync(join(dir, 'runner.mjs'), runnerSource);
  writeFileSync(join(dir, 'second.mjs'), secondSource);
  writeFileSync(join(dir, 'driver.mjs'), driverSource());
}

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error.code === 'ESRCH') return false;
    throw error;
  }
}

function stopPid(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return;
  if (process.platform === 'win32') {
    try {
      execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true,
      });
    } catch {
      // The process has already exited.
    }
    return;
  }
  try {
    process.kill(pid, 'SIGKILL');
  } catch (error) {
    if (error.code !== 'ESRCH') throw error;
  }
}

function waitForText(file, text) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = () => {
      if (settled || !existsSync(file)) return false;
      const body = readFileSync(file, 'utf8');
      if (!body.includes(text)) return false;
      settled = true;
      watcher.close();
      resolve(body);
      return true;
    };
    const watcher = watch(dirname(file), finish);
    watcher.on('error', (error) => {
      if (settled) return;
      settled = true;
      watcher.close();
      reject(error);
    });
    finish();
  });
}

function runNode(script, args, stdio) {
  const child = spawn(process.execPath, [script, ...args], {
    stdio,
    windowsHide: true,
  });
  let stdout = '';
  let stderr = '';
  if (child.stdout) {
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (data) => {
      stdout += data;
    });
  }
  if (child.stderr) {
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (data) => {
      stderr += data;
    });
  }
  const closed = new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`driver hung\n${stdout}\n${stderr}`));
    }, 20_000);
    child.once('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once('close', (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal, stdout, stderr });
    });
  });
  return { child, closed };
}

function locksHeld(dirs) {
  return dirs.every((dir) => existsSync(join(dir, '.contract-lock')));
}

describe('contract driver interrupt', () => {
  it('releases every lock when a signal arrives with no runners', async () => {
    const root = scratch('trialkit-contract-signal-');
    const dirs = ['first', 'second'].map((name) => join(root, name));
    for (const dir of dirs) mkdirSync(dir);
    const script = join(root, 'child.mjs');
    writeFileSync(
      script,
      `import { acquireWorkspaceLocks } from ${JSON.stringify(contractHref)};
acquireWorkspaceLocks(${JSON.stringify(dirs)});
process.on('message', (signal) => {
  if (process.platform === 'win32') {
    process.emit(signal);
    process.kill(process.pid, 'SIGKILL');
  } else process.kill(process.pid, signal);
});
process.send('ready');
`,
    );
    for (const signal of ['SIGINT', 'SIGTERM']) {
      for (const dir of dirs) mkdirSync(dir, { recursive: true });
      const { child, closed } = runNode(script, [], ['ignore', 'pipe', 'pipe', 'ipc']);
      await new Promise((resolve, reject) => {
        child.once('error', reject);
        child.once('message', resolve);
        child.once('exit', (code) => reject(new Error(`child exited before ready: ${code}`)));
      });
      expect(locksHeld(dirs)).toBe(true);
      child.send(signal);
      const result = await closed;
      expect(result.code !== 0 || result.signal !== null).toBe(true);
      expect(locksHeld(dirs)).toBe(false);
    }
  });

  it('stops a detached writer that dropped stdio while its runner keeps working, and does not start another runner', async () => {
    const root = scratch('trialkit-contract-interrupt-');
    const dirs = ['first', 'second'].map((name) => join(root, name));
    for (const dir of dirs) mkdirSync(dir);
    install(root);
    const pidFile = join(root, 'writer.pid');
    const logFile = join(root, 'writer.log');
    const startedFile = join(root, 'second-started');
    const resultFile = join(root, 'result.json');
    const { closed } = runNode(
      join(root, 'driver.mjs'),
      ['interrupt', dirs[0], dirs[1], root, pidFile, logFile, startedFile, resultFile],
      ['ignore', 'pipe', 'pipe'],
    );
    try {
      const result = await closed;
      expect(`${result.stdout}\n${result.stderr}`).not.toContain('Error');
      expect(result).toMatchObject({ code: 130, signal: null });
      expect(locksHeld(dirs)).toBe(false);
      expect(existsSync(startedFile)).toBe(false);
      expect(readFileSync(logFile, 'utf8')).toBe('working\nstarted\n');
      expect(alive(Number(readFileSync(pidFile, 'utf8')))).toBe(false);
    } finally {
      if (existsSync(pidFile)) stopPid(Number(readFileSync(pidFile, 'utf8')));
    }
  });

  it('stops a detached writer that inherited stdout from an exited runner', async () => {
    const root = scratch('trialkit-contract-pipe-');
    const writer = join(root, 'writer.mjs');
    const runner = join(root, 'runner.mjs');
    const driver = join(root, 'driver.mjs');
    const lock = join(root, '.contract-lock');
    const pidFile = join(root, 'writer.pid');
    const logFile = join(root, 'writer.log');
    const leaderFile = join(root, 'leader.pid');
    writeFileSync(writer, writerSource);
    writeFileSync(runner, inheritedRunnerSource);
    writeFileSync(driver, pipeDriverSource());
    const { closed } = runNode(
      driver,
      [root, runner, writer, leaderFile, pidFile, logFile],
      ['ignore', 'pipe', 'pipe'],
    );
    try {
      const result = await closed;
      expect(`${result.stdout}\n${result.stderr}`).not.toContain('Error');
      expect(result).toMatchObject({ code: 130, signal: null });
      expect(existsSync(lock)).toBe(false);
      expect(readFileSync(logFile, 'utf8')).toBe('started\n');
      expect(alive(Number(readFileSync(pidFile, 'utf8')))).toBe(false);
    } finally {
      if (existsSync(pidFile)) stopPid(Number(readFileSync(pidFile, 'utf8')));
    }
  });

  it.skipIf(process.platform === 'win32').each(['group leader dies', 'driver pipe closes'])(
    'stops the POSIX runner when its %s',
    async (cause) => {
      const root = scratch('trialkit-contract-group-');
      const config = join(root, 'config.json');
      const code = "console.log('ready');setInterval(() => {}, 1000)";
      writeFileSync(
        config,
        JSON.stringify({
          executable: process.execPath,
          args: ['-e', code],
          result: join(root, 'result'),
        }),
      );
      const leader = spawn(
        process.execPath,
        [join(import.meta.dirname, '../contract-supervisor-macos.mjs'), config],
        {
          detached: true,
          stdio: ['pipe', 'pipe', 'pipe'],
        },
      );
      let ready = false;
      leader.stdout.once('data', (chunk) => {
        ready = chunk.toString().trim() === 'ready';
        if (cause === 'driver pipe closes') leader.stdin.end();
        else leader.kill('SIGKILL');
      });
      // A live worker holds stdout open; this watchdog bounds a broken supervisor.
      let timer;
      try {
        const stopped = new Promise((resolve, reject) => {
          leader.once('error', reject);
          leader.once('close', (_code, signal) => resolve(signal));
          timer = setTimeout(() => {
            if (leader.pid && alive(-leader.pid)) process.kill(-leader.pid, 'SIGKILL');
            reject(new Error('worker did not release stdout'));
          }, 20_000);
        });
        expect(await stopped).toBe('SIGKILL');
        expect(ready).toBe(true);
      } finally {
        clearTimeout(timer);
      }
    },
  );

  it('releases locks after a runner has already exited, including a repeated signal', async () => {
    const root = scratch('trialkit-contract-exited-');
    const dirs = ['first', 'second'].map((name) => join(root, name));
    for (const dir of dirs) mkdirSync(dir);
    install(root);
    const resultFile = join(root, 'result.json');
    const { closed } = runNode(
      join(root, 'driver.mjs'),
      ['exited', dirs[0], dirs[1], root, '', '', '', resultFile],
      ['ignore', 'pipe', 'pipe'],
    );
    const result = await closed;
    expect(`${result.stdout}\n${result.stderr}`).not.toContain('signal handler returned');
    expect(result).toMatchObject({ code: 130, signal: null });
    expect(locksHeld(dirs)).toBe(false);
    expect(JSON.parse(readFileSync(resultFile, 'utf8'))).toEqual({
      exitCode: 0,
      signal: null,
      error: null,
    });
  });

  it('returns a spawn error and still releases locks when nothing is running', async () => {
    const root = scratch('trialkit-contract-spawn-');
    const dirs = ['first', 'second'].map((name) => join(root, name));
    for (const dir of dirs) mkdirSync(dir);
    install(root);
    const resultFile = join(root, 'result.json');
    const { closed } = runNode(
      join(root, 'driver.mjs'),
      ['spawn-error', dirs[0], dirs[1], root, '', '', '', resultFile],
      ['ignore', 'pipe', 'pipe'],
    );
    const result = await closed;
    expect(`${result.stdout}\n${result.stderr}`).not.toContain('signal handler returned');
    expect(result).toMatchObject({ code: 130, signal: null });
    expect(locksHeld(dirs)).toBe(false);
    expect(JSON.parse(readFileSync(resultFile, 'utf8')).error.code).toBe('ENOENT');
  });

  it('lets a finished run release locks without treating it as a signal', async () => {
    const root = scratch('trialkit-contract-normal-');
    const dirs = ['first', 'second'].map((name) => join(root, name));
    for (const dir of dirs) mkdirSync(dir);
    install(root);
    const resultFile = join(root, 'result.json');
    const { closed } = runNode(
      join(root, 'driver.mjs'),
      ['normal', dirs[0], dirs[1], root, '', '', '', resultFile],
      ['ignore', 'pipe', 'pipe'],
    );
    const result = await closed;
    expect(`${result.stdout}\n${result.stderr}`).not.toContain('Error');
    expect(result).toMatchObject({ code: 0, signal: null });
    expect(locksHeld(dirs)).toBe(false);
    const recorded = JSON.parse(readFileSync(resultFile, 'utf8'));
    expect(recorded.exitCode).toBe(0);
    expect(recorded.signal).toBe(null);
    expect(recorded.error).toBe(null);
    expect(recorded.stdout).toContain('ready');
  });

  it('negative control: killing only the runner leaves its writer alive', async () => {
    const root = scratch('trialkit-contract-control-');
    const lock = join(root, 'lock');
    mkdirSync(lock);
    install(root);
    const pidFile = join(root, 'writer.pid');
    const logFile = join(root, 'writer.log');
    const { child, closed } = runNode(
      join(root, 'runner.mjs'),
      [join(root, 'writer.mjs'), pidFile, logFile, lock],
      ['ignore', 'pipe', 'pipe'],
    );
    try {
      await waitForText(logFile, 'started');
      const writerPid = Number(readFileSync(pidFile, 'utf8'));
      child.kill('SIGKILL');
      const result = await closed;
      expect(result.code === null || result.signal !== null).toBe(true);
      expect(alive(writerPid)).toBe(true);
      expect(readFileSync(logFile, 'utf8')).not.toContain('unlocked');
    } finally {
      if (existsSync(pidFile)) stopPid(Number(readFileSync(pidFile, 'utf8')));
    }
  });
});
