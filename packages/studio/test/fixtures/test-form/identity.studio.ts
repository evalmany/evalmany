import { studio } from '@evalmany/studio';

export default studio({
  test: { runner: 'node-test', file: './identity.test.mjs' },
  config: { load: () => ({ changed: false }), save: () => {} },
});
