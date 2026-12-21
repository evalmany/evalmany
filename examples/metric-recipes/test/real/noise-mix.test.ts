// The rebuild of a speech-in-noise stimulus: the WAV files that it reads and writes, the loudness
// matching, the mix at a signal-to-noise ratio, and the bytes of one made-up stimulus. Made-up
// signals only: no recording, no download.
import { describe, expect, it } from 'vitest';
import {
  matchLevel,
  mixAt,
  readWav,
  rebuildStimulus,
  type Wav,
  wavBytes,
} from '../../real/shared/noise-mix.ts';
import { sha256 } from './audio-support.ts';

const RATE = 22_050;
const wav = (samples: ArrayLike<number>, sampleRate = RATE): Wav => ({
  sampleRate,
  samples: Int16Array.from(samples),
});
/** A sine with a period of `period` samples and a peak of `amplitude` on the 16-bit scale. */
const sine = (length: number, period: number, amplitude: number) =>
  Array.from({ length }, (_, index) =>
    Math.round(amplitude * Math.sin((2 * Math.PI * index) / period)),
  );
const dot = (a: ArrayLike<number>, b: ArrayLike<number>) => {
  let sum = 0;
  for (let index = 0; index < a.length; index += 1)
    sum += (a[index] as number) * (b[index] as number);
  return sum;
};
const rms = (samples: ArrayLike<number>) =>
  Math.sqrt(dot(samples, samples) / samples.length) / 32768;
/** The level of a signal in dB re 20 µPa, with a full-scale sample as 1 Pa. */
const levelOf = (samples: ArrayLike<number>) => 20 * Math.log10(rms(samples) / 2e-5);

describe('the WAV files', () => {
  it('writes the 44-byte header of 16-bit mono PCM, and reads it back', () => {
    const bytes = wavBytes(wav([1, -2, 32767, -32768]));
    expect([...bytes.subarray(0, 44)]).toEqual([
      ...Buffer.from('RIFF'),
      ...[44, 0, 0, 0],
      ...Buffer.from('WAVEfmt '),
      ...[16, 0, 0, 0, 1, 0, 1, 0],
      ...[0x22, 0x56, 0, 0, 0x44, 0xac, 0, 0, 2, 0, 16, 0],
      ...Buffer.from('data'),
      ...[8, 0, 0, 0],
    ]);
    const back = readWav(bytes, 'made');
    expect(back.sampleRate).toBe(RATE);
    expect([...back.samples]).toEqual([1, -2, 32767, -32768]);
  });

  it('skips a chunk that it does not know, with the byte that pads an odd size', () => {
    const bytes = wavBytes(wav([5, 6]));
    const list = Buffer.concat([
      Buffer.from('LIST'),
      Buffer.from([3, 0, 0, 0]),
      Buffer.from('abc'),
      Buffer.from([0]),
    ]);
    const withList = Buffer.concat([bytes.subarray(0, 36), list, bytes.subarray(36)]);
    expect([...readWav(withList, 'made').samples]).toEqual([5, 6]);
  });

  const changed = (change: (bytes: Buffer) => void) => {
    const bytes = wavBytes(wav([1, 2]));
    change(bytes);
    return bytes;
  };
  it.each([
    ['text that is no WAV file', Buffer.from('not a wav file at all'), 'is no RIFF/WAVE file'],
    [
      'two channels',
      changed((bytes) => bytes.writeUInt16LE(2, 22)),
      'one channel of 16-bit PCM, got format 1, 2 channels and 16 bits',
    ],
    [
      'eight bits',
      changed((bytes) => bytes.writeUInt16LE(8, 34)),
      'got format 1, 1 channels and 8 bits',
    ],
    [
      'no data chunk',
      wavBytes(wav([1, 2])).subarray(0, 36),
      'needs a "fmt " chunk and a "data" chunk',
    ],
    ['a truncated chunk', wavBytes(wav([1, 2, 3])).subarray(0, 48), 'has a truncated "data" chunk'],
    ['half a sample', changed((bytes) => bytes.writeUInt32LE(3, 40)), 'ends with half a sample'],
  ])('refuses %s', (_what, bytes, message) => {
    expect(() => readWav(bytes, 'made')).toThrow(message);
  });
});

describe('the loudness matching', () => {
  it('sets the RMS of the sentence to its level in dB re 20 µPa, saved with 16 bits', () => {
    const matched = matchLevel(wav(sine(2000, 100, 8000)), 66);
    expect(levelOf(matched.samples)).toBeCloseTo(66, 1);
    expect(matched.sampleRate).toBe(RATE);
    const louder = wav(sine(2000, 100, 8000).map((sample) => 2 * sample));
    expect(matchLevel(louder, 66).samples).toEqual(matched.samples);
  });

  it('refuses a level that makes the sentence clip, as the script does', () => {
    expect(() => matchLevel(wav(sine(2000, 100, 8000)), 110)).toThrow(
      'the level 110 dB makes the sentence clip',
    );
  });

  it('refuses a sentence with no signal', () => {
    expect(() => matchLevel(wav(new Array(100).fill(0)), 66)).toThrow('no signal to scale');
  });
});

describe('the mix', () => {
  // The sentence and the noise are sines of 100 and 50 samples: they are orthogonal over 2000 samples,
  // and the noise has the same RMS over its first 2000 samples as over all its 10000.
  const sentence = matchLevel(wav(sine(2000, 100, 8000)), 66);
  const noise = wav(sine(10_000, 50, 20_000));

  /** What a mix holds of the sentence and of the noise: its projection on each of them. */
  const gains = (mixed: Wav, background: Wav) => {
    const speech = sentence.samples;
    const used = background.samples.subarray(0, speech.length);
    return {
      speech: dot(mixed.samples, speech) / dot(speech, speech),
      noise: dot(mixed.samples, used) / dot(used, used),
    };
  };
  /** The signal-to-noise ratio of a mix in dB, from the sentence and the noise that it holds. */
  const snrOf = (mixed: Wav, background: Wav) => {
    const { speech, noise: gain } = gains(mixed, background);
    const used = background.samples.subarray(0, sentence.samples.length);
    return 20 * Math.log10((speech * rms(sentence.samples)) / (gain * rms(used)));
  };

  it.each([-4, 0, 4, 8])('puts the noise at %i dB from the sentence', (snr) => {
    expect(snrOf(mixAt(sentence, noise, snr), noise)).toBeCloseTo(snr, 1);
  });

  it('scales the sum back to the RMS of the sentence', () => {
    for (const snr of [-4, 4]) {
      expect(rms(mixAt(sentence, noise, snr).samples) / rms(sentence.samples)).toBeCloseTo(1, 3);
    }
  });

  it('sets the noise by the RMS of the whole noise file, not of the part that it uses', () => {
    // The first 2000 samples are the noise and the other 8000 are silent: its whole RMS is 1/sqrt(5) of
    // the part, so the noise in the mix is sqrt(5) = 6.99 dB louder than the signal-to-noise ratio says.
    const front = wav([...sine(2000, 50, 20_000), ...new Array(8000).fill(0)]);
    expect(snrOf(mixAt(sentence, front, 0), front)).toBeCloseTo(-6.99, 1);
  });

  it('adds the noise from its first sample and no more of it than the sentence has samples', () => {
    const late = wav([...new Array(2000).fill(0), ...sine(8000, 50, 20_000)]);
    expect(mixAt(sentence, late, 0).samples).toEqual(sentence.samples);
  });

  it('is the sentence at its level when there is no noise, and the mix otherwise', () => {
    const speech = wav(sine(2000, 100, 8000));
    expect(rebuildStimulus(speech, noise, { levelDb: 66, snrDb: null }).samples).toEqual(
      sentence.samples,
    );
    expect(rebuildStimulus(speech, noise, { levelDb: 66, snrDb: 2 }).samples).toEqual(
      mixAt(sentence, noise, 2).samples,
    );
  });

  it('refuses another sample rate and a noise that is shorter than the sentence', () => {
    expect(() => mixAt(sentence, wav(sine(10_000, 50, 20_000), 16_000), 0)).toThrow(
      'the sentence has 22050 Hz and the noise 16000 Hz',
    );
    expect(() => mixAt(sentence, wav(sine(1999, 50, 20_000)), 0)).toThrow(
      'the noise has 1999 samples, fewer than the 2000 of the sentence',
    );
  });

  it('refuses a stimulus that clips', () => {
    // A flat sentence and a noise that is one loud sample: the mix is a spike of five times full scale.
    const flat = wav(new Array(100).fill(16_384));
    const spike = wav([32_767, ...new Array(99).fill(0)]);
    expect(() => mixAt(flat, spike, -20)).toThrow('the stimulus clips');
  });

  it('makes the same bytes for the same signals', () => {
    let seed = 12_345;
    const random = (length: number, peak: number) =>
      Array.from({ length }, () => {
        seed = (Math.imul(seed, 1_103_515_245) + 12_345) & 0x7fffffff;
        return ((seed >> 8) % (2 * peak + 1)) - peak;
      });
    const speech = wav(random(2000, 6000));
    const background = wav(random(4000, 10_000));
    const made = rebuildStimulus(speech, background, { levelDb: 68, snrDb: -2 });
    // The hash of the bytes that an independent implementation of the two scripts makes (numpy).
    expect(sha256(wavBytes(made))).toBe(
      '3ab5e813e1268ad5daf666476cb905540f6bccf966e47f838e7aa48bad7913f7',
    );
  });
});
