import { existsSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { studio } from '@evalmany/studio';

const store = process.env['EVALMANY_STUDIO_TEST_STORE'];
if (!store) throw new Error('Missing fixture store');
const folder = dirname(store);
if (existsSync(join(folder, 'hang-import'))) {
  writeFileSync(join(folder, 'import-started'), 'ready');
  await new Promise(() => setInterval(() => {}, 1_000));
}

export default studio({
  test: { runner: 'node-test', file: './node.test.mjs' },
  config: { load: () => ({ prompt: 'saved' }), save: () => {} },
  cases: { load: () => [{ id: 'a', input: 'one', expected: 'one' }], save: () => {} },
  runOptions: () => {
    if (existsSync(join(folder, 'hang-options'))) {
      writeFileSync(join(folder, 'options-started'), 'ready');
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
    }
    return {};
  },
});
