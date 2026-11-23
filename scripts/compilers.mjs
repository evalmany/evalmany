// Compiler discovery and failure handling shared by package and documentation checks.
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { execFile } from './child-process.mjs';

const requireHere = createRequire(import.meta.url);
const COMPILERS = ['typescript-5.4', 'typescript'];

/** The compilers: devDependencies of the root package. */
export function findCompilers() {
  return COMPILERS.map((name) => {
    let manifest;
    try {
      manifest = requireHere.resolve(`${name}/package.json`);
    } catch {
      throw new Error(`${name} is not installed: run pnpm install`);
    }
    const { version } = JSON.parse(readFileSync(manifest, 'utf8'));
    return { name, label: `TypeScript ${version}`, bin: join(dirname(manifest), 'bin', 'tsc') };
  });
}

/** A diagnostic or an output that is too long to show whole. */
export const clip = (text) => (text.length > 200 ? `${text.slice(0, 197)}...` : text);

/** A failed compiler process, distinguishing diagnostic exits from crashes and signals. */
export function toolExit(error) {
  const exited = typeof error.status === 'number';
  return {
    text: `${error.stdout ?? ''}${error.stderr ?? ''}`,
    failure: exited ? `exited with ${error.status}` : `was stopped (${error.code ?? error.signal})`,
    crashed: !(exited && [1, 2].includes(error.status)),
  };
}

/** A crash or a failure without diagnostics checked nothing, even if it printed partial results. */
export function describeToolFailure({ failure, crashed, found, text, label, hint = '' }) {
  if (!crashed && (failure === undefined || found > 0)) return undefined;
  const named = found === 0 ? ' and named no error' : ', so its errors do not count';
  return `${label} ${failure}${named}${found === 0 ? hint : ''}: ${clip(text.trim()) || '(no output)'}`;
}

/** Run tsc and return its diagnostics, process failure, crash status and output. */
export function compile(compiler, dir, timeoutMs) {
  const args = [compiler.bin, '-p', join(dir, 'tsconfig.json'), '--pretty', 'false'];
  args.push('--outDir', join(dir, `out-${compiler.name}`));
  const limit = timeoutMs === undefined ? {} : { timeout: timeoutMs };
  let result = { text: '', failure: undefined, crashed: false };
  try {
    execFile(process.execPath, args, { cwd: dir, encoding: 'utf8', stdio: 'pipe', ...limit });
  } catch (error) {
    result = toolExit(error);
  }
  const diagnostics = [];
  for (const line of result.text.split(/\r?\n/)) {
    const match = /^(?:(.+?\(\d+,\d+\)): )?error (TS\d+): (.*)$/.exec(line);
    if (match) diagnostics.push({ at: match[1], code: match[2], text: match[3] });
    else if (line.trim() !== '' && diagnostics.length > 0)
      diagnostics.at(-1).text += ` ${line.trim()}`;
  }
  return { diagnostics, ...result };
}
