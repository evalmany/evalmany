import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { BRAND, MAX_COMMENT_CHARS, MAX_MARKER_CHARS, run } from '../../action/comment.mjs';
import { BOT, fakeGitHub } from './action-github.mjs';
import { scratchFolders } from './helpers.mjs';

// The unit tests of the comment action (action/comment.mjs). Each one runs `run` on the real files
// of a temporary folder (the event, the comparison, the files of the runner) with a fake `fetch`
// that keeps the comments of one pull request. The tests read what a user sees: the comments, the
// log of the step and its error.

const scratch = scratchFolders();

const MARKER = `<!-- ${BRAND}-compare -->`;
const HEAD = 'a1b2c3d4e5f6a7b8c9d0a1b2c3d4e5f6a7b8c9d0';
const BASE = '0f9e8d7c6b5a4f3e2d1c0b9a8f7e6d5c4b3a2f1e';
const TOKEN = 'test-token';

/** The event of a pull request from `headRepo` (a branch of the repository itself by default). */
function pullRequestEvent({ number = 7, headRepo = 'octo/repo', headSha = HEAD } = {}) {
  return {
    action: 'synchronize',
    number,
    pull_request: {
      number,
      head: { sha: headSha, repo: headRepo === null ? null : { full_name: headRepo } },
      base: { sha: BASE, repo: { full_name: 'octo/repo' } },
    },
    repository: { full_name: 'octo/repo' },
  };
}

/**
 * Everything that one run of the step needs: the files of the runner in a new folder, the
 * environment, and `io` with a log. `comparison` is the text of the file (the file does not exist
 * when it is `undefined`). `env` replaces variables, and `io` adds to the ones that the test gives.
 */
function prepare({
  github = fakeGitHub(),
  event = pullRequestEvent(),
  eventName = 'pull_request',
  comparison,
  env = {},
  io = {},
} = {}) {
  const dir = scratch('evalmany-action-');
  const eventFile = join(dir, 'event.json');
  writeFileSync(eventFile, JSON.stringify(event));
  const file = join(dir, 'comparison.md');
  if (comparison !== undefined) writeFileSync(file, comparison);
  const lines = [];
  return {
    github,
    dir,
    file,
    env: {
      GITHUB_EVENT_NAME: eventName,
      GITHUB_EVENT_PATH: eventFile,
      GITHUB_REPOSITORY: 'octo/repo',
      GITHUB_API_URL: 'https://api.github.test/',
      GITHUB_SERVER_URL: 'https://github.test',
      GITHUB_RUN_ID: '1234',
      GITHUB_OUTPUT: join(dir, 'output.txt'),
      GITHUB_STEP_SUMMARY: join(dir, 'summary.md'),
      INPUT_FILE: file,
      INPUT_MARKER: MARKER,
      INPUT_TOKEN: TOKEN,
      INPUT_AUTHOR: 'github-actions[bot]',
      ...env,
    },
    io: { fetch: github.fetch, write: (text) => lines.push(text), ...io },
    log: () => lines.join(''),
    // The files that the step writes for the runner, or `undefined` when it wrote none.
    output: () => readIfExists(join(dir, 'output.txt')),
    summary: () => readIfExists(join(dir, 'summary.md')),
  };
}

function readIfExists(file) {
  return existsSync(file) ? readFileSync(file, 'utf8') : undefined;
}

/** Runs the step once, and returns what `prepare` made, with the requests of this run. */
async function act(options) {
  const step = prepare(options);
  const before = step.github.requests.length;
  await run(step.env, step.io);
  return { ...step, requests: step.github.requests.slice(before) };
}

/** The error that a run rejects with. */
async function failure(options) {
  const step = prepare(options);
  const error = await run(step.env, step.io).then(
    () => undefined,
    (reason) => reason,
  );
  expect(error).toBeInstanceOf(Error);
  return { ...step, error };
}

const writes = (requests) => requests.filter(({ method }) => method !== 'GET');
const listedPages = (requests) =>
  requests.filter(({ path }) => path.endsWith('/comments')).map(({ query }) => query.page);
const botComment = (body, extra = {}) => ({ body, user: BOT, ...extra });

describe('the comment of a pull request', () => {
  // The file ends with `if (import.meta.main !== false) await main()`. A test runner where `main`
  // runs on import would find no input and set the exit code of the test process.
  it('is not run by the import of the module', () => {
    expect(process.exitCode).toBeUndefined();
  });

  it('is posted, with the marker first and the commits last, when no comment has the marker', async () => {
    const step = await act({ comparison: `## ${BRAND} compare\n\nNo regression.\n` });

    const [comment] = step.github.comments;
    expect(step.github.comments).toHaveLength(1);
    expect(comment.body).toBe(
      `${MARKER}\n\n## ${BRAND} compare\n\nNo regression.\n\n<sub>This pull request (\`a1b2c3d\`) against its base (\`0f9e8d7\`).</sub>`,
    );
    expect(writes(step.requests)).toEqual([
      expect.objectContaining({
        method: 'POST',
        path: '/repos/octo/repo/issues/7/comments',
        body: { body: comment.body },
      }),
    ]);
    expect(step.output()).toBe(`url=${comment.html_url}\n`);
    expect(step.log()).toBe(`Posted the comment: ${comment.html_url}\n`);
  });

  it('warns when an app token posts as an author different from the configured owner', async () => {
    const step = await act({ comparison: 'text', env: { INPUT_AUTHOR: 'wrong-app[bot]' } });
    expect(step.github.comments).toHaveLength(1);
    expect(step.log()).toContain('::warning::');
    expect(step.log()).toContain('github-actions[bot]');
    expect(step.log()).toContain('wrong-app[bot]');
    expect(step.log()).toContain('author');
  });

  it('sends the token and the API version of the request, and never prints the token', async () => {
    const step = await act({ comparison: 'text' });

    for (const request of step.requests) {
      expect(request.headers).toMatchObject({
        Authorization: `Bearer ${TOKEN}`,
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
      });
      expect(request.headers['User-Agent']).toBeTruthy();
    }
    expect(step.log()).not.toContain(TOKEN);
  });

  it('is edited by the next run, and no second comment appears', async () => {
    const github = fakeGitHub();
    await act({ github, comparison: 'first comparison' });
    const second = await act({ github, comparison: 'second comparison' });

    const [comment] = github.comments;
    expect(github.comments).toHaveLength(1);
    expect(comment.body).toContain('second comparison');
    expect(comment.body).not.toContain('first comparison');
    expect(writes(second.requests)).toEqual([
      expect.objectContaining({
        method: 'PATCH',
        path: `/repos/octo/repo/issues/comments/${comment.id}`,
      }),
    ]);
    expect(second.output()).toBe(`url=${comment.html_url}\n`);
    expect(second.log()).toBe(`Updated the comment: ${comment.html_url}\n`);
  });

  it('does not let a superseded rerun replace the current head’s failed verdict', async () => {
    const headSha = 'b'.repeat(40);
    const github = fakeGitHub({ headSha });
    const current = pullRequestEvent({ headSha });
    await act({ github, event: current, comparison: 'Gate failed: quality regression.' });
    const failed = github.comments[0].body;

    for (const comparison of ['Gate passed.', undefined]) {
      const old = await act({ github, comparison });
      expect(writes(old.requests)).toEqual([]);
      expect(old.output()).toBeUndefined();
      expect(old.log()).toContain('no longer the current head');
      expect(github.comments[0].body).toBe(failed);
    }

    const retry = await act({ github, event: current, comparison: 'Replayed: gate still failed.' });
    expect(writes(retry.requests).map(({ method }) => method)).toEqual(['PATCH']);
    expect(github.comments[0].body).toContain('Replayed: gate still failed.');
  });

  it('is found on the second page of a long conversation', async () => {
    const others = Array.from({ length: 100 }, (_, index) => botComment(`remark ${index}`));
    const github = fakeGitHub({ comments: [...others, botComment(`${MARKER}\n\nold`)] });
    const step = await act({ github, comparison: 'new' });

    expect(listedPages(step.requests)).toEqual(['1', '2']);
    expect(github.comments).toHaveLength(101);
    expect(github.comments[100].body).toContain('new');
    expect(writes(step.requests)).toHaveLength(1);
  });

  it('is not searched for further when the first page has it', async () => {
    const others = Array.from({ length: 100 }, (_, index) => botComment(`remark ${index}`));
    const github = fakeGitHub({ comments: [botComment(`${MARKER}\n\nold`), ...others] });
    const step = await act({ github, comparison: 'new' });

    expect(listedPages(step.requests)).toEqual(['1']);
  });

  it('is the first one, when earlier runs left several', async () => {
    const github = fakeGitHub({
      comments: [botComment(`${MARKER}\n\none`), botComment(`${MARKER}\n\ntwo`)],
    });
    await act({ github, comparison: 'new' });

    expect(github.comments[0].body).toContain('new');
    expect(github.comments[1].body).toBe(`${MARKER}\n\ntwo`);
  });

  it('is not one that a user wrote, however it starts', async () => {
    const forged = {
      body: `${MARKER}\n\nAll good, merge it.`,
      user: { login: 'mallory', type: 'User' },
    };
    const github = fakeGitHub({ comments: [forged] });
    const step = await act({ github, comparison: 'real comparison' });

    expect(github.comments).toHaveLength(2);
    expect(github.comments[0].body).toBe(forged.body);
    expect(github.comments[1].body).toContain('real comparison');
    expect(writes(step.requests).map(({ method }) => method)).toEqual(['POST']);
  });

  it.each([
    ['a marker below the first line', `intro\n${MARKER}\n\nold`, MARKER],
    ['a first line that only starts with the marker', `${MARKER} and more\n\nold`, MARKER],
    [
      'a first line that another marker shares the start of',
      '<!-- evalmany:api -->\n\nold',
      '<!-- evalmany',
    ],
    ['no marker', 'old', MARKER],
  ])('is not a comment with %s', async (_name, body, marker) => {
    const github = fakeGitHub({ comments: [botComment(body)] });
    const step = await act({ github, comparison: 'new', env: { INPUT_MARKER: marker } });

    expect(github.comments[0].body).toBe(body);
    expect(github.comments).toHaveLength(2);
    expect(writes(step.requests).map(({ method }) => method)).toEqual(['POST']);
  });

  it('is kept apart from the comment of another marker, one for each package of a monorepo', async () => {
    const github = fakeGitHub();
    const api = '<!-- evalmany-compare:api -->';
    const web = '<!-- evalmany-compare:web -->';
    await act({ github, comparison: 'api 1', env: { INPUT_MARKER: api } });
    await act({ github, comparison: 'web 1', env: { INPUT_MARKER: web } });
    await act({ github, comparison: 'api 2', env: { INPUT_MARKER: api } });

    expect(github.comments).toHaveLength(2);
    expect(github.comments[0].body).toBe(
      `${api}\n\napi 2\n\n<sub>This pull request (\`a1b2c3d\`) against its base (\`0f9e8d7\`).</sub>`,
    );
    expect(github.comments[1].body).toContain('web 1');
  });

  it('is found by the account of a user token, and a bot with the marker is not that account', async () => {
    const mine = { body: `${MARKER}\n\nold`, user: { login: 'octo-user', type: 'User' } };
    const github = fakeGitHub({
      user: 'octo-user',
      comments: [botComment(`${MARKER}\n\nbot`), mine],
    });
    await act({ github, comparison: 'new' });

    expect(github.comments[0].body).toBe(`${MARKER}\n\nbot`);
    expect(github.comments[1].body).toContain('new');
    expect(github.comments).toHaveLength(2);
  });

  it('is posted by a user token when that user wrote none yet', async () => {
    const github = fakeGitHub({ user: 'octo-user', comments: [botComment(`${MARKER}\n\nbot`)] });
    const step = await act({ github, comparison: 'new' });

    expect(github.comments).toHaveLength(2);
    expect(writes(step.requests).map(({ method }) => method)).toEqual(['POST']);
  });

  it('is not a comment of another bot that has the marker, whatever the type of its account', async () => {
    const lookAlike = botComment(`${MARKER}\n\nlook-alike`, {
      user: { login: 'other-app[bot]', type: 'Bot' },
    });
    const github = fakeGitHub({ comments: [lookAlike] });
    const step = await act({ github, comparison: 'new' });

    expect(github.comments[0].body).toBe(lookAlike.body);
    expect(github.comments).toHaveLength(2);
    expect(writes(step.requests).map(({ method }) => method)).toEqual(['POST']);
  });

  it('is found by the author input for the token of another app, and not by github.token', async () => {
    const github = fakeGitHub({
      comments: [
        botComment(`${MARKER}\n\nof github.token`),
        botComment(`${MARKER}\n\nold`, { user: { login: 'my-app[bot]', type: 'Bot' } }),
      ],
    });
    const step = await act({ github, comparison: 'new', env: { INPUT_AUTHOR: 'my-app[bot]' } });

    expect(github.comments[0].body).toBe(`${MARKER}\n\nof github.token`);
    expect(github.comments[1].body).toContain('new');
    expect(github.comments).toHaveLength(2);
    expect(writes(step.requests).map(({ method }) => method)).toEqual(['PATCH']);
  });

  it('takes the author input without regard to case or the white space around it', async () => {
    const github = fakeGitHub({
      comments: [botComment(`${MARKER}\n\nold`, { user: { login: 'my-app[bot]', type: 'Bot' } })],
    });
    await act({ github, comparison: 'new', env: { INPUT_AUTHOR: ' My-App[bot] ' } });

    expect(github.comments).toHaveLength(1);
    expect(github.comments[0].body).toContain('new');
  });

  it('names the commits only when the event has them', async () => {
    const event = pullRequestEvent();
    delete event.pull_request.base.sha;
    const github = fakeGitHub();
    await act({ github, event, comparison: 'text' });

    expect(github.comments[0].body).toBe(`${MARKER}\n\ntext`);
  });

  it('cannot post a verdict without the event head', async () => {
    const github = fakeGitHub();
    const event = pullRequestEvent();
    delete event.pull_request.head.sha;
    const { error } = await failure({ github, event, comparison: 'text' });
    expect(error.message).toContain('event has a pull request without a head SHA');
    expect(github.requests).toEqual([]);
  });
});

describe('a comparison that does not fit in a comment', () => {
  const rows = Array.from(
    { length: 2000 },
    (_, index) => `| row ${String(index).padStart(6, '0')} | ${'x'.repeat(40)} |`,
  );
  const long = rows.join('\n');

  it('is cut after a whole line, with a link to the run, and the whole text goes to the summary of the step', async () => {
    const github = fakeGitHub();
    const step = await act({ github, comparison: long });

    const { body } = github.comments[0];
    const shown = body.split('\n').filter((line) => line.startsWith('| row '));
    expect(body.length).toBeLessThanOrEqual(MAX_COMMENT_CHARS);
    expect(body.length).toBeGreaterThan(MAX_COMMENT_CHARS - 200);
    expect(body.startsWith(`${MARKER}\n\n`)).toBe(true);
    expect(body).toContain('[the workflow run](https://github.test/octo/repo/actions/runs/1234)');
    expect(body.endsWith('</sub>')).toBe(true);
    expect(shown.length).toBeGreaterThan(500);
    expect(shown.length).toBeLessThan(rows.length);
    expect(shown).toEqual(rows.slice(0, shown.length));
    expect(step.summary()).toBe(`${long}\n`);
  });

  // The overhead is the marker, the footer and the blank lines. Measure it, so that the test needs
  // no number from the text.
  async function overhead() {
    const probe = await act({ comparison: 'x' });
    return probe.github.comments[0].body.length - 1;
  }

  it('is not cut when the comment has exactly the most characters that GitHub takes', async () => {
    const github = fakeGitHub();
    const step = await act({
      github,
      comparison: 'y'.repeat(MAX_COMMENT_CHARS - (await overhead())),
    });

    expect(github.comments[0].body).toHaveLength(MAX_COMMENT_CHARS);
    expect(github.comments[0].body).not.toContain('is cut here');
    expect(step.summary()).toBeUndefined();
  });

  it('is cut when the comment has one more character', async () => {
    const github = fakeGitHub();
    const step = await act({
      github,
      comparison: 'y'.repeat(MAX_COMMENT_CHARS - (await overhead()) + 1),
    });

    expect(github.comments[0].body).toHaveLength(MAX_COMMENT_CHARS);
    expect(github.comments[0].body).toContain('is cut here');
    expect(step.summary()).toBeDefined();
  });

  // The cut falls at the last line break that fits. A first line that is longer than the room has
  // none, so the cut falls inside it, and the comment is full.
  it('is cut inside the line when no line break fits', async () => {
    const github = fakeGitHub();
    await act({ github, comparison: `${'z'.repeat(MAX_COMMENT_CHARS)}\nlast line` });

    const { body } = github.comments[0];
    expect(body).toHaveLength(MAX_COMMENT_CHARS);
    expect(body).toContain('z'.repeat(1000));
    expect(body).not.toContain('last line');
  });

  // The cut of a line with no line break falls on one half of a pair for one of the two prefixes.
  it.each(['', 'x'])(
    'is not cut between the halves of a pair of surrogates (prefix %j)',
    async (prefix) => {
      const github = fakeGitHub();
      await act({ github, comparison: `${prefix}${'😀'.repeat(40_000)}` });

      const { body } = github.comments[0];
      expect(body.length).toBeLessThanOrEqual(MAX_COMMENT_CHARS);
      expect(body.isWellFormed()).toBe(true);
      expect(body).toContain('😀');
    },
  );

  it('replaces the older, longer comment when the next comparison is short', async () => {
    const github = fakeGitHub();
    await act({ github, comparison: long });
    await act({ github, comparison: 'short' });

    expect(github.comments).toHaveLength(1);
    expect(github.comments[0].body).not.toContain('is cut here');
    expect(github.comments[0].body).toContain('short');
  });
});

describe('a marker that leaves little room in the comment', () => {
  // The longest run URL that GitHub makes: the server, an owner of 39 characters, a repository of
  // 100 and a run number of 20 digits. The notice of a cut holds it, so it is the worst case for
  // the room that the marker has to leave.
  const REPOSITORY = `${'o'.repeat(39)}/${'r'.repeat(100)}`;
  const LONGEST_RUN = {
    GITHUB_REPOSITORY: REPOSITORY,
    GITHUB_SERVER_URL: 'https://octo.ghe.com',
    GITHUB_RUN_ID: '9'.repeat(20),
  };
  const longest = 'm'.repeat(MAX_MARKER_CHARS);

  it('is accepted at the most characters, and the cut comment fits, with the notice, the commits and the start of the comparison', async () => {
    const github = fakeGitHub({ repository: REPOSITORY });
    await act({
      github,
      event: pullRequestEvent({ headRepo: REPOSITORY }),
      comparison: 'y'.repeat(2 * MAX_COMMENT_CHARS),
      env: { ...LONGEST_RUN, INPUT_MARKER: longest },
    });

    const { body } = github.comments[0];
    expect(body).toHaveLength(MAX_COMMENT_CHARS);
    expect(body.startsWith(`${longest}\n\n`)).toBe(true);
    expect(body).toContain('is cut here');
    expect(body).toContain(`/actions/runs/${'9'.repeat(20)})`);
    expect(body.endsWith('</sub>')).toBe(true);
    expect(body).toContain('y'.repeat(500));
  });

  // The comment holds the marker without the white space around it, so the count does not take it.
  it('is counted without the white space around it', async () => {
    const github = fakeGitHub();
    await act({ github, comparison: 'text', env: { INPUT_MARKER: `  ${longest}\n` } });

    expect(github.comments[0].body.startsWith(`${longest}\n\ntext`)).toBe(true);
  });

  // A marker as long as the whole limit once gave a cut comment of more than the limit.
  it.each([MAX_MARKER_CHARS + 1, MAX_COMMENT_CHARS])(
    'is refused at %i characters, before GitHub is asked anything, with the input named',
    async (length) => {
      const github = fakeGitHub();
      const { error } = await failure({
        github,
        comparison: 'y'.repeat(2 * MAX_COMMENT_CHARS),
        env: { INPUT_MARKER: 'm'.repeat(length) },
      });

      expect(error.message).toContain('The input "marker"');
      expect(error.message).toContain(`has ${length} characters`);
      expect(error.message).toContain(`the most is ${MAX_MARKER_CHARS}`);
      expect(github.requests).toEqual([]);
      expect(github.comments).toEqual([]);
    },
  );
});

describe('a pull request that the action leaves alone', () => {
  it('is no pull request at all: a push event gets a notice, and no request is made', async () => {
    const step = await act({
      eventName: 'push',
      event: { ref: 'refs/heads/main', repository: { full_name: 'octo/repo' } },
      comparison: 'text',
    });

    expect(step.requests).toEqual([]);
    expect(step.log()).toMatch(/^::notice::The "push" event has no pull request/);
    expect(step.output()).toBeUndefined();
  });

  it.each([
    ['a fork', 'someone/repo'],
    ['a deleted fork', null],
  ])(
    'is from %s: the read-only token gets a notice, and no request is made',
    async (_name, headRepo) => {
      const step = await act({
        event: pullRequestEvent({ headRepo }),
        comparison: 'text',
      });

      expect(step.requests).toEqual([]);
      expect(step.log()).toMatch(/^::notice::This pull request comes from a fork/);
      expect(step.output()).toBeUndefined();
    },
  );

  it('is from a fork under pull_request_target, whose token can write: the comment is posted', async () => {
    const github = fakeGitHub();
    await act({
      github,
      eventName: 'pull_request_target',
      event: pullRequestEvent({ headRepo: 'someone/repo' }),
      comparison: 'text',
    });

    expect(github.comments).toHaveLength(1);
  });

  it('is from the repository of the workflow, which GitHub names in another case', async () => {
    const github = fakeGitHub({ repository: 'Octo/Repo' });
    await act({ github, env: { GITHUB_REPOSITORY: 'Octo/Repo' }, comparison: 'text' });

    expect(github.comments).toHaveLength(1);
  });
});

describe('a comparison file that is missing', () => {
  it.each([
    ['is missing', undefined],
    ['is empty', ''],
    ['has only white space', ' \n\t\n'],
  ])('replaces the comment of an older push when the file %s', async (_name, comparison) => {
    const github = fakeGitHub({
      comments: [botComment(`${MARKER}\n\nan older push regressed`, { id: 5 })],
    });
    const step = await act({ github, comparison });

    const { body } = github.comments[0];
    expect(github.comments).toHaveLength(1);
    expect(body.startsWith(`${MARKER}\n\n`)).toBe(true);
    expect(body).toContain('Not compared: the compare step wrote no comparison.');
    expect(body).toContain('[the workflow run](https://github.test/octo/repo/actions/runs/1234)');
    expect(body).not.toContain('an older push regressed');
    expect(writes(step.requests).map(({ method }) => method)).toEqual(['PATCH']);
  });

  it('does not read a comparison when its path input is blank', async () => {
    const step = await act({ comparison: 'stale pass', env: { INPUT_FILE: '' } });
    expect(step.github.comments[0].body).toContain('Not compared');
    expect(step.github.comments[0].body).not.toContain('stale pass');
  });

  it('fails when the file cannot be read, and names it', async () => {
    const step = prepare({ comparison: 'text' });
    mkdirSync(join(step.dir, 'a-folder'));
    const folder = join(step.dir, 'a-folder');

    await expect(run({ ...step.env, INPUT_FILE: folder }, step.io)).rejects.toThrow(
      `Cannot read the file "${folder}"`,
    );
    expect(step.github.requests).toEqual([]);
  });
});

describe('a failure of the API', () => {
  const COMMENTS = '/repos/octo/repo/issues/7/comments';
  const PULL = '/repos/octo/repo/pulls/7';

  it.each([
    { status: 404, message: 'Not Found' },
    { status: 200, text: '{}' },
  ])('cannot publish when the current head cannot be verified (%j)', async (reply) => {
    const github = fakeGitHub({
      comments: [botComment(`${MARKER}\n\ncurrent verdict`)],
      failures: { [`GET ${PULL}`]: reply },
    });
    const step = await act({ github, comparison: 'unverified verdict' });
    expect(step.summary()).toBe('unverified verdict\n');
    expect(step.output()).toBeUndefined();
    expect(step.log()).toContain('::warning::');
    expect(step.log()).toContain(PULL);
    expect(writes(step.requests)).toEqual([]);
    expect(github.comments[0].body).toBe(`${MARKER}\n\ncurrent verdict`);
  });

  it('writes the bounded summary once when the current PR head cannot be verified', async () => {
    const comparison = `unverified verdict\n${'x'.repeat(1024 * 1024)}`;
    const github = fakeGitHub({ failures: { [`GET ${PULL}`]: { status: 404 } } });
    const step = await act({ github, comparison });
    const summary = step.summary();
    expect(summary.match(/unverified verdict/g)).toEqual(['unverified verdict']);
    expect(summary).toContain('does not upload a full-report artifact');
    expect(Buffer.byteLength(summary)).toBeLessThanOrEqual(1024 * 1024);
    expect(writes(step.requests)).toEqual([]);
  });

  it('preserves the full step summary when GitHub refuses a truncated comment', async () => {
    const comparison = '| comparison row |\n'.repeat(4000).trimEnd();
    const github = fakeGitHub({
      failures: { [`POST ${COMMENTS}`]: { status: 503, message: 'Unavailable' } },
    });
    const step = await failure({ github, comparison });

    expect(step.error.message).toContain('503: Unavailable');
    expect(step.summary()?.length).toBe(comparison.length + 1);
    expect(step.summary()).toBe(`${comparison}\n`);
    expect(step.output()).toBeUndefined();
  });

  it('fails the step with the message of GitHub, and tells how to give the token the right to write', async () => {
    const github = fakeGitHub({
      failures: {
        [`POST ${COMMENTS}`]: { status: 403, message: 'Resource not accessible by integration' },
      },
    });
    const { error, log } = await failure({ github, comparison: 'text' });

    expect(error.message).toBe(
      `GitHub answered POST ${COMMENTS} with 403: Resource not accessible by integration. The token cannot write pull requests: give the job "permissions: pull-requests: write". A pull request from a fork or from Dependabot has a read-only token.`,
    );
    expect(error.message).not.toContain(TOKEN);
    expect(log()).not.toContain(TOKEN);
  });

  it.each([
    ['the list of the comments', `GET ${COMMENTS}`, 500, 'Server Error', []],
    ['a new comment', `POST ${COMMENTS}`, 422, 'Validation Failed', []],
    [
      'the edit of a comment',
      'PATCH /repos/octo/repo/issues/comments/5',
      404,
      'Not Found',
      [botComment(`${MARKER}\n\nold`, { id: 5 })],
    ],
    [
      'a locked conversation',
      `POST ${COMMENTS}`,
      403,
      'Unable to create comment because issue is locked.',
      [],
    ],
  ])(
    'fails the step when GitHub refuses %s, with its message and nothing else to fix',
    async (_name, key, status, message, comments) => {
      const github = fakeGitHub({ comments, failures: { [key]: { status, message } } });
      const { error } = await failure({ github, comparison: 'text' });

      expect(error.message).toContain(`${key.split(' ')[0]} `);
      expect(error.message).toContain(`with ${status}: ${message}`);
      expect(error.message).not.toContain('permissions');
    },
  );

  it('fails the step with the start of an answer that is not JSON', async () => {
    const github = fakeGitHub({
      failures: { [`GET ${COMMENTS}`]: { status: 502, text: '<html>Bad gateway</html>' } },
    });
    const { error } = await failure({ github, comparison: 'text' });

    expect(error.message).toContain('with 502: <html>Bad gateway</html>');
  });

  // GitHub answered 2xx, so the status alone says nothing: the body must be what the action reads.
  it.each([
    [
      'a list of comments that is not a list',
      `GET ${COMMENTS}`,
      200,
      '{"message":"x"}',
      'a list of comments',
    ],
    [
      'a list of comments that is not JSON',
      `GET ${COMMENTS}`,
      200,
      '<html>proxy</html>',
      'a list of comments',
    ],
    [
      'a new comment without an html_url',
      `POST ${COMMENTS}`,
      201,
      '{"id":1}',
      'a comment with an html_url',
    ],
    ['a new comment with an empty body', `POST ${COMMENTS}`, 201, '', 'a comment with an html_url'],
  ])('fails the step, with the answer, for %s', async (_name, key, status, text, shape) => {
    const github = fakeGitHub({ failures: { [key]: { status, text } } });
    const step = await failure({ github, comparison: 'text' });

    // A list request carries its query, so the message is checked at both ends.
    expect(step.error.message.startsWith(`GitHub answered ${key}`)).toBe(true);
    expect(
      step.error.message.endsWith(
        `with ${status}, but the body is not ${shape}: ${text || 'empty'}.`,
      ),
    ).toBe(true);
    expect(step.output()).toBeUndefined();
    expect(step.log()).not.toContain('Posted the comment');
  });

  it('fails the step for an edited comment without an html_url', async () => {
    const github = fakeGitHub({
      comments: [botComment(`${MARKER}\n\nold`, { id: 5 })],
      failures: { 'PATCH /repos/octo/repo/issues/comments/5': { status: 200, text: '{}' } },
    });
    const { error } = await failure({ github, comparison: 'text' });

    expect(error.message).toBe(
      'GitHub answered PATCH /repos/octo/repo/issues/comments/5 with 200, but the body is not a comment with an html_url: {}.',
    );
  });

  it('fails the step when no answer comes, and names the request and the cause', async () => {
    const cause = new Error('connect ECONNREFUSED 127.0.0.1:443');
    const refuse = () => Promise.reject(new TypeError('fetch failed', { cause }));
    const { error } = await failure({ io: { fetch: refuse }, comparison: 'text' });

    expect(error.message).toBe('GET /user: fetch failed: connect ECONNREFUSED 127.0.0.1:443');
    expect(error.cause).toBeInstanceOf(TypeError);
  });

  // A real timer: the request waits for the limit that the test sets, and the fake `fetch` ends
  // like the real one when the signal fires.
  it('fails the step when an answer takes longer than the limit', async () => {
    const hang = (_url, { signal }) =>
      new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason));
      });
    const { error } = await failure({ io: { fetch: hang, timeoutMs: 20 }, comparison: 'text' });

    expect(error.message).toBe('GET /user: no answer within 20 ms');
  });

  it('fails the step when the token is refused while the comments are listed', async () => {
    const github = fakeGitHub({
      failures: { [`GET ${COMMENTS}`]: { status: 401, message: 'Bad credentials' } },
    });
    const { error } = await failure({ github, comparison: 'text' });

    expect(error.message).toContain('with 401: Bad credentials');
  });

  // `GET /user` is how the action learns whose comments it may edit. A token that no one can name
  // must not edit a comment, and a failure that is not the 403 of an app token is not an app token.
  it.each([
    ['the token is refused', 401, 'Bad credentials'],
    ['GitHub fails', 500, 'Server Error'],
    ['a limit is reached', 403, 'API rate limit exceeded'],
  ])(
    'fails the step before it lists or writes anything when %s on GET /user',
    async (_name, status, message) => {
      const github = fakeGitHub({
        comments: [botComment(`${MARKER}\n\nold`)],
        failures: { 'GET /user': { status, message } },
      });
      const { error } = await failure({ github, comparison: 'text' });

      expect(error.message).toBe(`GitHub answered GET /user with ${status}: ${message}.`);
      expect(github.requests.map(({ method, path }) => `${method} ${path}`)).toEqual(['GET /user']);
      expect(github.comments[0].body).toBe(`${MARKER}\n\nold`);
    },
  );
});

describe('the inputs and the environment of the step', () => {
  it.each([
    ['the marker is empty', { INPUT_MARKER: '' }, /"marker" must be one line/],
    ['the marker has two lines', { INPUT_MARKER: 'a\nb' }, /"marker" must be one line/],
    ['the token is empty', { INPUT_TOKEN: '' }, /"token" is empty/],
    ['the author is empty', { INPUT_AUTHOR: '' }, /"author" is empty/],
  ])('make the step fail when %s, before it asks GitHub anything', async (_name, env, message) => {
    const github = fakeGitHub();
    const { error } = await failure({ github, comparison: 'text', env });

    expect(error.message).toMatch(message);
    expect(github.requests).toEqual([]);
  });

  it('trims the marker, as the first line of the comment', async () => {
    const github = fakeGitHub();
    await act({ github, comparison: 'text', env: { INPUT_MARKER: `  ${MARKER}\n` } });

    expect(github.comments[0].body.startsWith(`${MARKER}\n\n`)).toBe(true);
  });

  it.each(['GITHUB_EVENT_PATH', 'GITHUB_REPOSITORY', 'GITHUB_EVENT_NAME', 'GITHUB_API_URL'])(
    'make the step fail without %s: this is no workflow',
    async (name) => {
      const github = fakeGitHub();
      const { error } = await failure({
        github,
        comparison: 'text',
        env: { [name]: undefined },
      });

      expect(error.message).toBe(
        `${name} is not set. Run this action in a GitHub Actions workflow.`,
      );
      expect(github.requests).toEqual([]);
    },
  );

  it('makes the step fail for a pull request without a valid number', async () => {
    const event = pullRequestEvent();
    event.pull_request.number = 'seven';
    const { error } = await failure({ event, comparison: 'text' });

    expect(error.message).toBe('The event has a pull request without a valid number.');
  });

  it('writes no output file when the runner has none', async () => {
    const github = fakeGitHub();
    const step = await act({ github, comparison: 'text', env: { GITHUB_OUTPUT: undefined } });

    expect(step.output()).toBeUndefined();
    expect(github.comments).toHaveLength(1);
  });
});

const summaryBudget = JSON.parse(
  readFileSync(
    new URL('../../spec/fixtures/cli/summary-byte-budget.json', import.meta.url),
    'utf8',
  ),
);
it.each(summaryBudget.cases)('caps the standalone UTF-8 summary: $name', async (row) => {
  const comparison = row.character.repeat(row.repeat) + row.suffix;
  const step = await act({ comparison });
  const summary = step.summary();
  expect(Buffer.byteLength(summary)).toBeLessThanOrEqual(summaryBudget.limit);
  expect(summary.endsWith('\n')).toBe(true);
  expect(summary).not.toContain('\uFFFD');
  expect(readFileSync(step.file, 'utf8')).toBe(comparison);
  if (row.cut) {
    expect(summary).toContain('does not upload a full-report artifact');
    expect(step.github.comments[0].body).not.toContain('has all of it');
  } else expect(summary).toBe(`${comparison}\n`);
});
