import { studio } from '../../src/index.js';
import editable from './editable.studio.js';

export default studio({
  ...editable,
  cases: { load: () => editable.cases?.load() },
});
