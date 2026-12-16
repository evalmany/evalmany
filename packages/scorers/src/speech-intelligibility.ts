import {
  infrastructureError,
  type Pcm16,
  type Scorer,
  type TranscriptionClient,
} from '@trialkit/core';
import { optionNames, rejectUnknownKeys } from '@trialkit/core/internal';
import { describeValue, misuseError } from '@trialkit/core/util';
import {
  callAudioModel,
  checkAudioModel,
  checkAudioOptions,
  checkAudioPicker,
  transcriptionText,
} from './audio-common.js';
import { audioOf, digitallySilent, MAX_BYTES } from './audio-pcm.js';
import { expectedFrom, pickOutput } from './common.js';
import { levenshtein, MAX_EDIT_WORK } from './edit-distance.js';

export interface SpeechIntelligibilityOptions<O, E> {
  /** The app's transcription client. Required. */
  model: TranscriptionClient;
  /** Selects one recorded reply or null for observed non-delivery. Default: the whole output. */
  output?: ((output: O) => Pcm16 | Uint8Array | null | undefined) | undefined;
  /** Selects the intended transcript. Default: the case's expected value. */
  expected?: ((expected: E) => string | undefined) | undefined;
  /** Largest acceptable word error rate, in [0, 1). Default: 0.20. */
  maxWer?: number | undefined;
  /** Default: `speech-intelligibility`. */
  name?: string | undefined;
}

const WHO = 'speechIntelligibility';
const OPTIONS = optionNames<SpeechIntelligibilityOptions<unknown, unknown>>({
  model: true,
  name: true,
  output: true,
  expected: true,
  maxWer: true,
});
const MAX_TEXT_UNITS = 65_536;
const PUNCTUATION = /[!"#$%&()*+,./:;<=>?@[\]\\^_`{|}~-]/gu;

function words(value: unknown, invalid: (detail: string) => Error): string[] {
  if (typeof value !== 'string') throw invalid('text must be a string');
  if (value.length > MAX_TEXT_UNITS) throw invalid('text exceeds 65,536 UTF-16 code units');
  return value
    .replace(/[A-Z]/gu, (letter) => letter.toLowerCase())
    .replace(PUNCTUATION, '')
    .split(/[ \t\n\r\f\v]+/u)
    .filter(Boolean);
}

/** Measure recognition with word error rate against an intended transcript. */
export function speechIntelligibility<O = unknown, E = unknown>(
  options: SpeechIntelligibilityOptions<O, E>,
): Scorer<unknown, O, E> {
  rejectUnknownKeys(WHO, options, OPTIONS);
  const { model, name = 'speech-intelligibility', output, expected, maxWer = 0.2 } = options;
  checkAudioOptions(WHO, output, name);
  checkAudioPicker(WHO, 'expected', expected);
  const modelId = checkAudioModel(model, WHO, 'transcribe');
  if (typeof maxWer !== 'number' || !(maxWer >= 0 && maxWer < 1)) {
    throw misuseError(`${WHO}: maxWer must be from 0 to less than 1, got ${describeValue(maxWer)}`);
  }
  const reference = expectedFrom(name, expected, (value) => {
    const tokens = words(value, (detail) => misuseError(`${name}: expected ${detail}`));
    if (!tokens.length) throw misuseError(`${name}: expected transcript must contain a word`);
    return tokens;
  });
  const invalid = (detail: string) => infrastructureError(`${modelId} reply unreadable: ${detail}`);
  return {
    name,
    version: `1:maxWer=${maxWer}`,
    async score({ evalCase, output: raw, ctx }) {
      const wanted = reference(evalCase);
      const selected = pickOutput(raw, output);
      const clip = selected === null ? null : audioOf(selected, { remaining: MAX_BYTES });
      let edits = wanted.length;
      let recognizedWords = 0;
      if (clip && !digitallySilent(clip)) {
        const reply = await callAudioModel(modelId, ctx, () => model.transcribe(clip, ctx.signal));
        const heard = words(transcriptionText(reply, modelId), invalid);
        recognizedWords = heard.length;
        if (recognizedWords * wanted.length > MAX_EDIT_WORK) {
          throw invalid(`the word pair exceeds ${MAX_EDIT_WORK} edit cells`);
        }
        edits = levenshtein(wanted, heard);
      }
      const wer = edits / wanted.length;
      return {
        value: Math.max(0, 1 - wer),
        pass: wer <= maxWer,
        reason: `${edits} edits across ${wanted.length} reference words`,
        data: { modelId, maxWer, referenceWords: wanted.length, recognizedWords, edits, wer },
      };
    },
  };
}
