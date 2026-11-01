// The service process. Node.js 22.18 or later runs TypeScript directly:
//
//   TRIAGE_MODEL=openrouter:z-ai/glm-5.3-flash OPENROUTER_API_KEY=... node src/main.ts
//
// TRIAGE_MODEL is `<provider>:<model>`; `src/model.ts` lists the variables that each provider needs.
// PORT is the port on 127.0.0.1 (default 8787). Stop the service with Ctrl+C. Point a black-box eval
// at it with `TRIAGE_URL=http://127.0.0.1:8787 pnpm blackbox`.
import { modelFromEnv } from './model.ts';
import { startTriageServer } from './server.ts';

const spec = process.env.TRIAGE_MODEL;
if (!spec) {
  process.stderr.write('usage: TRIAGE_MODEL=<provider>:<model> node src/main.ts\n');
  process.exit(2);
}
const port = Number(process.env.PORT ?? '8787');
if (!Number.isInteger(port) || port < 0 || port > 65_535) {
  process.stderr.write(`PORT is "${process.env.PORT}": use a whole number from 0 to 65535\n`);
  process.exit(2);
}

const service = await startTriageServer(modelFromEnv(spec), { port });
process.stdout.write(`triage service for ${spec} on ${service.url}\n`);

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => {
    void service.close().finally(() => process.exit(0));
  });
}
