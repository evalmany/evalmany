import { readYamlMapping } from '@trialkit/cases/yaml';
import { errorMessage } from '@trialkit/core/util';
import { type JudgeTemplate, loadTemplate } from '../template.js';

/**
 * Reads a template from a YAML file and checks it with `loadTemplate`. The file has the fields of a
 * `JudgeTemplate`: `id`, `version`, `description`, `system`, `user`, `output` and `schema`, and for
 * a metric template `evidence`, `rubric` and, for `choice`, `choices` and `labels`. A key that is
 * no field is refused, so a misspelled `lables` is an error. Write `version` as text
 * (`version: "1"`): YAML reads `1` as a number, and `loadTemplate` refuses it.
 *
 * The file follows the YAML rules of the case files, which `readYamlMapping` of `@trialkit/cases`
 * applies, so that package and its `yaml` peer must be installed. It reads a file, so it needs
 * Node.js. A YAML problem is a `TypeError` with `<path>:<line>: <reason>`. A template that
 * `loadTemplate` refuses is a `TypeError` with `<path>: ` before its message.
 */
export function readTemplate(path: string): JudgeTemplate {
  const data = readYamlMapping(path);
  try {
    return loadTemplate(data);
  } catch (error) {
    throw new TypeError(`${path}: ${errorMessage(error)}`, { cause: error });
  }
}
