const { readFileSync } = require('node:fs');
const { join } = require('node:path');

/** The causes of an error, nearest first. Jest copies can lose the error's name. */
function causesOf(cause, missingName) {
  const causes = [];
  for (let next = cause; next && causes.length < 5; next = next.cause) {
    causes.push(`${next.name ?? missingName}: ${next.message}`);
  }
  return causes;
}

/** A runner's installed package version in the fixture workspace. */
function version(dir, name) {
  return JSON.parse(readFileSync(join(dir, 'node_modules', name, 'package.json'), 'utf8')).version;
}

/** Vitest and Jest both shard by test file with the same argument. */
function shard(index, count) {
  return [`--shard=${index}/${count}`];
}

module.exports = { causesOf, version, shard };
