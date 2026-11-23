// Keep Node-launched descendants in the supervisor's process group. Propagate this preload even
// when a worker supplies a replacement environment; otherwise its own children could detach.
const childProcess = require('node:child_process');
const { syncBuiltinESMExports } = require('node:module');

const option = `--require="${__filename.replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"`;
function withPreload(value = '') {
  return value.includes(option) ? value : `${value} ${option}`.trim();
}

const spawn = childProcess.ChildProcess.prototype.spawn;
childProcess.ChildProcess.prototype.spawn = function supervisedSpawn(options) {
  options.detached = false;
  const index = options.envPairs.findIndex((entry) => entry.startsWith('NODE_OPTIONS='));
  if (index < 0) options.envPairs.push(`NODE_OPTIONS=${option}`);
  else options.envPairs[index] = `NODE_OPTIONS=${withPreload(options.envPairs[index].slice(13))}`;
  return spawn.call(this, options);
};

function supervisedOptions(options) {
  const original = typeof options === 'string' ? { encoding: options } : options;
  const env = { ...(original?.env ?? process.env) };
  env.NODE_OPTIONS = withPreload(env.NODE_OPTIONS);
  return { ...original, detached: false, env };
}

for (const name of ['spawnSync', 'execFileSync']) {
  const original = childProcess[name];
  childProcess[name] = function supervisedSync(file, args, options) {
    if (!Array.isArray(args)) return original.call(this, file, supervisedOptions(args));
    return original.call(this, file, args, supervisedOptions(options));
  };
}
const execSync = childProcess.execSync;
childProcess.execSync = function supervisedExecSync(command, options) {
  return execSync.call(this, command, supervisedOptions(options));
};
syncBuiltinESMExports();
