// Run a repository gate pipeline without inherited live settings or credentials.
import { execFileSync, spawnSync } from 'node:child_process';

const [pipeline, ...scriptArgs] = process.argv.slice(2);
if (!pipeline) throw new Error('Usage: node scripts/run-offline.mjs "command" [args...]');

const paidSetting = /^EVALMANY_|(?:API_KEY|_TOKEN|_SECRET|AUTH_TOKEN)$/i;
const env = {};
for (const [name, value] of Object.entries(process.env)) {
  // Drop every spelling. A quoted --import can survive filtering, and pnpm can restore
  // NODE_OPTIONS from either npm_config_node_options or PNPM_CONFIG_NODE_OPTIONS.
  if (/^(?:node_options|(?:npm|pnpm)_config_node_options)$/i.test(name)) continue;
  if (!paidSetting.test(name)) env[name] = value;
  // A blank credential stays set, so a later dotenv load cannot fill it in.
  else if (!name.toUpperCase().startsWith('EVALMANY_')) env[name] = '';
}
env.npm_config_node_options = '';
// Pin the switches examples read. Deleting them lets loadEnvFile set them again.
env.EVALMANY_LIVE = '0';
env.EVALMANY_RECORD = '0';
env.EVALMANY_CASSETTES = 'replay';
env.EVALMANY_OFFLINE = '1';

// GitHub's default labels describe the event, not necessarily this checkout.
const { EVALMANY_REPLAY_SHA: expected, EVALMANY_REPLAY_REF: branch } = process.env;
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
