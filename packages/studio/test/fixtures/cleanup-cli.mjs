import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { setImmediate as nextTurn } from 'node:timers/promises';

const remove = fs.rm;
fs.rm = async (path, ...args) => {
  if (String(path).includes('evalmany-studio-')) {
    process.stderr.write(`CLEANUP_PATH ${path}\n`);
    throw new Error('cleanup fixture failure');
  }
  return remove(path, ...args);
};
syncBuiltinESMExports();

const printed = Promise.withResolvers();
const write = process.stdout.write;
process.stdout.write = function (chunk, ...args) {
  const match = /http:\/\/127\.0\.0\.1:\d+\/\?token=[a-f0-9]{64}/.exec(String(chunk));
  if (match) printed.resolve(new URL(match[0]));
  return write.call(this, chunk, ...args);
};
await import('../../src/bin.ts');
const url = await printed.promise;
const headers = {
  'X-Studio-Token': url.searchParams.get('token'),
  Origin: url.origin,
  'Sec-Fetch-Site': 'same-origin',
};
let workspace = '';
while (!workspace.includes('name="config.1"')) {
  workspace = await (await fetch(`${url.origin}/workspace`, { headers })).text();
  await nextTurn();
}
const version = /name="version" value="(\d+)"/.exec(workspace)?.[1];
await fetch(`${url.origin}/run`, {
  method: 'POST',
  headers,
  body: new URLSearchParams({
    version,
    'config.0': 'candidate',
    'config.1': 'hang',
    'case.0.id': 'a',
    'case.0.input': 'one',
    'case.0.expected': '',
    'case.0.tags': '',
    selected: '0',
    trials: '1',
  }),
});
let running = false;
while (!running) {
  try {
    running =
      JSON.parse(await fs.readFile(process.env.EVALMANY_STUDIO_TEST_STORE, 'utf8')).calls === 1;
  } catch {
    // The task is writing its readiness record.
  }
  await nextTurn();
}
// Emit the signal in-process so the CLI shutdown path also runs on Windows.
process.emit('SIGTERM');
