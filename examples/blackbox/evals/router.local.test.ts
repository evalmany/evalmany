// The black-box eval against the service in this process. `pnpm test` runs this file. The service
// listens on a free port of 127.0.0.1 and answers from its own rules: no model and no recording.
// The file closes the service when the tests end, including when a test fails.
import { afterAll } from 'vitest';
import { startRouter } from '../src/server.ts';
import { connect } from './blackbox.ts';
import { declareBlackbox } from './suite.ts';

const server = await startRouter();
afterAll(() => server.close());
declareBlackbox(connect(server.url), { target: 'local' });
