// Run a repository gate pipeline without inherited live settings or credentials.
import { execFileSync, spawnSync } from 'node:child_process';

const [pipeline, ...scriptArgs] = process.argv.slice(2);
if (!pipeline) throw new Error('Usage: node scripts/run-offline.mjs "command" [args...]');

const paidSetting = /^TRIALKIT_|(?:API_KEY|_TOKEN|_SECRET|AUTH_TOKEN)$/i;
const env = Object.fromEntries(
  Object.entries(process.env).filter(([name]) => !paidSetting.test(name)),
);

// GitHub's default labels describe the event, not necessarily this checkout.
const { TRIALKIT_REPLAY_SHA: expected, TRIALKIT_REPLAY_REF: branch } = process.env;
if (expected) {
  const actual = execFileSync('git', ['rev-parse', 'HEAD'], { env, encoding: 'utf8' }).trim();
  if (actual !== expected) {
    throw new Error(`Expected replay revision ${expected}, but git checked out ${actual}`);
  }
  env.GITHUB_SHA = actual;
  if (branch) env.GITHUB_REF_NAME = branch;
  else delete env.GITHUB_REF_NAME;
}

const spawnOptions = { env, stdio: 'inherit', windowsHide: true };
const result =
  process.platform === 'win32' && scriptArgs.length > 0
    ? runWindows(pipeline, scriptArgs, spawnOptions)
    : spawnSync([pipeline, ...scriptArgs.map(quotePosix)].join(' '), {
        ...spawnOptions,
        shell: true,
      });
if (result.error) throw result.error;
process.exitCode = result.status ?? 1;

function quotePosix(arg) {
  return `'${arg.replaceAll("'", "'\\''")}'`;
}

function runWindows(command, args, options) {
  // Delayed expansion inserts each quoted argument after cmd parses operators and percent signs.
  const references = args.map((arg, index) => {
    const name = `RUN_OFFLINE_ARG_${index}`;
    options.env[name] = `"${arg.replace(/(\\*)"/g, '$1$1\\"').replace(/\\+$/, '$&$&')}"`;
    return `!${name}!`;
  });
  const shell = process.env.ComSpec ?? 'cmd.exe';
  const line = `"${command} ${references.join(' ')}"`;
  return spawnSync(shell, ['/d', '/s', '/v:on', '/c', line], {
    ...options,
    windowsVerbatimArguments: true,
  });
}
