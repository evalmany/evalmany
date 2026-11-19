import type * as NodeModule from 'node:module';

// CommonJS gives both builds a real module filename without using the app's cwd.
const nodeModule: typeof NodeModule = require('node:module');

export declare const requireFromModule: NodeRequire;
exports.requireFromModule = nodeModule.createRequire(__filename) satisfies typeof requireFromModule;
