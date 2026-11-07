import { startRouter } from './server.ts';

const { PORT } = process.env;
const port = readPort(PORT);
if (port === undefined) {
  process.stderr.write(`PORT is "${PORT}": use a whole number from 0 to 65535\n`);
  process.exit(2);
}

const service = await startRouter(port);
process.stdout.write(`note router on ${service.url}\n`);

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => {
    void service.close().finally(() => process.exit(0));
  });
}

function readPort(value: string | undefined): number | undefined {
  if (value === undefined || value === '') return 8787;
  if (!/^[0-9]+$/.test(value)) return undefined;
  const parsed = Number(value);
  return parsed <= 65_535 ? parsed : undefined;
}
