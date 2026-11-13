import { dirname, join } from 'node:path';
import definition from './pair.studio.js';

const store = process.env['TRIALKIT_STUDIO_TEST_STORE'];
if (!store) throw new Error('Missing fixture store path');
process.chdir(join(dirname(store), 'child-cwd'));
export default definition;
