import { fileURLToPath } from 'node:url';
import ts from 'typescript-5.4';
import { expect, it } from 'vitest';

it('infers mixed label keys in describeEval with default optional-property semantics', () => {
  const path = fileURLToPath(new URL('configs-consumer.mts', import.meta.url)).replaceAll(
    '\\',
    '/',
  );
  const source = `
    import { forConfigs } from '../../packages/core/src/index.js';
    import { describeEval } from '../../packages/vitest/src/index.js';

    const configs = [
      { offset: 1, labels: { model: 'a' } },
      { offset: 2, labels: { model: 'b', prompt: 'v2' } },
    ];
    const offsets: number[] = forConfigs(configs, ({ offset }, options) => {
      describeEval('greeting', { ...options, task: (text: string) => text.length + offset }, (it) => {
        it('greeting', async ({ run }) => {
          const length: number = await run('Hello');
          void length;
        });
      });
      return offset;
    });
    // @ts-expect-error A present label must be a string.
    forConfigs([{ labels: { model: undefined } }], () => {});
  `;
  const compilerOptions = {
    strict: true,
    noEmit: true,
    skipLibCheck: true,
    target: ts.ScriptTarget.ESNext,
    module: ts.ModuleKind.NodeNext,
  };
  const host = ts.createCompilerHost(compilerOptions);
  const readSource = host.getSourceFile;
  host.getSourceFile = (file, target, ...args) =>
    file === path ? ts.createSourceFile(file, source, target) : readSource(file, target, ...args);
  const program = ts.createProgram([path], compilerOptions, host);
  const diagnostics = program.getSemanticDiagnostics(program.getSourceFile(path));
  expect(
    diagnostics.map(({ messageText }) => ts.flattenDiagnosticMessageText(messageText, '\n')),
  ).toEqual([]);
});
