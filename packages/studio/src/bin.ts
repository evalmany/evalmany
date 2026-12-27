#!/usr/bin/env node
import { stat } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { describeValue, errorMessage } from '@evalmany/core/util';
import { startStudio } from './server/server.js';

const USAGE = 'Usage: evalmany-studio <file> [--port <n>]';

async function main(args: string[]): Promise<number> {
  let parsed: {
    values: { port?: string | undefined; help?: boolean | undefined };
    positionals: string[];
  };
  try {
    parsed = parseArgs({
      args,
      allowPositionals: true,
      options: { port: { type: 'string' }, help: { type: 'boolean', short: 'h' } },
    });
  } catch (error) {
    process.stderr.write(`${errorMessage(error)}\n${USAGE}\n`);
    return 2;
  }
  if (parsed.values.help) {
    process.stdout.write(`${USAGE}\n`);
    return 0;
  }
  const [file] = parsed.positionals;
  if (parsed.positionals.length !== 1 || !file) {
    process.stderr.write(`${USAGE}\n`);
    return 2;
  }
  const text = parsed.values.port;
  const port = text === undefined ? 0 : Number(text);
  if (text !== undefined && (!(/^\d+$/.test(text) && Number.isInteger(port)) || port > 65535)) {
    process.stderr.write(
      `--port must be an integer from 0 to 65535, got ${describeValue(text)}\n${USAGE}\n`,
    );
    return 2;
  }
  try {
    if (!(await stat(file)).isFile()) throw new Error('not a file');
  } catch (error) {
    process.stderr.write(`Cannot read studio file ${file}: ${errorMessage(error)}\n`);
    return 2;
  }
  try {
    const studio = await startStudio(file, { port });
    void studio.initialLoad.then((problem) => {
      if (problem) process.stderr.write(`Studio load failed: ${problem}\n`);
    });
    let closing = false;
    const shutdown = (exitCode: number) => {
      if (closing) return;
      closing = true;
      process.exitCode = exitCode;
      void studio.close().catch((error: unknown) => {
        process.stderr.write(`${errorMessage(error)}\n`);
        process.exitCode = 1;
      });
    };
    process.once('SIGINT', () => shutdown(130));
    process.once('SIGTERM', () => shutdown(143));
    process.stdout.write(`${studio.address}/?token=${studio.token}\n`);
    return 0;
  } catch (error) {
    process.stderr.write(`${errorMessage(error)}\n`);
    return 1;
  }
}

const code = await main(process.argv.slice(2));
if (code !== 0) process.exitCode = code;
