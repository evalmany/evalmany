import { type Pcm16, viewOf } from './audio-pcm.js';

export const energyWindowSize = (sampleRateHz: number): number =>
  Math.max(1, Math.floor(sampleRateHz / 50));

/** Classify windows as digital zero (0), quiet (1), or active (2). */
export function* energyWindows(
  { pcm, channels, sampleRateHz }: Pcm16,
  startFrame = 0,
  endFrame = pcm.byteLength / (channels * 2),
  firstWindowFrames?: number,
): Generator<0 | 1 | 2> {
  const view = viewOf(pcm);
  const stride = channels * 2;
  const windowBytes = energyWindowSize(sampleRateHz) * stride;
  const limit = endFrame * stride;
  let offset = startFrame * stride;
  let boundary =
    offset + (firstWindowFrames === undefined ? windowBytes : firstWindowFrames * stride);
  while (offset < limit) {
    const end = Math.min(boundary, limit);
    const size = end - offset;
    boundary += windowBytes;
    let left = 0;
    let right = 0;
    for (; offset < end; offset += stride) {
      const sample = view.getInt16(offset, true);
      left += sample * sample;
      if (channels === 2) {
        const other = view.getInt16(offset + 2, true);
        right += other * other;
      }
    }
    const peak = Math.max(left, right);
    if (peak >= (size / stride) * 512 ** 2) yield 2;
    else yield peak === 0 ? 0 : 1;
  }
}

export type FrameRange = readonly [start: number, end: number];

export const frameCount = (clip: Pcm16): number => clip.pcm.byteLength / (clip.channels * 2);

export interface Activity {
  onset: number | undefined;
  dropout?: FrameRange;
  frameRange?: FrameRange;
}

function nextZeroRun(energy: number, precedingActive: number, zeros: number): number {
  if (energy !== 0 || precedingActive === 1) return 0;
  if (precedingActive >= 2) return 1;
  return zeros === 0 ? 0 : zeros + 1;
}

export function inspectActivity(clip: Pcm16, seekDropout: boolean): Activity {
  const width = energyWindowSize(clip.sampleRateHz);
  const complete = Math.floor(frameCount(clip) / width);
  let onset: number | undefined;
  let active = 0;
  let zeros = 0;
  let index = 0;
  for (const energy of energyWindows(clip)) {
    if (energy === 2 && onset === undefined) onset = index * width;
    if ((onset !== undefined && !seekDropout) || index === complete) break;
    if (energy === 2) {
      active++;
      if (active === 2 && zeros >= 2 && zeros <= 10) {
        return { onset, dropout: [(index - 1 - zeros) * width, (index - 1) * width] };
      }
    } else {
      zeros = nextZeroRun(energy, active, zeros);
      active = 0;
    }
    index++;
  }
  return { onset };
}

/** Scan a clip's original window grid without reading frames outside the range. */
export function activeOnsetFrame(clip: Pcm16, start: number, end: number): number | undefined {
  const width = energyWindowSize(clip.sampleRateHz);
  const firstWidth = width - (start % width);
  let next = start + firstWidth;
  let frame = start;
  for (const energy of energyWindows(clip, start, end, firstWidth)) {
    if (energy === 2) return frame;
    frame = next;
    next += width;
  }
  return undefined;
}

export function activeTail(clip: Pcm16): FrameRange | undefined {
  const end = frameCount(clip);
  const start = end - 2 * energyWindowSize(clip.sampleRateHz);
  if (start < 0) return;
  for (const energy of energyWindows(clip, start)) {
    if (energy !== 2) return;
  }
  return [start, end];
}

// At up to 1,200 cycles per second, a 400 ms window needs at most 480 cycles.
const CYCLE_CAPACITY = 512;
const CYCLE_MASK = CYCLE_CAPACITY - 1;

/** A monotonic queue: each cycle enters and leaves at most once. */
class CycleMinimum {
  readonly #slots = new Uint16Array(CYCLE_CAPACITY);
  readonly #values = new Int32Array(CYCLE_CAPACITY);
  #first = 0;
  #end = 0;

  add(slot: number, value: number): void {
    while (this.#first !== this.#end) {
      const back = (this.#end - 1) & CYCLE_MASK;
      if ((this.#values[back] ?? 0) < value) break;
      this.#end = back;
    }
    this.#slots[this.#end] = slot;
    this.#values[this.#end] = value;
    this.#end = (this.#end + 1) & CYCLE_MASK;
  }

  discard(slot: number): void {
    if (this.#first !== this.#end && this.#slots[this.#first] === slot) {
      this.#first = (this.#first + 1) & CYCLE_MASK;
    }
  }

  get minimum(): number {
    return this.#values[this.#first] ?? 0;
  }

  clear(): void {
    this.#first = this.#end = 0;
  }
}

class CycleFeature {
  readonly #values = new Int32Array(CYCLE_CAPACITY);
  readonly #min = new CycleMinimum();
  readonly #negatedMax = new CycleMinimum();

  add(slot: number, value: number): void {
    this.#values[slot] = value;
    this.#min.add(slot, value);
    this.#negatedMax.add(slot, -value);
  }

  fits(slot: number, isPeak: boolean): boolean {
    const reference = this.#values[slot] ?? 0;
    const tolerance = isPeak ? Math.max(16, Math.floor(reference / 20)) : 1;
    return (
      this.#min.minimum >= reference - tolerance &&
      -this.#negatedMax.minimum <= reference + tolerance
    );
  }

  discard(slot: number): void {
    this.#min.discard(slot);
    this.#negatedMax.discard(slot);
  }

  clear(): void {
    this.#min.clear();
    this.#negatedMax.clear();
  }
}

class ToneWindow {
  readonly #starts = new Int32Array(CYCLE_CAPACITY);
  readonly #period = new CycleFeature();
  readonly #high = new CycleFeature();
  readonly #low = new CycleFeature();
  #first = 0;
  #end = 0;

  add(start: number, length: number, high: number, low: number): void {
    const slot = this.#end;
    this.#starts[slot] = start;
    this.#period.add(slot, length);
    this.#high.add(slot, high);
    this.#low.add(slot, low);
    this.#end = (slot + 1) & CYCLE_MASK;
  }

  /** Test each start at its first eligible end. A mismatch only rules out that start. */
  firstMatch(end: number, minSpan: number): number | undefined {
    while (this.#first !== this.#end) {
      const slot = this.#first;
      const start = this.#starts[slot] ?? 0;
      if (end - start < minSpan) return;
      if (
        this.#period.fits(slot, false) &&
        this.#high.fits(slot, true) &&
        this.#low.fits(slot, true)
      ) {
        return start;
      }
      this.#period.discard(slot);
      this.#high.discard(slot);
      this.#low.discard(slot);
      this.#first = (slot + 1) & CYCLE_MASK;
    }
    return undefined;
  }

  clear(): void {
    this.#first = this.#end = 0;
    this.#period.clear();
    this.#high.clear();
    this.#low.clear();
  }
}

function toneOnChannel(
  clip: Pcm16,
  view: DataView,
  channel: number,
  before: number,
): FrameRange | undefined {
  const stride = clip.channels * 2;
  const minPeriod = Math.ceil(clip.sampleRateHz / 1200);
  const maxPeriod = Math.floor(clip.sampleRateHz / 70);
  const minSpan = Math.ceil((clip.sampleRateHz * 2) / 5);
  let crossing = -1;
  let window: ToneWindow | undefined;
  let high = 0;
  let low = 0;
  let previous = 0;
  for (let frame = 0; frame < before; frame++) {
    const sample = view.getInt16(frame * stride + channel * 2, true);
    const crossed = sample > 0 && previous <= 0;
    previous = sample;
    if (!crossed) {
      high = Math.max(high, sample);
      low = Math.max(low, -sample);
      continue;
    }
    const length = frame - crossing;
    if (crossing < 0 || length < minPeriod || length > maxPeriod || high < 512 || low < 512) {
      window?.clear();
    } else {
      window ??= new ToneWindow();
      window.add(crossing, length, high, low);
      const start = window.firstMatch(frame, minSpan);
      if (start !== undefined) return [start, frame];
    }
    crossing = frame;
    high = sample;
    low = 0;
  }
  return undefined;
}

export function heldToneRange(clip: Pcm16): { range: FrameRange; channel: number } | undefined {
  const frames = frameCount(clip);
  if (frames * 5 < clip.sampleRateHz * 2 || clip.sampleRateHz < 140) return;
  const view = viewOf(clip.pcm);
  const left = toneOnChannel(clip, view, 0, frames);
  if (clip.channels === 2) {
    const right = toneOnChannel(clip, view, 1, left?.[1] ?? frames);
    if (right) return { range: right, channel: 1 };
  }
  return left ? { range: left, channel: 0 } : undefined;
}

function fingerprint(bytes: Uint8Array, start: number, size: number): number {
  let a = 1;
  let b = 0;
  for (let i = start; i < start + size; i++) {
    a += bytes[i] ?? 0;
    b += a;
  }
  return (b % 65521) * 65536 + (a % 65521);
}

function sameWindow(bytes: Uint8Array, left: number, right: number, size: number): boolean {
  for (let offset = 0; offset < size; offset++) {
    if (bytes[left + offset] !== bytes[right + offset]) return false;
  }
  return true;
}

function activePrefix(clip: Pcm16, count: number): Uint32Array | undefined {
  const active = new Uint32Array(count + 1);
  let windows = 0;
  let total = 0;
  for (const energy of energyWindows(clip)) {
    if (windows === count) break;
    if (energy === 2) total++;
    windows++;
    active[windows] = total;
  }
  return total > 0 && total < count ? active : undefined;
}

function firstUnequalWindow(pcm: Uint8Array, size: number, first: number, period: number): number {
  let left = first;
  for (; left < first + 2 * period; left++) {
    if (!sameWindow(pcm, left * size, (left + period) * size, size)) break;
  }
  return left;
}

function loopAtPeriod(
  pcm: Uint8Array,
  size: number,
  hashes: Uint32Array,
  active: Uint32Array,
  period: number,
  before: number,
): FrameRange | undefined {
  let run = 0;
  for (let right = period; right + 1 < before; right++) {
    run = hashes[right] === hashes[right - period] ? run + 1 : 0;
    if (run < 2 * period) continue;
    const first = right + 1 - 3 * period;
    const voiced = (active[first + period] ?? 0) - (active[first] ?? 0);
    if (voiced === 0 || voiced === period) continue;
    // A fingerprint match is only a candidate. Drop the prefix through the first collision.
    const unequal = firstUnequalWindow(pcm, size, first, period);
    if (unequal === first + 2 * period) return [first, right + 1];
    run = right - (unequal + period);
  }
  return undefined;
}

export function loopRange(clip: Pcm16): FrameRange | undefined {
  if (clip.sampleRateHz < 1000) return;
  const width = energyWindowSize(clip.sampleRateHz);
  const count = Math.floor(frameCount(clip) / width);
  if (count < 30) return;
  const active = activePrefix(clip, count);
  if (!active) return;

  const size = width * clip.channels * 2;
  const hashes = new Uint32Array(count);
  for (let i = 0; i < count; i++) hashes[i] = fingerprint(clip.pcm, i * size, size);
  let best: FrameRange | undefined;
  let bestEnd = count + 1;
  for (let period = 10; period <= 50 && 3 * period < bestEnd; period++) {
    const range = loopAtPeriod(clip.pcm, size, hashes, active, period, bestEnd);
    if (range) {
      bestEnd = range[1];
      best = [range[0] * width, bestEnd * width];
    }
  }
  return best;
}
