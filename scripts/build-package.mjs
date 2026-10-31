// Builds the package in the current directory as ESM (dist/esm) and CommonJS (dist/cjs).
// Run from a package script: "build": "node ../../scripts/build-package.mjs".
import { execSync } from 'node:child_process';
import { rmSync, writeFileSync } from 'node:fs';

rmSync('dist', { recursive: true, force: true });
execSync('tsc -p tsconfig.build.json', { stdio: 'inherit' });
execSync('tsc -p tsconfig.cjs.json', { stdio: 'inherit' });
// The package is "type": "module"; this marker makes Node.js and TypeScript read dist/cjs as CommonJS.
writeFileSync('dist/cjs/package.json', `${JSON.stringify({ type: 'commonjs' })}\n`);
