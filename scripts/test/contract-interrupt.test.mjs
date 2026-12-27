// Interrupt handling for the contract driver. Detached writers stay alive after their
// runner exits or is killed. One inherits the runner's stdout once that runner is gone.
// One drops stdio while its runner is still working. Neither writer exits on its own.
import { execFileSync, spawn } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  watch,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

const folders = [];
const running = new Set();
const scratch = (prefix) => {
  const folder = mkdtempSync(join(tmpdir(), prefix));
  folders.push(folder);
  return folder;
};
afterEach(async () => {
  // Stop the children and drain their pipes before removing their scratch files.
  await Promise.all([...running].map((stop) => stop()));
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});
const contractHref = pathToFileURL(join(import.meta.dirname, '../contract.mjs')).href;
const startupLimit = 180_000;
const stopLimit = 30_000;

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
  return `import { readFileSync, writeFileSync, writeSync, existsSync, watch } from 'node:fs';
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
    writeSync(1, 'INTERRUPT_READY\\n');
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
    writeSync(1, 'INTERRUPT_READY\\n');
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
    writeSync(1, 'INTERRUPT_READY\\n');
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
  return `import { existsSync, readFileSync, writeSync } from 'node:fs';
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
  writeSync(1, 'INTERRUPT_READY\\n');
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
  let watcher;
  const ready = new Promise((resolve, reject) => {
    let settled = false;
    const finish = () => {
      if (settled || !existsSync(file)) return;
      const body = readFileSync(file, 'utf8');
      if (!body.includes(text)) return;
      settled = true;
      watcher.close();
      resolve(body);
    };
    watcher = watch(dirname(file), finish);
    watcher.on('error', (error) => {
      if (settled) return;
      settled = true;
      watcher.close();
      reject(error);
    });
    finish();
  });
  return { ready, close: () => watcher.close() };
}

function runNode(script, args, stdio, pidFiles = []) {
  const child = spawn(process.execPath, [script, ...args], {
    stdio,
    windowsHide: true,
  });
  let stdout = '';
  let stderr = '';
  let failure;
  let finished = false;
  let stopArmed = false;
  let timer;
  const kill = () => {
    for (const file of pidFiles) {
      if (existsSync(file)) stopPid(Number(readFileSync(file, 'utf8')));
    }
    stopPid(child.pid);
  };
  const watchdog = (phase) => {
    failure = new Error(`driver hung during ${phase}\n${stdout}\n${stderr}`);
    kill();
  };
  const armStop = () => {
    if (stopArmed || finished) return;
    stopArmed = true;
    clearTimeout(timer);
    // This bounds signal handling only; startup has a separate safety net.
    timer = setTimeout(() => watchdog('interrupt'), stopLimit);
  };
  // Startup is not the interrupt operation. This is only a hang safety net.
  timer = setTimeout(() => watchdog('startup'), startupLimit);
  if (child.stdout) {
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (data) => {
      stdout += data;
      if (stdout.includes('INTERRUPT_READY\n')) armStop();
    });
  }
  if (child.stderr) {
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (data) => {
      stderr += data;
    });
  }
  const closed = new Promise((resolve, reject) => {
    child.once('error', (error) => {
      failure ??= error;
    });
    child.once('close', (code, signal) => {
      finished = true;
      clearTimeout(timer);
      running.delete(stop);
      if (failure) reject(failure);
      else resolve({ code, signal, stdout, stderr });
    });
  });
  const stop = async () => {
    if (!finished) kill();
    await closed.catch(() => {});
  };
  running.add(stop);
  return { child, closed, armStop };
}

function locksHeld(dirs) {
  return dirs.every((dir) => existsSync(join(dir, '.contract-lock')));
}

// Two sequential starts can each use 180 s for startup and 30 s for interrupt; 60 s remains
// for setup and cleanup. These are hang guards, not speed requirements.
describe('contract driver interrupt', { timeout: 2 * (startupLimit + stopLimit) + 60_000 }, () => {
  it('releases every lock when a signal arrives with no runners', async () => {
    const root = scratch('evalmany-contract-signal-');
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
      const { child, closed, armStop } = runNode(script, [], ['ignore', 'pipe', 'pipe', 'ipc']);
      await new Promise((resolve, reject) => {
        child.once('error', reject);
        child.once('message', resolve);
        child.once('exit', (code) => reject(new Error(`child exited before ready: ${code}`)));
      });
      armStop();
      expect(locksHeld(dirs)).toBe(true);
      child.send(signal);
      const result = await closed;
      expect(result.code !== 0 || result.signal !== null).toBe(true);
      expect(locksHeld(dirs)).toBe(false);
    }
  });

  it('stops a detached writer that dropped stdio while its runner keeps working, and does not start another runner', async () => {
    const root = scratch('evalmany-contract-interrupt-');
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
      [pidFile],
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
    const root = scratch('evalmany-contract-pipe-');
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
      [pidFile],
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
      const root = scratch('evalmany-contract-group-');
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
      let failure;
      let timer;
      const killGroup = () => {
        if (leader.pid && alive(-leader.pid)) process.kill(-leader.pid, 'SIGKILL');
      };
      const stopped = new Promise((resolve, reject) => {
        leader.once('error', (error) => {
          failure = error;
        });
        leader.once('close', (_code, signal) => {
          clearTimeout(timer);
          if (failure) reject(failure);
          else resolve(signal);
        });
      });
      const stop = async () => {
        killGroup();
        await stopped.catch(() => {});
      };
      running.add(stop);
      // The startup guard is separate from the real process-tree termination operation.
      timer = setTimeout(() => {
        failure = new Error('supervisor did not start');
        killGroup();
      }, startupLimit);
      leader.stdout.once('data', (chunk) => {
        ready = chunk.toString().trim() === 'ready';
        clearTimeout(timer);
        // A live worker holds stdout open. Bound only the operation after its ready signal.
        timer = setTimeout(() => {
          failure = new Error('worker did not release stdout');
          killGroup();
        }, stopLimit);
        if (cause === 'driver pipe closes') leader.stdin.end();
        else leader.kill('SIGKILL');
      });
      try {
        expect(await stopped).toBe('SIGKILL');
        expect(ready).toBe(true);
      } finally {
        clearTimeout(timer);
        await stop();
        running.delete(stop);
      }
    },
  );

  it('releases locks after a runner has already exited, including a repeated signal', async () => {
    const root = scratch('evalmany-contract-exited-');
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
    const root = scratch('evalmany-contract-spawn-');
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
    const root = scratch('evalmany-contract-normal-');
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
    const root = scratch('evalmany-contract-control-');
    const lock = join(root, 'lock');
    mkdirSync(lock);
    install(root);
    const pidFile = join(root, 'writer.pid');
    const logFile = join(root, 'writer.log');
    const { child, closed, armStop } = runNode(
      join(root, 'runner.mjs'),
      [join(root, 'writer.mjs'), pidFile, logFile, lock],
      ['ignore', 'pipe', 'pipe'],
      [pidFile],
    );
    const writer = waitForText(logFile, 'started');
    try {
      await Promise.race([
        writer.ready,
        closed.then(() => {
          throw new Error('runner exited before writer was ready');
        }),
      ]);
      armStop();
      const writerPid = Number(readFileSync(pidFile, 'utf8'));
      child.kill('SIGKILL');
      const result = await closed;
      expect(result.code === null || result.signal !== null).toBe(true);
      expect(alive(writerPid)).toBe(true);
      expect(readFileSync(logFile, 'utf8')).not.toContain('unlocked');
    } finally {
      writer.close();
      if (existsSync(pidFile)) stopPid(Number(readFileSync(pidFile, 'utf8')));
    }
  });
});
