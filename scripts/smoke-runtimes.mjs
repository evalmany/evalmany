// The part of smoke.mjs that runs the same file in Bun and in Deno, so that a test can call it with
// a fake `spawn`.
import { spawnSync } from 'node:child_process';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';

// A healthy run takes about a second. Bun 1.3 does not exit while a top-level await waits for a
// timer that does not keep the process alive: it hangs until this timeout.
const CHILD_TIMEOUT_MS = 30_000;

/** True in CI: the variable `CI` is set, and not to `0` or `false`. */
export function inCi(env = process.env) {
  return !['', '0', 'false'].includes(env.CI ?? '');
}

/** The Bun binary. `BUN_BIN` points at a version other than the one on `PATH`. */
function bunBinary(env) {
  return env.BUN_BIN !== undefined && env.BUN_BIN !== '' ? env.BUN_BIN : 'bun';
}

/** `node_modules` path of a package name, scoped or not. */
function modulesPath(modules, name) {
  const parts = name.split('/');
  return join(modules, ...parts);
}

/** The package directory that contains `file`. */
function packageRoot(file) {
  let dir = dirname(file);
  for (;;) {
    if (existsSync(join(dir, 'package.json'))) return dir;
    const parent = dirname(dir);
    if (parent === dir) return dir;
    dir = parent;
  }
}

/**
 * Copies one installed package and the packages it depends on. `dereference` follows pnpm's
 * links, so the scratch folder holds the files and does not point back at the repo.
 */
function copyClosure(specifier, fromFile, destModules, seen) {
  const req = createRequire(fromFile);
  let resolved;
  try {
    resolved = req.resolve(specifier);
  } catch {
    return;
  }
  const root = packageRoot(resolved);
  const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  if (seen.has(manifest.name)) return;
  seen.add(manifest.name);
  const dest = modulesPath(destModules, manifest.name);
  mkdirSync(dirname(dest), { recursive: true });
  cpSync(root, dest, { recursive: true, dereference: true });
  // Installed peers too (`ai` needs `zod`); `copyClosure` skips a peer it cannot resolve.
  const deps = { ...manifest.dependencies, ...manifest.peerDependencies };
  for (const dep of Object.keys(deps)) {
    copyClosure(dep, join(root, 'package.json'), destModules, seen);
  }
}

/** Quoted names in `text` that are peers. This catches `requireFromModule('smol-toml')`. */
function peerLiterals(text, peers) {
  const found = new Set();
  for (const match of text.matchAll(/['"]([^'"]+)['"]/g)) {
    const parts = match[1].split('/');
    const name = parts.slice(0, parts[0].startsWith('@') ? 2 : 1).join('/');
    if (peers.has(name)) found.add(name);
  }
  return found;
}

/** Relative imports of one reached file, and the peers that file names. */
function followFile(file, peers, used, seenFiles) {
  let real;
  try {
    real = realpathSync.native(file);
  } catch {
    return [];
  }
  if (seenFiles.has(real)) return [];
  seenFiles.add(real);
  let text;
  try {
    text = readFileSync(real, 'utf8');
  } catch {
    return [];
  }
  for (const name of peerLiterals(text, peers)) used.add(name);
  const next = [];
  const fromFile = createRequire(real);
  for (const match of text.matchAll(
    /(?:from\s+|import\s*\(\s*|require\s*\(\s*)['"](\.[^'"]+)['"]/g,
  )) {
    try {
      next.push(fromFile.resolve(match[1]));
    } catch {
      // The build names a file this runtime does not load.
    }
  }
  return next;
}

function resolvedWorkspaceSpecs(entryFile) {
  const pending = [];
  const fromEntry = createRequire(entryFile);
  for (const match of readFileSync(entryFile, 'utf8').matchAll(/@trialkit\/[A-Za-z0-9_./-]+/g)) {
    try {
      pending.push(fromEntry.resolve(match[0]));
    } catch {
      // A subpath that is not installed is the smoke's own failure, not this copy's.
    }
  }
  return pending;
}

/** Peers the smoke file and its relative imports name; unused SDK and runner peers stay out. */
function peersUsedBy(entryFile, peers) {
  const used = peerLiterals(readFileSync(entryFile, 'utf8'), peers);
  const pending = resolvedWorkspaceSpecs(entryFile);
  const seenFiles = new Set();
  while (pending.length > 0) pending.push(...followFile(pending.pop(), peers, used, seenFiles));
  return used;
}

/** A junction to the real directory. A pnpm link is relative and would break in a scratch folder. */
function linkReal(src, dest) {
  if (existsSync(dest)) return;
  mkdirSync(dirname(dest), { recursive: true });
  symlinkSync(realpathSync.native(src), dest, 'junction');
}

/** Links one scoped dependency directory, skipping names in `ownNames`. */
function linkScope(src, scope, destModules, ownNames) {
  for (const child of readdirSync(src)) {
    const name = `${scope}/${child}`;
    if (ownNames.has(name)) continue;
    linkReal(join(src, child), modulesPath(destModules, name));
  }
}

/**
 * Links every dependency of the repo except the workspace packages. A name in `ownNames` is
 * skipped so the caller can put a copy there.
 */
function linkDependencies(repoModules, destModules, ownNames) {
  for (const entry of readdirSync(repoModules, { withFileTypes: true })) {
    if (entry.name.startsWith('.')) continue;
    const src = join(repoModules, entry.name);
    if (entry.name.startsWith('@')) {
      linkScope(src, entry.name, destModules, ownNames);
      continue;
    }
    if (ownNames.has(entry.name)) continue;
    if (!(entry.isDirectory() || entry.isSymbolicLink())) continue;
    linkReal(src, join(destModules, entry.name));
  }
}

/**
 * A scratch folder whose `node_modules` is the built workspace plus the repo's other packages.
 *
 * Bun applies the `paths` of `packages/<name>/tsconfig.json` to files under that package, including
 * `dist`, so a smoke run from this repo loads the source of the other packages and fails on
 * `./parser.cjs`, which only the build has. A junction back to `packages/<name>` does not help: Bun
 * realpaths it and finds that tsconfig. A copy of `package.json` and `dist`, outside the repo, has
 * no `paths`, so Bun resolves packages as an install does. Nothing is written into `dist`.
 * `--tsconfig-override` also loads `dist`, and on Bun 1.3 on Windows it prints "Internal error:
 * directory mismatch" after a run that exits 0.
 *
 * Peers the smoke names (`yaml`, `smol-toml`, and the same kind of import) are copied the same
 * way. A junction is not enough for those: Bun 1.3.14 on this machine resolved `smol-toml` from a
 * `node_modules` above the scratch folder, which CI does not have, and resolved `yaml` through a
 * junction back into the repo. Both are outside the scratch folder.
 *
 * The caller deletes the scratch folder. A killed run leaves it in the temp directory, not in a
 * package that `pnpm pack` ships.
 */
function copyWorkspacePackages(repoRoot, modules) {
  const ownNames = new Set();
  const rootManifest = join(repoRoot, 'package.json');
  const root = JSON.parse(readFileSync(rootManifest, 'utf8'));
  const peers = new Set(Object.keys({ ...root.dependencies, ...root.devDependencies }));
  const peerFrom = new Map([...peers].map((name) => [name, rootManifest]));
  for (const entry of readdirSync(join(repoRoot, 'packages'), { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const src = join(repoRoot, 'packages', entry.name);
    const manifestPath = join(src, 'package.json');
    if (!existsSync(manifestPath)) continue;
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
    ownNames.add(manifest.name);
    if (manifest.private === true) continue; // `studio` is not published, so the smoke does not load it
    for (const name of Object.keys(manifest.peerDependencies ?? {})) {
      peers.add(name);
      if (!peerFrom.has(name)) peerFrom.set(name, manifestPath);
    }
    const dest = modulesPath(modules, manifest.name);
    mkdirSync(dest, { recursive: true });
    cpSync(manifestPath, join(dest, 'package.json'));
    const dist = join(src, 'dist');
    if (existsSync(dist)) cpSync(dist, join(dest, 'dist'), { recursive: true });
  }
  return { ownNames, peers, peerFrom };
}

function copyUsedPeers(entryFile, modules, ownNames, peers, peerFrom) {
  const seen = new Set(ownNames);
  for (const name of peersUsedBy(entryFile, peers)) {
    if (ownNames.has(name)) continue;
    const fromFile = peerFrom.get(name);
    if (fromFile !== undefined) copyClosure(name, fromFile, modules, seen);
  }
}

export function bunInstallOutsideRepo(repoRoot, entryFile) {
  // `tmpdir()` on a Windows runner is an 8.3 name (`RUNNER~1`). `realpathSync` keeps that form
  // and Bun expands it, so a later check thinks the install resolved outside this folder.
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'trialkit-bun-')));
  const modules = join(dir, 'node_modules');
  mkdirSync(modules, { recursive: true });
  const { ownNames, peers, peerFrom } = copyWorkspacePackages(repoRoot, modules);
  copyUsedPeers(entryFile, modules, ownNames, peers, peerFrom);
  linkDependencies(join(repoRoot, 'node_modules'), modules, ownNames);
  const script = join(dir, basename(entryFile));
  cpSync(entryFile, script);
  const sibling = join(dirname(entryFile), 'smoke-runtimes.mjs');
  if (existsSync(sibling) && sibling !== script) cpSync(sibling, join(dir, basename(sibling)));
  return { dir, script };
}

/**
 * Removes the scratch folders of one run, each one even when an earlier removal failed. A folder
 * that stays behind is named in its error, with the removal error as its cause, so that a person
 * can delete it. Two failures are thrown together in an `AggregateError`.
 */
function removeScratch(folders, remove) {
  const failures = [];
  for (const [what, dir] of folders) {
    if (dir === undefined) continue;
    try {
      remove(dir);
    } catch (error) {
      failures.push(new Error(`could not remove the ${what} folder ${dir}`, { cause: error }));
    }
  }
  if (failures.length === 1) throw failures[0];
  if (failures.length > 1) {
    throw new AggregateError(failures, 'could not remove the scratch folders');
  }
}

function runtimePassed(command, { error, status, stderr }, env, log) {
  if (stderr) process.stderr.write(stderr);
  if (error?.code === 'ENOENT') {
    const required = inCi(env);
    log(
      required
        ? `\u2717 ${command}: not installed, and the check in CI must run in it`
        : `- ${command}: not installed, skipped`,
    );
    return !required;
  }
  if (error?.code === 'ETIMEDOUT') {
    log(`\u2717 ${command}: did not finish in ${CHILD_TIMEOUT_MS / 1000} s`);
    return false;
  }
  return !error && status === 0 && !stderr?.includes('directory mismatch');
}

/**
 * Runs `file` in Bun and in Deno, each as a plain script with no test runner that keeps the process
 * alive. Returns true when it passed in both. A runtime that is not installed is skipped on a
 * developer's machine. In CI it fails the check: CI installs both, so a missing one would let the
 * check pass after it ran in fewer runtimes than the docs name.
 *
 * Bun runs a copy of `file` from {@link bunInstallOutsideRepo}. Deno runs `file` itself, with a
 * `DENO_DIR` of its own in the temp folder, which is removed after the run.
 * `BUN_BIN` selects the Bun binary (the CI leg is 1.4.4; a developer machine may have another).
 */
export function runInOtherRuntimes(
  file,
  {
    env = process.env,
    spawn = spawnSync,
    log = console.log,
    remove = (dir) => rmSync(dir, { recursive: true, force: true }),
    mkdtemp = mkdtempSync,
    realpath = realpathSync.native,
    install = bunInstallOutsideRepo,
  } = {},
) {
  const installed = install(join(dirname(file), '..'), file);
  const bun = bunBinary(env);
  // Deno caches the export analysis of CommonJS files by path. A cache shared between runs
  // would read a rebuilt `dist` with the export names of an older build, so each run gets one.
  let denoDir;
  try {
    // The folder is made inside the `try`, so a failure here still removes the Bun folder. If
    // `realpath` throws, `denoDir` holds the raw path, and that folder is removed too.
    denoDir = mkdtemp(join(tmpdir(), 'trialkit-deno-'));
    denoDir = realpath(denoDir);
    let ok = true;
    const runs = [
      [
        bun,
        [installed.script],
        { cwd: installed.dir, stdio: ['inherit', 'inherit', 'pipe'], encoding: 'utf8' },
      ],
      ['deno', ['run', '-A', file], { env: { ...process.env, DENO_DIR: denoDir } }],
    ];
    for (const [command, args, options] of runs) {
      const result = spawn(command, args, {
        stdio: 'inherit',
        timeout: CHILD_TIMEOUT_MS,
        ...options,
      });
      if (!runtimePassed(command, result, env, log)) ok = false;
    }
    return ok;
  } finally {
    removeScratch(
      [
        ['Bun', installed.dir],
        ['Deno cache', denoDir],
      ],
      remove,
    );
  }
}
