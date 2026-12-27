import { writeFileSync } from 'node:fs';
import { studio } from '@evalmany/studio';

export default studio({
  test: { runner: 'node-test', file: './node.test.mjs' },
  runOptions: () => {
    const marker = process.env['EVALMANY_STUDIO_PIDFILE'];
    if (!marker) throw new Error('Missing process marker');
    writeFileSync(`${marker}.child`, String(process.pid));
    return {};
  },
  config: { load: () => ({ prompt: 'saved', mode: 'kill-child' }), save: () => {} },
  cases: { load: () => [{ id: 'a', input: 'one', expected: 'one' }] },
});
