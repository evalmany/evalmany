import { errorMessage } from '@evalmany/core/util';
import { checkPromptText, type JudgeTemplate, loadTemplate, type PromptText } from '../template.js';
import { requireFromModule } from './parser.cjs';

/**
 * Reads a template from a YAML file and checks it with `loadTemplate`. The file has the fields of a
 * `JudgeTemplate`: `id`, `version`, `description`, `system`, `user`, `output`, `schema`, optional
 * `requires`, `labels` and `passRule`, and for
 * a metric template `evidence`, `rubric` and, for `choice`, `choices` and `labels`. A key that is
 * no field is refused, so a misspelled `lables` is an error. Write `version` as text
 * (`version: "1"`): YAML reads `1` as a number, and `loadTemplate` refuses it.
 *
 * The file follows the YAML rules of the case files, which `readYamlMapping` of `@evalmany/cases`
 * applies, so that package and its `yaml` peer must be installed. It reads a file, so it needs a
 * runtime with `node:fs`, such as Node.js, Bun or Deno. A YAML problem is a `TypeError` with
 * `<path>:<line>: <reason>`. A template that `loadTemplate` refuses is a `TypeError` with
 * `<path>: ` before its message.
 */
export function readTemplate(path: string): JudgeTemplate {
  return readChecked('readTemplate', path, loadTemplate);
}

/**
 * Reads the text of a prompt from a YAML file, for the `prompt` option of `metricJudge`. The file
 * has the keys `system` and `user`, and no other: both are strings that are not blank, and a key
 * that is neither is refused, so a misspelled `usr` is an error. Write each text as a block scalar:
 * `|-` ends the text at its last character, and `|` adds a line break at the end, which changes the
 * prompt hash. The placeholders are not checked here, because they depend on the metric:
 * `metricJudge` checks them when it makes the judge.
 *
 * The file follows the YAML rules of the case files, which `readYamlMapping` of `@evalmany/cases`
 * applies, so that package and its `yaml` peer must be installed. It reads a file, so it needs a
 * runtime with `node:fs`, such as Node.js, Bun or Deno. A YAML problem is a `TypeError` with
 * `<path>:<line>: <reason>`. A prompt that is not valid is a `TypeError` with `<path>: ` before its
 * message.
 */
export function readPrompt(path: string): PromptText {
  return readChecked('readPrompt', path, (data) => checkPromptText('prompt', data));
}

/** Reads the mapping of a YAML file and checks it; a refusal names the file and keeps its cause. */
function readChecked<T>(
  reader: string,
  path: string,
  check: (data: Record<string, unknown>) => T,
): T {
  const { readYamlMapping } = yamlPeer(reader);
  const data = readYamlMapping(path);
  try {
    return check(data);
  } catch (error) {
    throw new TypeError(`${path}: ${errorMessage(error)}`, { cause: error });
  }
}

/** Loads only when a reader is called; do not hide a missing dependency inside the peer. */
function yamlPeer(reader: string): { readYamlMapping(path: string): Record<string, unknown> } {
  const name = '@evalmany/cases/yaml';
  try {
    return requireFromModule(name) as { readYamlMapping(path: string): Record<string, unknown> };
  } catch (error) {
    if (
      typeof error === 'object' &&
      error !== null &&
      'code' in error &&
      error.code === 'MODULE_NOT_FOUND' &&
      'message' in error &&
      typeof error.message === 'string' &&
      error.message.includes(`'${name}'`)
    ) {
      throw new Error(
        `${reader}: optional peer "${name}" is required; install it with npm install --save-dev @evalmany/cases yaml`,
        { cause: error },
      );
    }
    throw error;
  }
}
