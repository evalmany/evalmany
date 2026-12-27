import { registerHooks } from 'node:module';

// Run the real TypeScript entry and its workspace peers before the packages are built.
// Built CommonJS runners use their packages' normal require entries.
const sources = new Map([
  ['@evalmany/studio', new URL('../../src/index.ts', import.meta.url).href],
  ['@evalmany/core', new URL('../../../core/src/index.ts', import.meta.url).href],
  ['@evalmany/core/node', new URL('../../../core/src/node/index.ts', import.meta.url).href],
  ['@evalmany/core/util', new URL('../../../core/src/util.ts', import.meta.url).href],
]);

registerHooks({
  resolve(specifier, context, nextResolve) {
    const source = sources.get(specifier);
    if (source !== undefined && !context.conditions.includes('require')) {
      return nextResolve(source, context);
    }
    try {
      return nextResolve(specifier, context);
    } catch (error) {
      if (error?.code !== 'ERR_MODULE_NOT_FOUND' || !specifier.endsWith('.js')) throw error;
      return nextResolve(`${specifier.slice(0, -3)}.ts`, context);
    }
  },
});
