// `pnpm report`: the cases of each `rt:` tag in one run of the defended Pip, with `evalmany report --tags`.
import { reportTags } from '../src/compare.ts';

process.stdout.write(await reportTags('defended'));
