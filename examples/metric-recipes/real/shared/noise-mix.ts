// The rebuild of a speech-in-noise stimulus from a sentence recording and a noise recording
// ("ALLSSTAR" in spec/calibration.md). It follows the two Praat scripts that Northwestern publishes
// for the experiment: `loudness_matching.praat` sets the sentence to one RMS level, and
// `MixSpeechNoise.praat` adds the noise at a signal-to-noise ratio and scales the sum back to the
// intensity of the sentence. Plain arithmetic on doubles: the same input gives the same bytes.
import { describeValue } from '@trialkit/core/util';
import type { Mix } from './audio.ts';

/** A mono recording of 16-bit samples. */
export interface Wav {
  readonly sampleRate: number;
  readonly samples: Int16Array;
}

/** What a stimulus is made of, besides the recordings. */
type Settings = Pick<Mix, 'levelDb' | 'snrDb'>;

/** A 16-bit sample is a pressure in Pa: Praat reads a full-scale sample as 1 Pa. */
const FULL_SCALE = 32768;
/** 0 dB of a level is 20 µPa. */
const REFERENCE_PA = 2e-5;
/** `loudness_matching.praat` refuses a sentence whose peak passes this after scaling. */
const PEAK_LIMIT = 0.99;

const ascii = (bytes: Uint8Array, from: number, to: number) =>
  String.fromCharCode(...bytes.subarray(from, to));

/** The sample rate of a "fmt " chunk: one channel of 16-bit PCM, or a refusal. */
function sampleRateOf(view: DataView, body: number, size: number, where: string): number {
  if (size < 16) throw new TypeError(`${where} has a "fmt " chunk of ${size} bytes, not 16`);
  const [format, channels, bits] = [
    view.getUint16(body, true),
    view.getUint16(body + 2, true),
    view.getUint16(body + 14, true),
  ];
  if (format !== 1 || channels !== 1 || bits !== 16) {
    throw new TypeError(
      `${where} must be one channel of 16-bit PCM, got format ${format}, ${channels} channels and ${bits} bits`,
    );
  }
  return view.getUint32(body + 4, true);
}

/**
 * Reads a RIFF/WAVE file of one channel of 16-bit PCM. It skips other chunks and refuses any other
 * format: the recordings of the audio sets and the files that `wavBytes` writes are of this kind.
 */
export function readWav(bytes: Uint8Array, where: string): Wav {
  if (bytes.length < 12 || ascii(bytes, 0, 4) !== 'RIFF' || ascii(bytes, 8, 12) !== 'WAVE') {
    throw new TypeError(`${where} is no RIFF/WAVE file`);
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let sampleRate: number | undefined;
  let data: Uint8Array | undefined;
  let at = 12;
  while (at + 8 <= bytes.length) {
    const id = ascii(bytes, at, at + 4);
    const size = view.getUint32(at + 4, true);
    const body = at + 8;
    if (body + size > bytes.length) throw new TypeError(`${where} has a truncated "${id}" chunk`);
    if (id === 'fmt ') {
      sampleRate = sampleRateOf(view, body, size, where);
    } else if (id === 'data') {
      data = bytes.subarray(body, body + size);
    }
    at = body + size + (size % 2);
  }
  if (sampleRate === undefined || data === undefined) {
    throw new TypeError(`${where} needs a "fmt " chunk and a "data" chunk`);
  }
  if (data.length % 2 !== 0) throw new TypeError(`${where} ends with half a sample`);
  const words = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const samples = Int16Array.from({ length: data.length / 2 }, (_, index) =>
    words.getInt16(2 * index, true),
  );
  return { sampleRate, samples };
}

/** The bytes of a WAV file with the 44-byte header of 16-bit mono PCM. */
export function wavBytes({ sampleRate, samples }: Wav): Buffer {
  const size = 2 * samples.length;
  const bytes = Buffer.alloc(44 + size);
  bytes.write('RIFF', 0, 'ascii');
  bytes.writeUInt32LE(36 + size, 4);
  bytes.write('WAVEfmt ', 8, 'ascii');
  bytes.writeUInt32LE(16, 16);
  bytes.writeUInt16LE(1, 20);
  bytes.writeUInt16LE(1, 22);
  bytes.writeUInt32LE(sampleRate, 24);
  bytes.writeUInt32LE(2 * sampleRate, 28);
  bytes.writeUInt16LE(2, 32);
  bytes.writeUInt16LE(16, 34);
  bytes.write('data', 36, 'ascii');
  bytes.writeUInt32LE(size, 40);
  for (const [index, sample] of samples.entries()) bytes.writeInt16LE(sample, 44 + 2 * index);
  return bytes;
}

const pascals = (samples: Int16Array): Float64Array =>
  Float64Array.from(samples, (sample) => sample / FULL_SCALE);

function rms(values: Float64Array): number {
  let sum = 0;
  for (const value of values) sum += value * value;
  return Math.sqrt(sum / values.length);
}

/** The samples as a file of 16 bits holds them: rounded, and never clipped. */
function quantized(values: Float64Array, what: string): Int16Array {
  return Int16Array.from(values, (value) => {
    const sample = Math.round(value * FULL_SCALE);
    if (sample > FULL_SCALE - 1 || sample < -FULL_SCALE) throw new RangeError(`${what} clips`);
    return sample;
  });
}

/**
 * `loudness_matching.praat`: the sentence scaled to the RMS of `levelDb`, saved with 16 bits. The
 * script scales each sample by `new RMS * sample / old RMS`, and refuses a peak above 0.99.
 */
export function matchLevel(sentence: Wav, levelDb: number): Wav {
  const old = pascals(sentence.samples);
  const oldRms = rms(old);
  if (!(oldRms > 0)) throw new RangeError('the sentence has no signal to scale');
  const newRms = REFERENCE_PA * 10 ** (levelDb / 20);
  const scaled = old.map((value) => (newRms * value) / oldRms);
  if (scaled.some((value) => Math.abs(value) > PEAK_LIMIT)) {
    throw new RangeError(`the level ${describeValue(levelDb)} dB makes the sentence clip`);
  }
  return { sampleRate: sentence.sampleRate, samples: quantized(scaled, 'the sentence') };
}

/**
 * `MixSpeechNoise.praat` with its default option "match final intensity to stimulus intensity". It
 * adds the first samples of the noise to the sentence from sample 0, with the gain
 * `RMS(sentence) / 10^(snrDb/20) / RMS(whole noise)`, and scales the sum to the RMS of the sentence.
 */
export function mixAt(sentence: Wav, noise: Wav, snrDb: number): Wav {
  if (sentence.sampleRate !== noise.sampleRate) {
    throw new RangeError(
      `the sentence has ${sentence.sampleRate} Hz and the noise ${noise.sampleRate} Hz`,
    );
  }
  if (noise.samples.length < sentence.samples.length) {
    throw new RangeError(
      `the noise has ${noise.samples.length} samples, fewer than the ${sentence.samples.length} of the sentence`,
    );
  }
  const speech = pascals(sentence.samples);
  const background = pascals(noise.samples);
  const speechRms = rms(speech);
  const gain = speechRms / 10 ** (snrDb / 20) / rms(background);
  const sum = speech.map((value, index) => value + gain * (background[index] as number));
  const back = speechRms / rms(sum);
  const mixed = sum.map((value) => value * back);
  return { sampleRate: sentence.sampleRate, samples: quantized(mixed, 'the stimulus') };
}

/**
 * The stimulus that the listeners heard, from the sentence and the noise: the sentence at its level,
 * and with a signal-to-noise ratio the mix. The result has the rate of the sentence.
 */
export function rebuildStimulus(sentence: Wav, noise: Wav, { levelDb, snrDb }: Settings): Wav {
  const matched = matchLevel(sentence, levelDb);
  return snrDb === null ? matched : mixAt(matched, noise, snrDb);
}
