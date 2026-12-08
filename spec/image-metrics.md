# Image metrics

`@trialkit/judge/vision` and `trialkit.judge.vision` use a separate vision port. Use the [OpenAI-compatible vision client](model-clients.md#vision-chat-completions) or supply your own client. The text port (`ModelClient`) does not accept images.

## Port and evidence

`VisionModelClient` has a nonblank `id` and an async `generate` method.

- It takes a `VisionRequest` with separate `system` text, ordered user `parts`, and `jsonSchema` (`json_schema` in Python).
- TypeScript also passes the trial's abort signal.
- Return a finished `ModelReply` with the reported model snapshot and optional usage.
- Reject failed, refused, unfinished, or filtered responses.
- The judge applies the [model reply and usage rules](model-clients.md#replies).
- Provider errors stay infrastructure errors with the original cause; the judge does not retry or fall back.

For a rejected reply with reported usage, throw `new MeteredResponseError(cause, usage)` in TypeScript or `raise MeteredResponseError(str(cause), usage) from cause` in Python.

- Import it from the vision port.
- The judge records the usage once, counts it toward the run's token budget, and preserves the cause.
- A rejection still produces no score.
- Usage is counted even when the TypeScript client and judge load different module formats (ESM and CommonJS).

A text part is `{ type: "text", text }`.

- An image part is `{ type: "image", mediaType, bytes }` (`media_type` in Python).
- Supply in-memory `Uint8Array` or `bytes` with a matching `image/png` or `image/jpeg` header and positive dimensions.
- This is a structural check, not a decode.
- There are no trialkit limits on image sizes, dimensions, counts, or text length.
- The app and provider set their own limits.
- The judge does not fetch, convert, or resize media.
- The client treats the parts and bytes as read-only.

Python's `repr(VisionRequest)` shows only each image's media type and byte count. It does not show the bytes, text, system prompt, or schema.

An explicit `evidence(case, output)` picker must return the shape in the table.

- Invalid evidence is misuse before any model call.
- A picker exception follows the [ordinary scorer exception rules](errors.md).
- A valid shape can explicitly say that expected output is absent: contextual `parts` contains no images, Text-to-Image has `image: null`, or Image Editing has `edited: null` (`None` in Python).
- That returns value `0` and fails at every threshold, without a model call.
- Omitting a required key is misuse, not absence.
- Image Editing requires a valid `original` even when `edited` is absent.

| Metric version                                                  | Picker result                   | Model requests                                                                                                                                                                                   |
| --------------------------------------------------------------- | ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `image-coherence@1`, `image-helpfulness@1`, `image-reference@1` | `{ parts }`                     | For each image, send its immediately preceding text part if present, the image, and its immediately following text part if present, in that order. Do not skip a neighboring image to find text. |
| `text-to-image@1`                                               | `{ request, image }`            | First a semantic assessment with the nonblank request then the image; then a perceptual assessment with the image alone.                                                                         |
| `image-editing@1`                                               | `{ request, original, edited }` | First a semantic assessment with the nonblank request, original image, then edited image; then a perceptual assessment with the edited image alone.                                              |

- Image Coherence grades fit with the narrative.
- Image Helpfulness grades added comprehension value.
- Image Reference grades whether the text accurately points to or explains the image.
- Text-to-Image grades prompt adherence; Image Editing also grades preservation of unaffected details. Both assess visual quality separately.

## Reply and score

The [versioned recipes](judge-templates/vision/recipes.v1.json) fix the prompts, evidence rule, stage names and grade fields.

- A stage requires exactly a nonblank `reason` and its named integer grades from 0 through 10.
- The request schema declares integers without range keywords, so it can be sent to Claude's structured-output API unchanged.
- Each request gets a new copy of the schema. The judge checks the reply against its own fields, not the copy the client received.
- The judge checks the range in code.
- Text and structured output follow the [strict reply rules](judge-templates/README.md#reply).
- An invalid grade, missing or extra field, or unreadable reply is infrastructure, not a failed score.
- Valid usage is charged for each call, including one with invalid grades.
- No later stage starts after a rejected stage.

Contextual scores average the per-image grades and divide by ten.

- Text-to-Image and Image Editing use the geometric mean of the two stage minima, divided by ten.
- `threshold` is a finite number from 0 to 1, inclusive.
- It defaults to 0.5.
- A completed score at or above it passes.
- These metrics are uncalibrated; the default is not a quality recommendation.

The scorer version is `1:reply3`. The recipe version stays `1`.

A score records its stage grades, the evidence rule, recipe version, client id and ordered model snapshots.

- The judge hashes the canonical recipe as `templateHash`, the ordered stage system prompts as `promptHash`, and the evidence rule, template hash, threshold and client id as `settingsHash`.
- Settings do not change with the number of images or an absent result.
- Inspect `replyModels` separately to check which models answered.
- No bytes, requests or asset identifiers are added to score data.
- The app should keep the media outside captured case input, output, attachments and logs.
- Provider diagnostics, generated reasons and HTTP recordings can disclose media or text: review before publishing them.

Both implementations use [`fixtures/image-metrics.json`](fixtures/image-metrics.json) to pin the evidence sent to a fake vision client, scores, error cases and accounting, without paid requests.
