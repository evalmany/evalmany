// The driver starts this process as the leader of a new process group. Node's preload keeps
// children made through child_process in that group, even when a caller requests detachment.
import { execFileSync, spawn } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

// This process stays in the same group. If the group leader dies, its private pipe
// closes. The guard can then kill its own group without trusting a recycled PID.
if (process.argv[2] === '--guard') {
  const group = Number(
    execFileSync('/bin/ps', ['-o', 'pgid=', '-p', String(process.pid)], {
      encoding: 'utf8',
    }).trim(),
  );
  if (!(group > 1 && group === Number(process.argv[3])))
    throw new Error('invalid contract guard process group');
  let message = '';
  for await (const data of process.stdin) message += data;
  if (message !== 'done') process.kill(-group, 'SIGKILL');
  process.exit(0);
}

const config = JSON.parse(readFileSync(process.argv[2], 'utf8'));
const preload = join(import.meta.dirname, 'contract-supervisor-preload.cjs');
const option = `--require="${preload.replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"`;
const env = { ...process.env, NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ''} ${option}`.trim() };
let guard;
try {
  process.kill(-process.pid, 0);
  hasWorkers();
} catch (error) {
  writeFileSync(
    config.result,
    JSON.stringify({
      error: { code: 'ESUPERVISOR', message: error.message },
    }),
  );
  process.exit(0);
}
// A driver crash closes its control pipe without running the driver's signal handler.
process.stdin.once('end', () => process.kill(-process.pid, 'SIGKILL')).resume();
guard = spawn(process.execPath, [process.argv[1], '--guard', String(process.pid)], {
  stdio: ['pipe', 'ignore', 'inherit'],
});
await new Promise((resolve, reject) => {
  guard.once('spawn', resolve);
  guard.once('error', reject);
});
const child = spawn(config.executable, config.args, { env, stdio: ['pipe', 'inherit', 'inherit'] });

const result = await new Promise((resolve) => {
  child.once('error', (error) => {
    resolve({ error: { code: error.code, message: error.message } });
  });
  child.once('exit', (exitCode, signal) => resolve({ exitCode, signal }));
});

// The group leader stays alive while any worker remains, including a worker that closed its pipes.
// ps runs in a different group so it does not count itself. The live leader pins the group ID.
function hasWorkers() {
  const processes = execFileSync('/bin/ps', ['-A', '-o', 'pid=', '-o', 'pgid='], {
    encoding: 'utf8',
    detached: true,
  });
  return processes.split('\n').some((line) => {
    const [pid, group] = line.trim().split(/\s+/).map(Number);
    return group === process.pid && pid !== process.pid && pid !== guard?.pid;
  });
}

try {
  writeFileSync(config.result, JSON.stringify(result));
  while (hasWorkers()) await new Promise((resolve) => setTimeout(resolve, 25));
  guard.stdin.end('done');
  process.stdin.destroy();
} catch (error) {
  try {
    writeFileSync(
      config.result,
      JSON.stringify({
        error: { code: 'ESUPERVISOR', message: error.message },
      }),
    );
  } finally {
    // A failed process listing cannot prove the group is empty. Stop it before the leader exits.
    process.kill(-process.pid, 'SIGKILL');
  }
}
