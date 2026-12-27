const {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  watch,
  writeFileSync,
} = require('node:fs');
const { dirname, join } = require('node:path');
const { isMainThread } = require('node:worker_threads');

let enabled = false;

function enable() {
  enabled = true;
}

/** Both beforeAll hooks must be alive in distinct processes, not isolated threads or serial forks. */
async function parallelWorker(file, peer) {
  if (!enabled) return;
  if (!isMainThread) throw new Error('parallel files must use worker processes, not threads');
  const report = process.env.EVALMANY_CONTRACT_REPORT;
  if (!report) throw new Error('parallel files need EVALMANY_CONTRACT_REPORT');
  const dir = join(dirname(report), 'parallel-workers');
  mkdirSync(dir, { recursive: true });
  const own = { file, pid: process.pid };
  const peerPath = join(dir, `${peer}.json`);
  const other = await new Promise((resolve, reject) => {
    let timer;
    let settled = false;
    const watcher = watch(dir, inspectPeer);
    function finish(error, value) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      watcher.close();
      if (error) reject(error);
      else resolve(value);
    }
    function inspectPeer() {
      try {
        if (!existsSync(peerPath)) return;
        const value = JSON.parse(readFileSync(peerPath, 'utf8'));
        if (value.file !== peer || !Number.isSafeInteger(value.pid) || value.pid <= 0) {
          throw new Error(`invalid parallel worker identity for ${peer}`);
        }
        if (value.pid === own.pid) throw new Error(`${file} and ${peer} share process ${own.pid}`);
        finish(undefined, value);
      } catch (error) {
        finish(error);
      }
    }
    watcher.on('error', finish);
    // This is a deadlock watchdog, not a speed assertion. One worker cannot reach the peer hook.
    timer = setTimeout(
      () => finish(new Error(`${file} did not meet ${peer} in another live worker process`)),
      15_000,
    );
    try {
      const temporary = join(dir, `${file}.${own.pid}.tmp`);
      writeFileSync(temporary, JSON.stringify(own), { flag: 'wx' });
      renameSync(temporary, join(dir, `${file}.json`));
      inspectPeer();
    } catch (error) {
      finish(error);
    }
  });
  console.info(
    `evalmany-contract: parallel worker ${JSON.stringify({ ...own, peer, peerPid: other.pid })}`,
  );
}

module.exports = { enable, parallelWorker };
