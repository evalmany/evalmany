// A Jest transformer for the TypeScript of the contract suite (definitions.ts). esbuild removes the
// types and turns the imports into `require` calls. It comes from the fixture workspace.
module.exports = {
  process(sourceText, sourcePath, { transformerConfig: { workspace } }) {
    const { transformSync } = require(require.resolve('esbuild', { paths: [workspace] }));
    const { code, map } = transformSync(sourceText, {
      loader: 'ts',
      format: 'cjs',
      target: 'node22',
      sourcefile: sourcePath,
      sourcemap: true,
    });
    return { code, map };
  },
};
