// The pull-request comment action (action.yml). It posts the Markdown that `evalmany compare` wrote
// as one comment of the pull request, and edits that comment on each later run.
//
// The whole action is this file. It has no dependency: `fetch` and `node:` modules only, so a user
// who pins the action reads one file before giving it a token that can write pull requests. `run`
// takes the environment and `fetch` as arguments, so its tests need no network and no token
// (scripts/test/action-*.test.mjs).
import { appendFile, readFile } from 'node:fs/promises';

/** The name in the text of the action. A test keeps it in step with the default marker of action.yml. */
export const BRAND = 'evalmany';

/** GitHub refuses a comment of more characters than this (HTTP 422, "Body is too long"). */
export const MAX_COMMENT_CHARS = 65_536;
const MAX_SUMMARY_BYTES = 1024 * 1024;

/**
 * Minimum space reserved after the marker for the comparison, truncation notice, commit line, and
 * blank lines so a long marker cannot push the final comment past `MAX_COMMENT_CHARS`.
 */
const MIN_ROOM_CHARS = 1_024;

/** The longest marker. `readInputs` refuses a longer one; the README and action.yml name this number. */
export const MAX_MARKER_CHARS = MAX_COMMENT_CHARS - MIN_ROOM_CHARS;

/** The most comments that one request lists. */
const PAGE_SIZE = 100;
const REQUEST_TIMEOUT_MS = 30_000;
const API_VERSION = '2022-11-28';

/** The message of the 403 of GitHub for a token that has no right to a call, such as `GET /user` for an app token. */
const NOT_ACCESSIBLE = 'Resource not accessible by integration';

/** The value of a variable that the runner sets. Without it, this is not a workflow. */
function requireEnv(env, name) {
  const value = env[name];
  if (value === undefined || value === '') {
    throw new Error(`${name} is not set. Run this action in a GitHub Actions workflow.`);
  }
  return value;
}

/** The inputs of the step, checked. A JavaScript action gets the input `x` as the variable `INPUT_X`. */
function readInputs(env) {
  const file = (env.INPUT_FILE ?? '').trim();
  const marker = (env.INPUT_MARKER ?? '').trim();
  const token = (env.INPUT_TOKEN ?? '').trim();
  const author = (env.INPUT_AUTHOR ?? '').trim();
  if (marker === '' || /[\r\n]/.test(marker)) {
    throw new Error('The input "marker" must be one line that is not empty.');
  }
  if (marker.length > MAX_MARKER_CHARS) {
    throw new Error(
      `The input "marker" has ${marker.length} characters, and the most is ${MAX_MARKER_CHARS}. A comment holds ${MAX_COMMENT_CHARS} characters, and the marker must leave ${MIN_ROOM_CHARS} of them for the comparison.`,
    );
  }
  if (token === '') {
    throw new Error('The input "token" is empty. Give a token that can write pull requests.');
  }
  if (author === '') {
    throw new Error(
      'The input "author" is empty. Name the account that wrote the comments, such as "github-actions[bot]".',
    );
  }
  return { file, marker, token, author };
}

/**
 * The pull request of the event: its number, the commits of its head and base, and the repository
 * of its head. `undefined` for an event without a pull request, such as a push.
 */
function pullRequestOf(event) {
  const pull = event.pull_request;
  if (pull === undefined || pull === null) return undefined;
  if (!Number.isInteger(pull.number) || pull.number < 1) {
    throw new Error('The event has a pull request without a valid number.');
  }
  return {
    number: pull.number,
    headSha: pull.head?.sha,
    baseSha: pull.base?.sha,
    headRepository: pull.head?.repo?.full_name,
  };
}

/**
 * Why the action leaves the pull request alone, or `undefined`. A pull request from a fork gets a
 * read-only token under `pull_request` (a deleted fork has no head repository). `pull_request_target`
 * has a token that can write, so the action goes on.
 */
function skipReason(pull, { eventName, repository }) {
  if (pull === undefined) {
    return `The "${eventName}" event has no pull request: there is nothing to comment on.`;
  }
  const fromFork = pull.headRepository?.toLowerCase() !== repository.toLowerCase();
  if (fromFork && eventName === 'pull_request') {
    return 'This pull request comes from a fork. Its token is read-only, so the comment is skipped.';
  }
  return undefined;
}

/** The Markdown of the file, or `undefined` when no usable file was supplied. */
async function readComparison(file) {
  if (file === '') return undefined;
  let text;
  try {
    text = await readFile(file, 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT') return undefined;
    throw new Error(`Cannot read the file "${file}": ${error.message}`, { cause: error });
  }
  const markdown = text.trim();
  return markdown === '' ? undefined : markdown;
}

/** The text for a comparison that does not exist: the comment must not keep the result of an older push. */
const notCompared = (runUrl) =>
  `## ${BRAND} compare\n\nNot compared: the compare step wrote no comparison. See [the workflow run](${runUrl}).`;

/** The line under the comparison that names the commits: a reader sees which push the comment is about. */
function footerOf({ headSha, baseSha }) {
  if (!(headSha && baseSha)) return '';
  return `<sub>This pull request (\`${headSha.slice(0, 7)}\`) against its base (\`${baseSha.slice(0, 7)}\`).</sub>`;
}

/** The blocks that are not empty, with a blank line between them. */
const joinBlocks = (blocks) => blocks.filter((block) => block !== '').join('\n\n');

const isHighSurrogate = (unit) => unit >= 0xd800 && unit <= 0xdbff;

/**
 * The start of `text`, at most `limit` UTF-16 units long: whole lines when it can be, and never
 * half of a surrogate pair (GitHub counts characters, and a lone half is not valid text).
 */
function cutAtLine(text, limit) {
  if (limit <= 0) return '';
  const end = isHighSurrogate(text.charCodeAt(limit - 1)) ? limit - 1 : limit;
  const lineEnd = text.slice(0, end + 1).lastIndexOf('\n');
  return text.slice(0, lineEnd > 0 ? lineEnd : end);
}

/** A summary has its own UTF-8 byte limit, including the final newline and truncation notice. */
function stepSummary(comparison) {
  const text = `${comparison}\n`;
  if (Buffer.byteLength(text) <= MAX_SUMMARY_BYTES) return { text, cut: false };
  const notice =
    "\n\nSummary truncated to GitHub's 1 MiB limit. This action does not upload a full-report artifact; publish the comparison file separately.\n";
  const room = MAX_SUMMARY_BYTES - Buffer.byteLength(notice);
  const buffer = Buffer.allocUnsafe(room);
  const written = buffer.write(comparison, 0, room, 'utf8');
  let prefix = buffer.toString('utf8', 0, written);
  const line = prefix.lastIndexOf('\n');
  if (line > 0) prefix = prefix.slice(0, line);
  return { text: prefix + notice, cut: true };
}

/** A bounded comment, with a notice that accurately describes the separate step summary. */
function commentBody({ marker, comparison, footer, runUrl, summaryCut }) {
  const whole = joinBlocks([marker, comparison, footer]);
  if (whole.length <= MAX_COMMENT_CHARS) return { body: whole, cut: false };
  const notice = summaryCut
    ? `The comparison is longer than a comment or step summary can hold. See [the workflow run](${runUrl}) for the truncated summary. This action does not upload a full-report artifact.`
    : `The comparison is longer than a comment can hold, so it is cut here. The summary of [the workflow run](${runUrl}) has all of it.`;
  const room = MAX_COMMENT_CHARS - joinBlocks([marker, notice, footer]).length - 2;
  return { body: joinBlocks([marker, cutAtLine(comparison, room), notice, footer]), cut: true };
}

/** The JSON of an answer, or `undefined` for a text that is not JSON (the error page of a proxy). */
function parseJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function describeFailure(error, timeoutMs) {
  if (error?.name === 'TimeoutError') return `no answer within ${timeoutMs} ms`;
  const cause = error?.cause?.message;
  const message = String(error?.message ?? error);
  return cause ? `${message}: ${cause}` : message;
}

/** One request. It resolves with the status and the answer for any status, and rejects when no answer came. */
async function send(api, method, path, body) {
  try {
    const response = await api.fetch(`${api.url}${path}`, {
      method,
      headers: {
        Accept: 'application/vnd.github+json',
        Authorization: `Bearer ${api.token}`,
        'Content-Type': 'application/json',
        'User-Agent': `${BRAND}-comment-action`,
        'X-GitHub-Api-Version': API_VERSION,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(api.timeoutMs),
    });
    const text = await response.text();
    return { status: response.status, text, data: parseJson(text) };
  } catch (error) {
    throw new Error(`${method} ${path}: ${describeFailure(error, api.timeoutMs)}`, {
      cause: error,
    });
  }
}

/** What GitHub said about a request that it did not accept, and what to do when the token is the cause. */
function refusal(method, path, status, reason) {
  const hint =
    status === 403 && reason === NOT_ACCESSIBLE
      ? ' The token cannot write pull requests: give the job "permissions: pull-requests: write". A pull request from a fork or from Dependabot has a read-only token.'
      : '';
  return `GitHub answered ${method} ${path} with ${status}: ${reason || 'no message'}.${hint}`;
}

/** What the action reads from the answer of GitHub: how to tell it, and whether a body is of that shape. */
const COMMENT_LIST = { name: 'a list of comments', accepts: Array.isArray };
const COMMENT = {
  name: 'a comment with an html_url',
  accepts: (data) => typeof data?.html_url === 'string',
};

/**
 * The data of an answer with a 2xx status. Another status is an error that says what GitHub said,
 * and so is a body that is not of the `shape` that the caller reads.
 */
async function request(api, method, path, body, shape) {
  const { status, text, data } = await send(api, method, path, body);
  if (status < 200 || status >= 300)
    throw new Error(refusal(method, path, status, data?.message ?? text.slice(0, 200)));
  if (shape?.accepts(data) === false)
    throw new Error(
      `GitHub answered ${method} ${path} with ${status}, but the body is not ${shape.name}: ${text.slice(0, 200) || 'empty'}.`,
    );
  return data;
}

/**
 * The login of the account that wrote the comments of this action, the only ones that it edits.
 * A user token writes as its user, and `GET /user` names it. A token of an app (`github.token` is
 * one) has no user: GitHub answers 403 "Resource not accessible by integration", and the account is
 * the `author` input. Any other answer is an error: 401 and 500 say nothing about the account. The
 * type of an account proves nothing, because another app, or a user, can write a comment that
 * starts with the marker.
 */
async function ownerOf(api, author) {
  const { status, text, data } = await send(api, 'GET', '/user');
  if (status === 200 && typeof data?.login === 'string') return data.login;
  const reason = data?.message ?? text.slice(0, 200);
  if (status === 403 && reason === NOT_ACCESSIBLE) return author;
  throw new Error(refusal('GET', '/user', status, reason));
}

const firstLine = (text) => (text ?? '').split('\n', 1)[0].trim();

/** A login has no case on GitHub: `Octo-App[bot]` and `octo-app[bot]` are one account. */
const sameLogin = (login, other) => login?.toLowerCase() === other.toLowerCase();

/** The first comment of the pull request that the owner wrote and whose first line is the marker. */
async function findComment(api, { path, marker, owner }) {
  for (let page = 1; ; page += 1) {
    const comments = await request(
      api,
      'GET',
      `${path}?per_page=${PAGE_SIZE}&page=${page}`,
      undefined,
      COMMENT_LIST,
    );
    const found = comments.find(
      (comment) => sameLogin(comment.user?.login, owner) && firstLine(comment.body) === marker,
    );
    if (found !== undefined) return found;
    if (comments.length < PAGE_SIZE) return undefined;
  }
}

/** Updates or posts the comment only if its verdict still represents the current PR head. */
async function saveComment(api, { repository, number, headSha, marker, author, body }) {
  const issues = `/repos/${repository}/issues`;
  const owner = await ownerOf(api, author);
  const existing = await findComment(api, { path: `${issues}/${number}/comments`, marker, owner });
  const pullPath = `/repos/${repository}/pulls/${number}`;
  let currentHead;
  try {
    currentHead = (await request(api, 'GET', pullPath))?.head?.sha;
  } catch (error) {
    return { headError: error.message };
  }
  if (typeof currentHead !== 'string' || currentHead === '') {
    return { headError: `GitHub answered GET ${pullPath} without a current head SHA.` };
  }
  if (currentHead !== headSha) return undefined;
  if (existing !== undefined) {
    const comment = await request(
      api,
      'PATCH',
      `${issues}/comments/${existing.id}`,
      { body },
      COMMENT,
    );
    return { verb: 'Updated', comment, owner };
  }
  const comment = await request(api, 'POST', `${issues}/${number}/comments`, { body }, COMMENT);
  return { verb: 'Posted', comment, owner };
}

/** Appends to a file that the runner reads (`GITHUB_OUTPUT`, `GITHUB_STEP_SUMMARY`), when there is one. */
async function appendTo(file, text) {
  if (file) await appendFile(file, text);
}

/** A workflow command: the runner shows the message as an annotation of the run. */
const command = (level, message) =>
  `::${level}::${message.replaceAll('%', '%25').replaceAll('\r', '%0D').replaceAll('\n', '%0A')}\n`;

/**
 * Posts or updates the comment. `env` holds the variables of the runner and the inputs. `io` has
 * `fetch`, `write` (the log of the step) and, for a test, `timeoutMs`. It rejects with a message
 * when the step must fail.
 */
export async function run(env, io) {
  const inputs = readInputs(env);
  const eventName = requireEnv(env, 'GITHUB_EVENT_NAME');
  const repository = requireEnv(env, 'GITHUB_REPOSITORY');
  const event = JSON.parse(await readFile(requireEnv(env, 'GITHUB_EVENT_PATH'), 'utf8'));
  const pull = pullRequestOf(event);
  const skip = skipReason(pull, { eventName, repository });
  if (skip !== undefined) {
    io.write(command('notice', skip));
    return;
  }
  if (typeof pull.headSha !== 'string' || pull.headSha === '') {
    throw new Error('The event has a pull request without a head SHA.');
  }
  const runUrl = `${requireEnv(env, 'GITHUB_SERVER_URL')}/${repository}/actions/runs/${requireEnv(env, 'GITHUB_RUN_ID')}`;
  const comparison = (await readComparison(inputs.file)) ?? notCompared(runUrl);
  const summary = stepSummary(comparison);
  const { body, cut } = commentBody({
    marker: inputs.marker,
    comparison,
    footer: footerOf(pull),
    runUrl,
    summaryCut: summary.cut,
  });
  if (cut) await appendTo(env.GITHUB_STEP_SUMMARY, summary.text);
  const api = {
    fetch: io.fetch,
    url: requireEnv(env, 'GITHUB_API_URL').replace(/\/+$/, ''),
    token: inputs.token,
    timeoutMs: io.timeoutMs ?? REQUEST_TIMEOUT_MS,
  };
  const saved = await saveComment(api, {
    repository,
    number: pull.number,
    headSha: pull.headSha,
    marker: inputs.marker,
    author: inputs.author,
    body,
  });
  if (saved === undefined) {
    io.write(
      command(
        'notice',
        'This workflow run is no longer the current head of the pull request. The comment is unchanged.',
      ),
    );
    return;
  }
  if ('headError' in saved) {
    if (!cut) await appendTo(env.GITHUB_STEP_SUMMARY, summary.text);
    io.write(
      command(
        'warning',
        `Cannot verify the current PR head. The comment is unchanged. ${saved.headError}`,
      ),
    );
    return;
  }
  const { verb, comment, owner } = saved;
  await appendTo(env.GITHUB_OUTPUT, `url=${comment.html_url}\n`);
  io.write(`${verb} the comment: ${comment.html_url}\n`);
  if (
    verb === 'Posted' &&
    typeof comment.user?.login === 'string' &&
    !sameLogin(comment.user.login, owner)
  ) {
    io.write(
      command(
        'warning',
        `The comment was written by ${comment.user.login}, but the expected author is ${owner}. The next run cannot find it; set the author input to ${comment.user.login}.`,
      ),
    );
  }
}

async function main() {
  const write = (text) => process.stdout.write(text);
  try {
    await run(process.env, { fetch, write });
  } catch (error) {
    write(command('error', error instanceof Error ? error.message : String(error)));
    process.exitCode = 1;
  }
}

// The runner starts this file as the entry point (`node comment.mjs`), and `import.meta.main` is
// true. A test imports the file, where it is false. A runtime without `import.meta.main` (before
// Node.js 22.18 and 24.2) has `undefined`, and the action runs: an action that quietly does
// nothing would pass without a comment.
if (import.meta.main !== false) await main();
