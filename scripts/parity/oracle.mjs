// The Python oracle (oracle.py) as a child process. `ask` sends one request and resolves with the
// answer: `{ ok }` or `{ err }`.
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

const ORACLE = fileURLToPath(new URL('./oracle.py', import.meta.url));
// One request takes milliseconds. After this time a hang is a failure, not a bound on speed.
const REQUEST_TIMEOUT_MS = 120_000;

/** Starts the oracle in the Python environment of the workspace (`uv sync` made it). */
export function startOracle() {
  const child = spawn('uv', ['run', '--no-sync', 'python', ORACLE], {
    stdio: ['pipe', 'pipe', 'inherit'],
    windowsHide: true,
  });
  // The requests that wait for an answer. Answers come in the order of the requests.
  const waiting = [];
  let ended;
  const end = (error) => {
    ended ??= error;
    for (const { reject } of waiting.splice(0)) reject(error);
  };
  createInterface({ input: child.stdout }).on('line', (line) =>
    waiting.shift()?.resolve(JSON.parse(line)),
  );
  child.stdin.on('error', () => {});
  child.once('error', (error) =>
    end(new Error(`cannot start \`uv run python\`: ${error.message}`)),
  );
  child.once('exit', (code) => end(new Error(`the Python oracle exited (${code})`)));

  return {
    /** The answer of the oracle to `request`. */
    ask(request) {
      if (ended) return Promise.reject(ended);
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          child.kill();
          end(new Error(`the Python oracle did not answer in ${REQUEST_TIMEOUT_MS / 1000} s`));
        }, REQUEST_TIMEOUT_MS);
        const settle = (action) => (value) => {
          clearTimeout(timer);
          action(value);
        };
        waiting.push({ resolve: settle(resolve), reject: settle(reject) });
        child.stdin.write(`${JSON.stringify(request)}\n`);
      });
    },
    /** Ends the oracle: it stops at the end of its input. */
    async close() {
      if (child.exitCode === null && child.signalCode === null) {
        child.stdin.end();
        await once(child, 'exit');
      }
    },
  };
}
