// The black-box eval against a service that is already running. `pnpm blackbox` runs this file.
// Set BLACKBOX_URL, for example http://127.0.0.1:8787 after `pnpm serve`. A missing URL fails the
// run: there is nothing to measure, and a skipped file would look like a pass.
import { test } from 'vitest';
import { connect } from './blackbox.ts';
import { declareBlackbox } from './suite.ts';

const { BLACKBOX_URL: url } = process.env;
if (!url) {
  test('set BLACKBOX_URL to the service, for example http://127.0.0.1:8787', () => {
    throw new Error('set BLACKBOX_URL to the service, for example http://127.0.0.1:8787');
  });
} else {
  const service = connect(url);
  declareBlackbox(service, { target: new URL(service.url).origin });
}
