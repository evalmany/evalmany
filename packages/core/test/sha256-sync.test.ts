import { expect, it } from 'vitest';
import { sha256Sync } from '../src/sha256-sync.js';

it.each([
  ['empty', '', 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855'],
  ['abc', 'abc', 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad'],
  [
    '448-bit',
    'abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq',
    '248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1',
  ],
  [
    'multi-block',
    'abcdefghbcdefghicdefghijdefghijkefghijklfghijklmghijklmnhijklmnoijklmnopjklmnopqklmnopqrlmnopqrsmnopqrstnopqrstu',
    'cf5b16a778af8380036ce59e7b0492370b249b11e8f07a51afac45037afee9d1',
  ],
  ['UTF-8', 'grün🌱\né', '4b9951b94c7fb3e8ef91f94c8a6e54ec14d2854c1846b1f554945d1d9723ea28'],
])('hashes %s bytes', (_, input, digest) => {
  expect(sha256Sync(input)).toBe(digest);
});
