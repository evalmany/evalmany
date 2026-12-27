import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { BRAND, MAX_MARKER_CHARS } from '../../action/comment.mjs';

// The rules for the folder of the action: what its manifest says, and that the code has no
// dependency. A user who pins the action gives one file a token that can write pull requests.

const folder = join(import.meta.dirname, '..', '..', 'action');
const manifest = parse(readFileSync(join(folder, 'action.yml'), 'utf8'));
const source = readFileSync(join(folder, 'comment.mjs'), 'utf8');
const readme = readFileSync(join(folder, 'README.md'), 'utf8');

describe('the manifest of the action', () => {
  it('runs one file on Node.js 24, and has no step that uses another action', () => {
    expect(manifest.runs.using).toBe('node24');
    expect(manifest.runs.main).toBe('comment.mjs');
    expect(existsSync(join(folder, manifest.runs.main))).toBe(true);
    // A composite action has `steps`, and a policy that requires pinned actions refuses a nested `uses:`.
    expect(manifest.runs.steps).toBeUndefined();
    expect(readFileSync(join(folder, 'action.yml'), 'utf8')).not.toMatch(/^\s*-?\s*uses:/m);
  });

  it('names the inputs and the output that the README and the workflows use', () => {
    expect(Object.keys(manifest.inputs)).toEqual(['file', 'marker', 'token', 'author']);
    expect(manifest.inputs.file.required).toBe(false);
    expect(manifest.inputs.file.default).toBeUndefined();
    expect(manifest.inputs.token.default).toBe(`\${{ github.token }}`);
    // The author of the comments that `github.token` writes: the default token must find its own.
    expect(manifest.inputs.author.default).toBe('github-actions[bot]');
    expect(Object.keys(manifest.outputs)).toEqual(['url']);
  });

  // The comment that an older workflow posted starts with this line, and the next run must find it.
  it('has the marker of the first workflow as its default marker, made from the name of the product', () => {
    expect(manifest.inputs.marker.default).toBe(`<!-- ${BRAND}-compare -->`);
    expect(manifest.inputs.marker.default).toBe('<!-- evalmany-compare -->');
  });

  it('has a description for the action and each input and output', () => {
    expect(manifest.name).toBeTruthy();
    expect(manifest.description).toBeTruthy();
    for (const entry of [...Object.values(manifest.inputs), ...Object.values(manifest.outputs)]) {
      expect(entry.description).toBeTruthy();
    }
  });

  it('is read by the code from the variable of each input', () => {
    const read = [...source.matchAll(/env\.INPUT_([A-Z_]+)/g)].map(([, name]) =>
      name.toLowerCase(),
    );

    expect(new Set(read)).toEqual(new Set(Object.keys(manifest.inputs)));
  });

  // `readInputs` refuses a longer marker. A user reads the limit in the README and in the hint of
  // the input, so each of them must give the number of the code.
  it('names the longest marker, as the code has it, in the hint of the input and in the README', () => {
    const limit = MAX_MARKER_CHARS.toLocaleString('en-US');

    expect(manifest.inputs.marker.description).toContain(limit);
    expect(readme).toContain(limit);
  });
});

describe('the code of the action', () => {
  it('imports modules of Node.js only, and loads nothing else', () => {
    const imports = [...source.matchAll(/^import\s[^;]*?from\s+['"]([^'"]+)['"]/gm)].map(
      ([, name]) => name,
    );

    expect(imports.length).toBeGreaterThan(0);
    expect(imports.filter((name) => !name.startsWith('node:'))).toEqual([]);
    expect(source).not.toMatch(/\brequire\s*\(|\bimport\s*\(/);
  });

  it('is one file in a folder with no package to install', () => {
    expect(readdirSync(folder).filter((name) => /\.m?[jt]s$/.test(name))).toEqual(['comment.mjs']);
    expect(existsSync(join(folder, 'package.json'))).toBe(false);
    expect(existsSync(join(folder, 'node_modules'))).toBe(false);
  });
});
