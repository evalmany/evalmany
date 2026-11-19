#!/usr/bin/env node
import { createInterface } from 'node:readline/promises';
import { main } from './cli.js';
import type { Io } from './commands/output.js';

const io: Io = {
  stdout: (text) => {
    process.stdout.write(text);
  },
  stderr: (text) => {
    process.stderr.write(text);
  },
  ...(process.env['npm_config_user_agent'] && { launcher: process.env['npm_config_user_agent'] }),
  ...(process.stdin.isTTY &&
    process.stdout.isTTY && {
      async prompt(question: string, choices: readonly string[], defaultValue: string) {
        const input = createInterface({ input: process.stdin, output: process.stdout });
        try {
          return await input.question(`${question} (${choices.join('/')}) [${defaultValue}]: `);
        } finally {
          input.close();
        }
      },
    }),
};

process.exitCode = await main(process.argv.slice(2), io);
