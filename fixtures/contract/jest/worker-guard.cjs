// Jest replaces process.send even in --runInBand. The child entry point identifies a real worker.
if (!process.argv.some((arg) => /[/\\]jest-worker[/\\]/.test(arg))) {
  throw new Error('this Jest contract run must use a worker process');
}
