// Generated calls for the audio and voice scorers: clips of silence, tones, noise, clipped rails,
// clicks and repeated blocks, on turns with and without times. The samples travel as base64 text
// (`pcm`); `scorers.mjs` and `scorer_ops.py` turn them into bytes.
import fc from 'fast-check';

/** The scorers that take a whole call (`VoiceEvidence`) and use no option. */
export const callScorerNames = [
  'agentResponsiveness',
  'voiceReliability',
  'audioGlitch',
  'audioIntegrity',
  'deadStream',
  'audioDropout',
  'heldTone',
  'abruptCutoff',
  'audioLoop',
];
export const audioScorerNames = [...callScorerNames, 'audioClipping', 'responseLatency'];

// An amplitude of 511 or 512 sits on the line between quiet and active audio.
// Lengths are multiples of one energy window (20 ms) except 1 and 3, which end in a short window.
const MILLISECONDS = [1, 3, 20, 40, 100, 200, 700];
const SEGMENT_KINDS = ['silence', 'silence', 'tone', 'noise', 'rail', 'sine', 'click', 'dc'];
const segment = fc.record({
  kind: fc.constantFrom(...SEGMENT_KINDS),
  ms: fc.constantFrom(...MILLISECONDS),
  amplitude: fc.constantFrom(200, 511, 512, 512, 1024, 8000, 20000, 32767),
  period: fc.constantFrom(2, 3, 5, 8, 20, 50),
  seed: fc.integer(),
  mirror: fc.constantFrom(true, true, false),
});
// Three copies of a block that mixes noise and silence: the shape of an audio loop.
const repeat = fc.option(
  fc.record({
    activeMs: fc.constantFrom(60, 100, 120, 200, 500),
    quietMs: fc.constantFrom(40, 60, 100, 500),
    seed: fc.integer(),
    at: fc.nat(),
  }),
  { nil: undefined, freq: 6 },
);
const clipShape = fc.record({
  rate: fc.constantFrom(1000, 1000, 1000, 8000),
  channels: fc.constantFrom(1, 1, 2),
  segments: fc.array(segment, { minLength: 1, maxLength: 5 }),
  repeat,
});

// A small linear generator: one integer is the seed of a run of noise.
function noise(seed) {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 4294967296;
  };
}

function frames({ kind, ms, amplitude, period, seed, mirror }, rate, channels) {
  // At 8000 Hz a long segment would make a large request.
  const count = Math.max(1, (Math.min(ms, rate > 1000 ? 100 : ms) * rate) / 1000);
  const next = noise(seed);
  const sample = (index) =>
    ({
      silence: () => 0,
      tone: () => (Math.floor(index / Math.max(1, period >> 1)) % 2 === 0 ? amplitude : -amplitude),
      noise: () => Math.floor(next() * (2 * amplitude + 1)) - amplitude,
      rail: () => (next() < 0.9 ? 32767 : -32768),
      sine: () => Math.trunc(amplitude * Math.sin((2 * Math.PI * index) / period)),
      click: () => (index % 97 === 0 ? amplitude : 0),
      dc: () => Math.trunc(amplitude / 4),
    })[kind]();
  return Array.from({ length: count }, (_frame, index) => {
    const first = sample(index);
    return Array.from({ length: channels }, (_sample, channel) =>
      channel === 0 || mirror ? first : Math.floor(next() * (2 * amplitude + 1)) - amplitude,
    );
  });
}

function clipOf({ rate, channels, segments, repeat: block }) {
  const parts = segments.map((one) => frames(one, rate, channels));
  if (block !== undefined) {
    const piece = [
      ...frames(
        {
          kind: 'noise',
          ms: block.activeMs,
          amplitude: 8000,
          period: 2,
          seed: block.seed,
          mirror: true,
        },
        rate,
        channels,
      ),
      ...frames(
        { kind: 'silence', ms: block.quietMs, amplitude: 0, period: 2, seed: 0, mirror: true },
        rate,
        channels,
      ),
    ];
    parts.splice(block.at % (parts.length + 1), 0, piece, piece, piece);
  }
  const samples = Int16Array.from(parts.flat(2));
  return {
    pcm: Buffer.from(samples.buffer).toString('base64'),
    channels,
    sampleRateHz: rate,
  };
}

const turnChoice = fc.record({
  role: fc.constantFrom('caller', 'assistant', 'assistant', 'system'),
  placed: fc.constantFrom(true, true, true, true, false),
  gap: fc.constantFrom(0, 100, 500, 1200, 2000, 4000),
  ended: fc.constantFrom(false, false, true),
  length: fc.constantFrom(0, 50, 100, 200, 1000, 2000),
  audio: fc.oneof(
    { weight: 8, arbitrary: clipShape },
    { weight: 1, arbitrary: fc.constant(null) },
    { weight: 1, arbitrary: fc.constant(undefined) },
  ),
  interrupted: fc.option(fc.boolean(), { nil: undefined, freq: 7 }),
  transcript: fc.option(fc.constantFrom('hello', 'Hello?'), { nil: undefined, freq: 10 }),
  lead: fc.constantFrom(-300, -50, 0, 300, 2000),
});
const callChoice = fc.record({
  turns: fc.array(turnChoice, { minLength: 1, maxLength: 7 }),
  endAfter: fc.option(fc.constantFrom(0, 100, 1000, 3000), { nil: undefined, freq: 3 }),
  endReason: fc.option(
    fc.constantFrom('completed', 'caller-hangup', 'assistant-hangup', 'unexpected', 'unknown'),
    { nil: undefined, freq: 3 },
  ),
});

function turnOf(choice, id, startMs) {
  const turn = { id, role: choice.role };
  if (choice.placed) turn.startMs = startMs;
  if (choice.ended && choice.placed) turn.endMs = startMs + choice.length;
  if (choice.role !== 'caller') {
    if (choice.audio !== undefined) turn.audio = choice.audio && clipOf(choice.audio);
    if (choice.interrupted !== undefined) turn.interrupted = choice.interrupted;
  }
  if (choice.transcript !== undefined) turn.transcript = choice.transcript;
  return turn;
}

/**
 * One call as `{ call, replies, exchanges }`: the timeline for the call scorers, the clips for
 * `audioClipping` and the clip starts with caller endpoints for `responseLatency`.
 */
export const voiceCalls = callChoice.map(({ turns, endAfter, endReason }) => {
  const starts = turns.map((_turn, index) =>
    turns.slice(0, index).reduce((sum, { gap }) => sum + gap, 0),
  );
  const built = turns.map((choice, index) => turnOf(choice, `t${index}`, starts[index]));
  const end = starts.at(-1) + turns.at(-1).gap;
  return {
    call: {
      turns: built,
      ...(endAfter !== undefined && { callEndMs: end + endAfter }),
      ...(endReason !== undefined && { callEndReason: endReason }),
    },
    replies: built.filter(({ audio }) => audio).map(({ id, audio }) => ({ id, audio })),
    exchanges: built.flatMap(({ id, audio }, index) =>
      audio
        ? [
            {
              id,
              callerSpeechEndMs: Math.max(0, starts[index] + turns[index].lead),
              reply: { startMs: starts[index], audio },
            },
          ]
        : [],
    ),
  };
});
