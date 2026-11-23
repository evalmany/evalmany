import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { contractConfig } from './config.mjs';

// The runner starts in its fixture workspace, whose dependencies the shared config must load.
const config = contractConfig(pathToFileURL(join(process.cwd(), 'package.json')));
config.test.setupFiles = [join(import.meta.dirname, 'parallel-workers.mjs')];

export default config;
