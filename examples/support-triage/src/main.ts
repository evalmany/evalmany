import { modelFromEnv } from './model.ts';
import { startTriageServer } from './server.ts';

const { TRIAGE_MODEL: spec, PORT } = process.env;
if (!spec) {
  process.stderr.write('usage: TRIAGE_MODEL=<provider>:<model> node src/main.ts\n');
  process.exit(2);
}
const port = Number(PORT ?? '8787');
if (!Number.isInteger(port) || port < 0 || port > 65_535) {
  process.stderr.write(`PORT is "${PORT}": use a whole number from 0 to 65535\n`);
  process.exit(2);
}

const service = await startTriageServer(modelFromEnv(spec), { port });
process.stdout.write(`triage service for ${spec} on ${service.url}\n`);

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => {
    void service.close().finally(() => process.exit(0));
  });
}
