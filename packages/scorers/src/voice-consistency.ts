import {
  type AudioEmbeddingClient,
  type AudioEmbeddingReply,
  infrastructureError,
  type Pcm16,
  type Scorer,
} from '@trialkit/core';
import { optionNames, readEmbeddingVectors, rejectUnknownKeys } from '@trialkit/core/internal';
import { misuseError } from '@trialkit/core/util';
import {
  callAudioModel,
  checkAudioModel,
  checkAudioOptions,
  checkAudioThreshold,
} from './audio-common.js';
import { digitallySilent } from './audio-pcm.js';
import { meetsSimilarityThreshold, pickOutput } from './common.js';
import { readVoiceEvidence, type VoiceEvidence } from './voice-evidence.js';

export interface VoiceConsistencyOptions<O> {
  /** The app's audio embedding client. Required. */
  model: AudioEmbeddingClient;
  /** The lowest acceptable pair similarity, from 0 to 1. Required. */
  threshold: number;
  /** Selects the call timeline. Default: the whole output. */
  output?: ((output: O) => VoiceEvidence | undefined) | undefined;
  /** Default: `voice-consistency`. */
  name?: string | undefined;
}

const WHO = 'voiceConsistency';
const OPTIONS = optionNames<VoiceConsistencyOptions<unknown>>({
  model: true,
  threshold: true,
  output: true,
  name: true,
});
const MAX_CLIPS = 64;

function speechClips(value: unknown): { clips: Pcm16[]; ids: string[] } {
  const { turns } = readVoiceEvidence(value);
  const clips: Pcm16[] = [];
  const ids: string[] = [];
  for (const turn of turns) {
    const clip = turn.audio;
    if (turn.role !== 'assistant' || !clip || turn.speech?.length === 0 || digitallySilent(clip))
      continue;
    if (clips.length === MAX_CLIPS)
      throw misuseError(`${WHO}: use at most ${MAX_CLIPS} assistant speech clips`);
    clips.push(clip);
    ids.push(turn.id);
  }
  return { clips, ids };
}

function snapshotVectors(reply: AudioEmbeddingReply, count: number, id: string): number[][] {
  let vectors: number[][] | string;
  try {
    vectors = readEmbeddingVectors(reply?.vectors, count, true);
  } catch (cause) {
    throw infrastructureError(`${id} reply unreadable: cannot read vectors`, { cause });
  }
  if (typeof vectors === 'string') throw infrastructureError(`${id} reply unreadable: ${vectors}`);
  return vectors;
}

/** Scale the snapshot in place and return its squared norm. */
function scaleVector(vector: number[], id: string): number {
  let scale = 0;
  for (const coordinate of vector) scale = Math.max(scale, Math.abs(coordinate));
  if (scale === 0) throw infrastructureError(`${id} reply unreadable: cannot score a zero vector`);
  let squared = 0;
  for (let i = 0; i < vector.length; i++) {
    const scaled = (vector[i] as number) / scale;
    vector[i] = scaled;
    squared += scaled * scaled;
  }
  return squared;
}

function dot(left: readonly number[], right: readonly number[]): number {
  let sum = 0;
  for (let i = 0; i < left.length; i++) sum += (left[i] as number) * (right[i] as number);
  return sum;
}

function worstPair(
  vectors: number[][],
  id: string,
): { left: number; right: number; cosine: number } {
  const norms = vectors.map((vector) => scaleVector(vector, id));
  const worst = { left: 0, right: 1, cosine: Infinity };
  for (let i = 0; i < vectors.length - 1; i++) {
    const a = vectors[i] as number[];
    const norm = norms[i] as number;
    for (let j = i + 1; j < vectors.length; j++) {
      const b = vectors[j] as number[];
      const cosine = Math.min(1, Math.max(0, dot(a, b) / Math.sqrt(norm * (norms[j] as number))));
      if (cosine < worst.cosine) {
        worst.left = i;
        worst.right = j;
        worst.cosine = cosine;
      }
    }
  }
  return worst;
}

/** Compare assistant speech clips in the app's voice embedding space. */
export function voiceConsistency<O = unknown>(
  options: VoiceConsistencyOptions<O>,
): Scorer<unknown, O> {
  rejectUnknownKeys(WHO, options, OPTIONS);
  const { model, threshold, output, name = 'voice-consistency' } = options;
  checkAudioOptions(WHO, output, name);
  const modelId = checkAudioModel(model, WHO, 'embed');
  checkAudioThreshold(WHO, threshold);
  return {
    name,
    version: `1:threshold=${threshold}`,
    async score({ output: raw, ctx }) {
      const { clips, ids } = speechClips(pickOutput(raw, output));
      const eligible = clips.length;
      const data = { modelId, threshold, eligible, pairCount: (eligible * (eligible - 1)) / 2 };
      if (eligible < 3) {
        return {
          value: 0,
          pass: false,
          reason: 'requires three assistant speech clips',
          data: { ...data, pairCount: 0 },
        };
      }
      const reply = await callAudioModel(modelId, ctx, () => model.embed(clips, ctx.signal));
      const { left, right, cosine } = worstPair(snapshotVectors(reply, eligible, modelId), modelId);
      return {
        value: cosine,
        pass: meetsSimilarityThreshold(cosine, threshold, 1e-12),
        data: { ...data, worstPair: [ids[left] as string, ids[right] as string], cosine },
      };
    },
  };
}
