// Lints workflow files with actionlint: the syntax, the expressions and contexts, the permissions,
// and the inputs of local actions (`uses: ./action`). `pnpm test` runs it on the workflows of this
// repository (scripts/test/actionlint.test.mjs) and on the workflows that `trialkit init` writes
// (packages/cli/test/init-goldens.test.ts). CI installs a pinned release (check.yml), so a missing
// actionlint fails the check there: a lint that skips in CI would pass a workflow that nobody
// checked. On a developer's machine a missing actionlint skips the lint, with a notice.
//
//   node scripts/actionlint.mjs [workflow file...]   (no file: the workflows of this repository)
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { inCi } from './smoke-runtimes.mjs';

const repoRoot = join(import.meta.dirname, '..');

/** True for a finished call that exited with 0. */
const passed = ({ error, status }) => !error && status === 0;

/** What a failed call shows: its output, or the error of the spawn, or the exit code. */
function failureText({ error, status, stdout, stderr }) {
  const output = `${stdout ?? ''}${stderr ?? ''}`.trimEnd();
  if (output !== '') return output;
  return error ? error.message : `exit code ${status}`;
}

/**
 * Runs actionlint on `files` from `cwd`, and logs what it found. Returns true when it passed, and
 * also when it is not installed on a developer's machine. `shellcheck` and `pyflakes` are off: the
 * runner images float, and a lint that used the version that an image has would change a run that
 * nobody touched.
 */
export function lintWorkflows(
  files,
  { cwd = repoRoot, env = process.env, spawn = spawnSync, log = console.log } = {},
) {
  const options = { cwd, encoding: 'utf8' };
  const probe = spawn('actionlint', ['-version'], options);
  if (probe.error?.code === 'ENOENT') {
    const ci = inCi(env);
    log(
      ci
        ? '\u2717 actionlint: not installed, and the check in CI must run it'
        : '- actionlint: not installed, skipped',
    );
    return !ci;
  }
  if (!passed(probe)) {
    log(`\u2717 actionlint: ${failureText(probe)}`);
    return false;
  }
  const args = ['-no-color', '-shellcheck=', '-pyflakes=', ...files];
  const lint = spawn('actionlint', args, options);
  if (!passed(lint)) log(`\u2717 actionlint: ${failureText(lint)}`);
  return passed(lint);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  process.exitCode = lintWorkflows(process.argv.slice(2)) ? 0 : 1;
}
