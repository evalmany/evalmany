// `pnpm record`: records the fake backend of src/fakes.ts into cassette.json. It calls no hosted
// model. A real app would record its own model once, with a key, and commit the cassette.
import { writeCassette } from '@evalmany/replay/node';
import { CASSETTE, recordCassette } from '../src/cassette.ts';

const cassette = await recordCassette();
await writeCassette(CASSETTE, cassette);
process.stdout.write(`Wrote ${cassette.length} recorded requests to ${CASSETTE}\n`);
