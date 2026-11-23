import { randomBytes } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import { resolve } from 'node:path';
import { errorMessage } from '@trialkit/core/util';
import type { PageState } from '../page/state.js';
import { createActions } from './actions.js';
import { FormTooLargeError } from './forms.js';
import { createHistory } from './history.js';
import { createRoutes, reply } from './routes.js';
import { createWorkspace } from './run.js';

const ACTION_TIMEOUT_MS = 60_000;

export interface StudioServer {
  server: Server;
  address: string;
  token: string;
  initialLoad: Promise<string | undefined>;
  close(): Promise<void>;
}

/** Starts the local server; loading user code happens in a child after it listens. */
export async function startStudio(
  file: string,
  {
    port = 0,
    actionTimeoutMs = ACTION_TIMEOUT_MS,
  }: { port?: number; actionTimeoutMs?: number } = {},
): Promise<StudioServer> {
  const historyPath = resolve('eval-studio');
  const token = randomBytes(32).toString('hex');
  const state: PageState = {
    loaded: undefined,
    config: {},
    cases: [],
    selected: [],
    trials: 1,
    version: 0,
    events: [],
    runCases: [],
    singleRunRequested: false,
    busy: undefined,
    error: undefined,
    form: undefined,
    headId: undefined,
    reusableSavedRun: false,
    policyCurrent: true,
    policyFromRun: false,
    notice: undefined,
    runStale: false,
    canSave: false,
  };

  const actions = createActions(resolve(file), state, actionTimeoutMs);
  const history = createHistory(historyPath);
  const workspace = createWorkspace(state, actions, history, historyPath);
  let address = '';
  const handle = createRoutes({
    state,
    workspace,
    actions,
    historyPath,
    token,
    address: () => address,
  });
  const server = createServer((request, response) => {
    void handle(request, response).catch((error: unknown) => {
      if (error instanceof FormTooLargeError) response.setHeader('Connection', 'close');
      reply(response, 400, 'text/plain; charset=utf-8', `Request failed: ${errorMessage(error)}`);
    });
  });
  const listening = Promise.withResolvers<void>();
  server.once('error', listening.reject);
  server.listen(port, '127.0.0.1', () => listening.resolve());
  await listening.promise;
  server.removeListener('error', listening.reject);
  const socket = server.address();
  if (!socket || typeof socket === 'string') throw new Error('Could not determine server address');
  address = `http://127.0.0.1:${socket.port}`;
  const initialLoad = workspace.load().then(() => state.error);
  return {
    server,
    address,
    token,
    initialLoad,
    async close() {
      const pendingAction = actions.close();
      const closed = Promise.withResolvers<void>();
      server.close((error) => (error ? closed.reject(error) : closed.resolve()));
      const results = await Promise.allSettled([pendingAction, closed.promise]);
      for (const result of results) {
        if (result.status === 'rejected') throw result.reason;
      }
    },
  };
}
