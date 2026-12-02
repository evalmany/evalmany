// Builds the package in the current directory as ESM (dist/esm) and, when the package has a
// tsconfig.cjs.json, as CommonJS (dist/cjs).
// Run from a package script: "build": "node ../../scripts/build-package.mjs".
// A dual-mode adapter can list its runtime exports to make both loaders share one instance.
import { execSync } from 'node:child_process';
import { existsSync, rmSync, writeFileSync } from 'node:fs';

rmSync('dist', { recursive: true, force: true });
execSync('tsc -p tsconfig.build.json', { stdio: 'inherit' });
if (existsSync('tsconfig.cjs.json')) {
  execSync('tsc -p tsconfig.cjs.json', { stdio: 'inherit' });
  // The package is "type": "module"; this marker makes Node.js and TypeScript read dist/cjs as CommonJS.
  writeFileSync('dist/cjs/package.json', `${JSON.stringify({ type: 'commonjs' })}\n`);
  const exports = process.argv.slice(2);
  if (exports.length > 0) {
    writeFileSync(
      'dist/esm/index.js',
      `export { ${exports.join(', ')} } from '../cjs/index.js';\n`,
    );
  }
}
