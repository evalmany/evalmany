import { execFile } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import { CHILD_TIMEOUT_MS, withTimeout } from '../child-process.mjs';
import { fakeGitHub } from './action-github.mjs';
import { scratchFolders } from './helpers.mjs';

// The tests of the entry point: each one starts action/comment.mjs as the runner does (`node
// comment.mjs`, with the inputs and the context in its environment) against a fake GitHub on a
// port of the local machine. They cover what the unit tests cannot: the real `fetch`, the check
// for the entry point, the annotations on stdout and the exit code.

const entry = join(import.meta.dirname, '..', '..', 'action', 'comment.mjs');
const execFileAsync = promisify(execFile);
const scratch = scratchFolders();
const servers = [];

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.close()));
});

/** The variables that Node.js needs to start. Nothing else of this machine (`GITHUB_TOKEN`) reaches the action. */
const startup = Object.fromEntries(
  ['PATH', 'SystemRoot']
    .filter((name) => process.env[name] !== undefined)
    .map((name) => [name, process.env[name]]),
);

const pullRequest = {
  number: 7,
  head: { sha: 'a'.repeat(40), repo: { full_name: 'octo/repo' } },
  base: { sha: 'b'.repeat(40), repo: { full_name: 'octo/repo' } },
};

/**
 * Starts the entry point once. `github` is served on a local port unless `serve` is false; `env`
 * is the whole environment of the process beside the variables that Node.js needs.
 */
async function start({
  github,
  event = { pull_request: pullRequest },
  eventName = 'pull_request',
  comparison = 'text',
  env,
}) {
  const dir = scratch('trialkit-entry-');
  const server = github ? await github.serve() : undefined;
  if (server) servers.push(server);
  writeFileSync(join(dir, 'event.json'), JSON.stringify(event));
  writeFileSync(join(dir, 'comparison.md'), comparison);
  const output = join(dir, 'output.txt');
  const variables = env ?? {
    GITHUB_EVENT_NAME: eventName,
    GITHUB_EVENT_PATH: join(dir, 'event.json'),
    GITHUB_REPOSITORY: 'octo/repo',
    GITHUB_API_URL: server?.url,
    GITHUB_SERVER_URL: 'https://github.test',
    GITHUB_RUN_ID: '1234',
    GITHUB_OUTPUT: output,
    INPUT_FILE: join(dir, 'comparison.md'),
    INPUT_MARKER: '<!-- trialkit-compare -->',
    INPUT_TOKEN: 'test-token',
    INPUT_AUTHOR: 'github-actions[bot]',
  };
  const outcome = await execFileAsync(
    process.execPath,
    [entry],
    withTimeout({ env: { ...startup, ...variables }, encoding: 'utf8' }),
  ).then(
    ({ stdout }) => ({ code: 0, stdout }),
    (error) => ({ code: error.code, stdout: error.stdout }),
  );
  return { ...outcome, output: existsSync(output) ? readFileSync(output, 'utf8') : undefined };
}

describe('the action started as a process', () => {
  // Two action processes each have a 300 s hang guard; 60 s remains for setup and checks.
  it('posts the comment, and edits it on the next run, through the real fetch', {
    timeout: 2 * CHILD_TIMEOUT_MS + 60_000,
  }, async () => {
    const github = fakeGitHub({ headSha: pullRequest.head.sha });
    const first = await start({ github, comparison: 'first comparison' });
    const second = await start({ github, comparison: 'second comparison' });

    const [comment] = github.comments;
    expect(github.comments).toHaveLength(1);
    expect(comment.body).toContain('second comparison');
    expect(comment.body).not.toContain('first comparison');
    expect(first).toEqual({
      code: 0,
      stdout: `Posted the comment: ${comment.html_url}\n`,
      output: `url=${comment.html_url}\n`,
    });
    expect(second).toEqual({
      code: 0,
      stdout: `Updated the comment: ${comment.html_url}\n`,
      output: `url=${comment.html_url}\n`,
    });
    expect(github.requests.map(({ method }) => method)).toEqual([
      'GET',
      'GET',
      'GET',
      'POST',
      'GET',
      'GET',
      'GET',
      'PATCH',
    ]);
    expect(github.requests[3].headers.authorization).toBe('Bearer test-token');
  });

  it('fails the step with the message of GitHub as an annotation on one line, and the exit code 1', async () => {
    const github = fakeGitHub({
      headSha: pullRequest.head.sha,
      failures: {
        'POST /repos/octo/repo/issues/7/comments': {
          status: 500,
          message: 'Server\r\nError at 100%',
        },
      },
    });
    const outcome = await start({ github });

    expect(outcome.code).toBe(1);
    expect(outcome.stdout).toBe(
      '::error::GitHub answered POST /repos/octo/repo/issues/7/comments with 500: Server%0D%0AError at 100%25.\n',
    );
    expect(outcome.output).toBeUndefined();
  });

  it('makes no request for a push event, and ends with the exit code 0 and a notice', async () => {
    const github = fakeGitHub();
    const outcome = await start({ github, eventName: 'push', event: { ref: 'refs/heads/main' } });

    expect(outcome.code).toBe(0);
    expect(outcome.stdout).toMatch(/^::notice::The "push" event has no pull request/);
    expect(github.requests).toEqual([]);
  });

  it('fails with the exit code 1 outside a workflow, where no input is set', async () => {
    const outcome = await start({ env: {} });

    expect(outcome.code).toBe(1);
    expect(outcome.stdout).toMatch(/^::error::The input "marker" must be one line/);
  });
});
