// Copied into the packed install so both loaders resolve from the consumer's directory.
import { createRequire } from 'node:module';

function missingRequest(error, message) {
  if (error?.code === 'ERR_MODULE_NOT_FOUND') {
    return /^Cannot find package '([^']+)' imported from /.exec(message)?.[1];
  }
  if (error?.code === 'MODULE_NOT_FOUND') {
    return /^Cannot find module '([^']+)'(?:\r?\n|$)/.exec(message)?.[1];
  }
  return undefined;
}

const [kind, ...entries] = process.argv.slice(2);
const require = createRequire(import.meta.url);
const failures = [];
for (const name of entries) {
  try {
    if (kind === 'import') await import(name);
    else require(name);
  } catch (error) {
    const message = String(error?.message ?? error);
    failures.push({ name, missing: missingRequest(error, message), message });
  }
}
console.log(JSON.stringify(failures));
