# Scorers

Shared scorer values, verdicts and reasons for both languages, and the scorers that read agent spans.

Python accepts tuples as array sequences only where a TypeScript scorer accepts arrays. In `exact`, a tuple and a list compare element by element, including at nested levels. Other non-JSON container kinds do not become arrays.

## Lexical scorers

`rouge`, `bleu` and `membership` have version `1` in both languages. They accept string output, `name` (the factory name), an `output` picker (the output itself), and `expected` (the case reference, a constant or a picker). A missing or invalid case reference is misuse; an invalid output fails the trial. Fixed references and BLEU weights are copied at creation. Unknown options are rejected.

- `rouge`: F-measure for `variant` `rouge1` (default), `rouge2` or `rougeL`. `stem` defaults to true; `threshold` defaults to 0.5. Lowercase, replace each run outside ASCII `a-z0-9` with a separator, then apply the NLTK 3.9.1 default Porter stemmer to tokens longer than three characters when stemming is on. Count repeated n-grams, clipping overlap to reference counts. ROUGE-L uses the longest common subsequence. Either side without tokens scores zero.
- `bleu`: sentence BLEU with modified n-gram precision and the Papineni brevity penalty. `weights` defaults to `[0.25, 0.25, 0.25, 0.25]`: one to four finite non-negative numbers whose sum is within 1e-9 of one. Python accepts only lists and tuples. It reads their built-in storage, copying at most four entries before validating the actual count and sum; custom sequence protocols do not run. `threshold` defaults to 0.5. Smoothing is Chen and Cherry method 1, epsilon 0.1, as in NLTK 3.9.1: a zero numerator becomes 0.1; each denominator is at least one. No unigram match scores zero before smoothing. No automatic weight re-scaling for short sentences. References may be a string or a non-empty array; clip each n-gram against the largest reference count, and choose the closest reference length, breaking ties toward the shorter length.
- `membership`: binary normalized equality against a string or non-empty reference array, not substring search. Fold only ASCII `A`–`Z` to `a`–`z`; preserve every non-ASCII code point. Delete ASCII punctuation, replace the article words `a`, `an` and `the` with a space, then split and join with one space. Word characters for article boundaries are exactly ASCII `a-z`, `0-9` and underscore. These rules do not use a runtime Unicode database. Empty output fails even against an empty reference, as DeepEval does. Non-empty punctuation or article-only output can match an empty normalization. `exact` keeps its JSON equality rule: an array there is one value, not a list of alternatives.

Both implementations share the same token rules. BLEU and membership split only on ECMAScript whitespace: U+0009–000D, U+0020, U+00A0, U+1680, U+2000–200A, U+2028, U+2029, U+202F, U+205F, U+3000 and U+FEFF. U+0085 and U+001C–001F are not separators. BLEU keeps case and punctuation. ROUGE has the ASCII tokenizer above to match `rouge-score`, rather than BLEU's word tokenizer. There is no Unicode normalization.

Each string has at most 10,000 code points and 1,000 tokens. Reference arrays have at most 100 entries, all checked even if an earlier entry matches. Excess text raises `RangeError` (`ValueError` in Python); invalid reference arrays raise `TypeError`. ROUGE-L uses two rows of at most 1,001 cells and at most 1,000,000 cell updates. Token and reference limits also bound BLEU and membership work.

`fixtures/lexical.json` pins tokenization, normalization, Porter edge cases and score values. Reference values come from [rouge-score 0.1.2](https://pypi.org/project/rouge-score/0.1.2/) (`RougeScorer.score(...).fmeasure`) and [NLTK 3.9.1](https://www.nltk.org/_modules/nltk/translate/bleu_score.html) (`sentence_bleu`, `SmoothingFunction().method1`). The quick-brown-fox ROUGE example and NLTK's two guide-to-action hypotheses are included. [DeepEval's helpers](https://github.com/confident-ai/deepeval/blob/93b4b3063a0b5ab043b46375e591cfcf9ed0d43f/deepeval/scorer/scorer.py) define the membership comparison. BLEU deliberately pins whitespace tokenization and smoothing rather than DeepEval's NLTK `word_tokenize` and unsmoothed default. Membership deliberately uses ECMAScript whitespace, ASCII-only case folding and fixed ASCII article-word boundaries instead of Python's runtime Unicode rules.


## Trajectory scoring

`toolPolicy` / `tool_policy` restricts allowed and forbidden names, call count, repeated identical calls and loops. It requires an active restriction and returns a binary score, version `3`. Repeated calls have the same name and canonical JSON arguments; missing arguments differ from explicit `null`. Failed calls count. Use the `toolCalls` / `tool_calls` scorer for required calls and their order.

A missing or empty span list is misuse, not evidence of zero calls. A non-empty list without tool operations proves zero recorded calls. A tool operation without a valid name (absent, empty or not a string) is invalid evidence, and both scorers treat it the same way: misuse, so the trial ends in `error`, not in `fail`. `toolCalls` / `tool_calls` checks the recorded names before it compares anything, whatever the output holds; a call that the task returns without a name is a bad answer, and the score fails.

The `toolCalls` match modes are `argsMatch` and `resultsMatch` (`args_match` and `results_match` in Python). A call's data fields remain `args` and `result`. The default argument mode is `equal`; the default result mode is `ignore`.

### Loops

`maxConsecutive` / `max_consecutive` is a finite integer of 1 or more (an integral float is accepted in Python); `0`, `1.5`, a boolean, a string and `NaN` or infinity are refused when the scorer is created. It is unset by default and counts as a restriction. A block of one or more consecutive tool calls that occurs more than `maxConsecutive` times in a row fails, whatever the block length, so `maxConsecutive: 2` fails `A, A, A` and `A, B, A, B, A, B`.

- **Identity.** Calls are the same by the rule for repeated calls: the same name and canonical JSON arguments, with no regard to status, so a failed retry counts. Missing arguments differ from `null` and `{}`. Model spans between tool calls do not break a run; only tool calls are read.
- **Not a loop.** The repeats must be adjacent: `A, x1, A, x2, A` passes, as does `A, B, A, B, A` at `2` (two full blocks and a part). A block of `p` calls repeats `maxConsecutive + 1` times only when the last `(maxConsecutive + 1) * p` calls are one block repeated.
- **Order of checks.** The allowlist runs first, then the call limit over the whole list; then, call by call, a forbidden name, a repeated call (`allowRepeated: false`) and a loop, and the first violation decides. A loop is found at the first call that completes `maxConsecutive + 1` occurrences of a block; of the blocks that end at that call, the shortest is reported.
- **Reason.** For a block of one call: `calls <first>-<last> repeat tool "<name>" with identical arguments <maxConsecutive + 1> times in a row (maximum <maxConsecutive>)`. For a longer block the reason names its first occurrence instead of the tool: `calls <first>-<last> repeat the block of calls <first>-<end of the first occurrence> with identical arguments ...`, with the same ending. Numbers are 1-based positions among the tool calls, and the range runs from the first call of the first occurrence to the last call of the last. The dash is an ASCII hyphen.
- **Cost.** One counter per block length, up to `calls / (maxConsecutive + 1)`, is updated for each call: at most 374,750 updates for the 1,000 spans of a trial at `maxConsecutive: 1`.
- **Out of scope for this option.** Identity that includes tool results. Output stagnation and span-name cycles are `loopCheck` / `loop_check`, below. For polling, leave `maxConsecutive` unset or raise it.

## Stagnant outputs and span-name cycles

`loopCheck` / `loop_check` fails a recorded trace for stagnant consecutive model outputs, a span name that repeats along its ancestor chain, or both. The score is pass or fail, version `1`. There is no weighted score: DeepEval weights repeated tool calls, stagnant outputs and span cycles, and the repeated-call check stays on `toolPolicy`. At least one of `maxStagnant` / `max_stagnant` and `maxRecursion` / `max_recursion` is required. Each is a finite integer of 1 or more; Python also accepts an integral float. `0`, `1.5`, a boolean, a string and `NaN` or infinity are refused when the scorer is created. Missing or empty spans are misuse. The task output is not evidence.

- **Stagnant outputs.** The check reads `chat` and `generate_content` spans in record order. A tool span between them does not break the run. Text comes from `gen_ai.output.messages`: text parts of one message are concatenated, a message with no text part uses a string `content`, and messages are joined with newlines. A model call with no textual output ends the current text run. That is an absent attribute, or messages with no text part and no string `content`. It is not empty text, so it does not itself repeat. A recorded empty string stays in the run and is not the same as an absent attribute. A malformed message or part is misuse. A run fails when it is longer than `maxStagnant`. Two outputs match when they are identical, or identical after normalization: trim ECMAScript whitespace (U+FEFF included; U+0085 and U+001C–U+001F kept), lowercase, and collapse that same whitespace to one space. The first failing run is reported. The reason names the 1-based model-call positions and their span ids. A call without text ends the run, so it is not inside that range. The pass reason still counts every model call.
- **Ancestor names.** A span fails when its own name occurs more than `maxRecursion` times on the chain from that span to the root. Siblings with the same name do not count. A parent that is not in the list, a repeated span id and a parent cycle are misuse. The first failing span in record order is reported. The reason names that span, the name, the count and the span ids from the span through its ancestors.
- **Order and data.** Stagnation is decided first. `data.stagnant` and `data.recursion` are present for each enabled check, including a check that passed. Each finding has `pass`, `limit`, `count` and `spanIds`. `stagnant.identical` is true when the reported run matches before normalization. `recursion` also has `name` and `spanId`.

`fixtures/loop-check.json` (version `1`) pins both checks, the normalization boundaries, a tool span between model calls, tool-only model calls, recorded empty text, an interleaved ancestor name, check order, malformed output and invalid options.

`trajectoryJudge` / `trajectory_judge` sends the ordered span transcript through `trajectory.v1` by default. An explicit verdict `template` can replace it; templates with context or metrics are rejected. The transcript includes span names, ids, parents, status and selected GenAI model, message and tool attributes, but not timing or unrelated attributes. The judge rejects missing or empty spans before a model call. Its input and reference defaults, reply parsing, error classification and usage attribution match the rubric judge. Order alone does not prove that a model used a tool result.

The transcript keeps only these span attributes:

- `gen_ai.operation.name`
- `gen_ai.request.model`
- `gen_ai.response.model`
- `gen_ai.system_instructions`
- `gen_ai.input.messages`
- `gen_ai.output.messages`
- `gen_ai.tool.name`
- `gen_ai.tool.call.id`
- `gen_ai.tool.call.arguments`
- `gen_ai.tool.call.result`

## Fixtures

- `scorer-sequences.json`: array comparisons in TypeScript and the equivalent list/tuple comparisons in Python.
- `scorer-strings.json`: shared `exact(trim=True)` boundaries. Both languages trim ECMAScript whitespace, including U+FEFF but not U+0085 or U+001C.
- `scorers.json`: shared scorer values, verdicts, reasons, null references, double rounding and string-value normalization. `toolCallLimits` gives the most calls in each list of `toolCalls` / `tool_calls` for an order and its options (2000, and 256 for the order `any`, whose search for an assignment grows with the cube of the lists) and the message for one call more. The parity runner also generates scorer inputs. `exact` compares iteratively and refuses more than 500 container levels. A `schema` validator result is read by its shape, not its class: it needs `issues` or `value`, and issues that are not null are an array of objects with a string `message`; any other result is misuse.
- `loop-check.json` (version `1`): stagnant model outputs and span-name cycles for `loopCheck` / `loop_check`. See [Stagnant outputs and span-name cycles](#stagnant-outputs-and-span-name-cycles).
- `tool-results.json` (version `4`): result equality and recursive object subsets for `toolCalls` / `tool_calls`, independent argument modes, all call orders, required expected results, absent and null results, failed spans, and unparsed strings. Both scorer test suites read its verdicts and invalid options. Expected calls are checked before output, so a dataset mistake stays `error` when output is also invalid. Mixed-fault rows use `1e400` for a non-JSON result (read as infinity) and `outcome` for the trial outcome. `invalidEvidence` rows record a tool span with no name, an empty name or a name after a named call, while the task returns the expected calls: both suites expect misuse (the trial outcome `error`), the same class as the error rows of `trajectory-policy.json`. Version `3` failed the score for such a span, so the version changed to `4`; `toolPolicy` already raised misuse and stays at `3`.
- `trajectory-policy.json` (version `3`): allowed and forbidden tools, conflicting policies, call-count limits, repeated identical calls, loops (blocks of 1 to 4 calls, the limit and one call past it, failed retries, model spans between calls, `null` and missing arguments, interleaved repeats that pass, check order, and invalid limits) and missing evidence for `toolPolicy` / `tool_policy`. A row with `generate` has no `spans`: its `count` tool spans are named `lookup`, with ids `call-<i>` and the arguments `{ "n": <i> }` (`i` from 0), except that with `period` the argument is `i % period`, and with `repeatLast` the last call takes the argument of the one before it. Rows at 1,000 spans (the span cap) pin the longest block that fits twice and the blocks that cannot fit.
