// A fake of the part of the GitHub REST API that the comment action uses (action/comment.mjs): the
// comments of one pull request, and `GET /user`. `answer` handles one request. `fetch` is a `fetch`
// function for the unit tests, and `serve` is a local HTTP server for the tests that start the
// action as a process. Both keep the requests in `requests`, and the comments in `comments`.
import { createServer } from 'node:http';

/** The author of a comment that the token of a workflow writes (`github.token`). */
export const BOT = { login: 'github-actions[bot]', type: 'Bot' };

const NOT_ACCESSIBLE = 'Resource not accessible by integration';

/**
 * A fake API for the pull request `number` of `repository`.
 *
 * - `headSha`: the current pull request head returned by `GET /pulls/{number}`.
 * - `comments`: the comments that exist, as `{ body, user, id? }`; the fake adds `id` and `html_url`.
 * - `user`: the login that `GET /user` answers; without it the answer is 403, as for `github.token`.
 * - `failures`: answers to refuse, by `"METHOD /path"`, as `{ status, message }` or `{ status, text }`.
 */
export function fakeGitHub({
  repository = 'octo/repo',
  number = 7,
  headSha = 'a1b2c3d4e5f6a7b8c9d0a1b2c3d4e5f6a7b8c9d0',
  comments = [],
  user,
  failures = {},
} = {}) {
  const requests = [];
  let nextId = 1000;
  const stored = [];
  const store = ({ id = nextId++, body, user: author }) => {
    const comment = {
      id,
      body,
      user: author,
      html_url: `https://github.test/${repository}/pull/${number}#issuecomment-${id}`,
    };
    stored.push(comment);
    return comment;
  };
  for (const comment of comments) store(comment);

  const list = `/repos/${repository}/issues/${number}/comments`;
  const editPath = new RegExp(`^/repos/${repository}/issues/comments/(\\d+)$`);

  const json = (status, data) => ({ status, text: JSON.stringify(data) });
  const notFound = () => json(404, { message: 'Not Found' });

  function page({ query }) {
    const size = Number(query.per_page);
    const start = (Number(query.page) - 1) * size;
    return json(200, stored.slice(start, start + size));
  }

  function edit({ path, body }) {
    const target = editPath.exec(path);
    const found = target && stored.find((comment) => comment.id === Number(target[1]));
    if (!found) return notFound();
    found.body = body.body;
    return json(200, found);
  }

  const routes = {
    'GET /user': () =>
      user === undefined ? json(403, { message: NOT_ACCESSIBLE }) : json(200, { login: user }),
    [`GET /repos/${repository}/pulls/${number}`]: () => json(200, { head: { sha: headSha } }),
    [`GET ${list}`]: page,
    [`POST ${list}`]: ({ body }) => json(201, store({ body: body.body, user: BOT })),
  };

  function route(request) {
    const handler = routes[`${request.method} ${request.path}`];
    if (handler) return handler(request);
    return request.method === 'PATCH' ? edit(request) : notFound();
  }

  /** The answer to one request: `{ status, text }`. */
  function answer(request) {
    requests.push(request);
    const failure = failures[`${request.method} ${request.path}`];
    if (failure === undefined) return route(request);
    return failure.text === undefined
      ? json(failure.status, { message: failure.message })
      : { status: failure.status, text: failure.text };
  }

  /** The same as the global `fetch`, for the URLs of this API. */
  async function fakeFetch(url, init = {}) {
    const { pathname, searchParams } = new URL(url);
    const reply = answer({
      method: init.method ?? 'GET',
      path: pathname,
      query: Object.fromEntries(searchParams),
      headers: init.headers ?? {},
      body: init.body === undefined ? undefined : JSON.parse(init.body),
    });
    return new Response(reply.text, { status: reply.status });
  }

  /** Starts a server on a free port of the local machine. `close` stops it. */
  async function serve() {
    const server = createServer((req, res) => {
      const chunks = [];
      req.on('data', (chunk) => chunks.push(chunk));
      req.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        const { pathname, searchParams } = new URL(req.url, 'http://127.0.0.1');
        const reply = answer({
          method: req.method,
          path: pathname,
          query: Object.fromEntries(searchParams),
          headers: req.headers,
          body: text === '' ? undefined : JSON.parse(text),
        });
        res.writeHead(reply.status, { 'Content-Type': 'application/json' });
        res.end(reply.text);
      });
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    return {
      url: `http://127.0.0.1:${server.address().port}`,
      close: () =>
        new Promise((resolve, reject) =>
          server.close((error) => (error ? reject(error) : resolve())),
        ),
    };
  }

  return { comments: stored, requests, fetch: fakeFetch, serve };
}
