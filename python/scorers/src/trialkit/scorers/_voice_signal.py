"""Integer energy windows for recorded PCM16."""

from __future__ import annotations

import struct
import zlib
from array import array
from collections import deque
from collections.abc import Iterator

from ._audio_pcm import Pcm16

_FRAME = (struct.Struct("<h"), struct.Struct("<hh"))


def energy_window_size(sample_rate_hz: int) -> int:
    return max(1, sample_rate_hz // 50)


def energy_windows(
    clip: Pcm16,
    *,
    start_frame: int = 0,
    end_frame: int | None = None,
    first_window_frames: int | None = None,
) -> Iterator[int]:
    """Classify windows as digital zero (0), quiet (1), or active (2)."""
    view = memoryview(clip.pcm)
    frame = _FRAME[clip.channels - 1]
    window_bytes = energy_window_size(clip.sample_rate_hz) * frame.size
    limit = len(view) if end_frame is None else end_frame * frame.size
    start = start_frame * frame.size
    boundary = start + (
        window_bytes if first_window_frames is None else first_window_frames * frame.size
    )
    while start < limit:
        end = min(boundary, limit)
        data = view[start:end]
        start = end
        boundary += window_bytes
        left = 0
        right = 0
        if clip.channels == 1:
            for (sample,) in frame.iter_unpack(data):
                left += sample * sample
        else:
            for sample, other in frame.iter_unpack(data):
                left += sample * sample
                right += other * other
        peak = max(left, right)
        yield 2 if peak >= len(data) // frame.size * 512**2 else 0 if peak == 0 else 1


FrameRange = tuple[int, int]


def frame_count(clip: Pcm16) -> int:
    return len(clip.pcm) // (clip.channels * 2)


def inspect_activity(clip: Pcm16, *, seek_dropout: bool) -> tuple[int | None, FrameRange | None]:
    width = energy_window_size(clip.sample_rate_hz)
    complete = frame_count(clip) // width
    onset = None
    active = 0
    zeros = 0
    for index, energy in enumerate(energy_windows(clip)):
        if energy == 2 and onset is None:
            onset = index * width
        if (onset is not None and not seek_dropout) or index == complete:
            break
        if energy == 2:
            active += 1
            if active == 2 and 2 <= zeros <= 10:
                return onset, ((index - 1 - zeros) * width, (index - 1) * width)
        else:
            if energy != 0 or active == 1:
                zeros = 0
            elif active >= 2:
                zeros = 1
            elif zeros != 0:
                zeros += 1
            active = 0
    return onset, None


def active_onset_frame(clip: Pcm16, start: int, end: int) -> int | None:
    """Scan a clip's original window grid without reading frames outside the range."""
    width = energy_window_size(clip.sample_rate_hz)
    first_width = width - start % width
    following = start + first_width
    frame = start
    for energy in energy_windows(
        clip, start_frame=start, end_frame=end, first_window_frames=first_width
    ):
        if energy == 2:
            return frame
        frame = following
        following += width
    return None


def active_tail(clip: Pcm16) -> FrameRange | None:
    end = frame_count(clip)
    start = end - 2 * energy_window_size(clip.sample_rate_hz)
    if start < 0:
        return None
    return (
        (start, end)
        if all(energy == 2 for energy in energy_windows(clip, start_frame=start))
        else None
    )


class _CycleFeature:
    def __init__(self) -> None:
        self._min: deque[tuple[int, int]] = deque()
        self._max: deque[tuple[int, int]] = deque()

    def add(self, start: int, value: int) -> None:
        while self._min and self._min[-1][1] >= value:
            self._min.pop()
        while self._max and self._max[-1][1] <= value:
            self._max.pop()
        point = start, value
        self._min.append(point)
        self._max.append(point)

    def discard(self, start: int) -> None:
        if self._min and self._min[0][0] == start:
            self._min.popleft()
        if self._max and self._max[0][0] == start:
            self._max.popleft()

    def fits(self, reference: int, *, is_peak: bool) -> bool:
        tolerance = max(16, reference // 20) if is_peak else 1
        return self._min[0][1] >= reference - tolerance and self._max[0][1] <= reference + tolerance

    def clear(self) -> None:
        self._min.clear()
        self._max.clear()


class _ToneWindow:
    def __init__(self) -> None:
        self._cycles: deque[tuple[int, int, int, int]] = deque()
        self._period = _CycleFeature()
        self._high = _CycleFeature()
        self._low = _CycleFeature()

    def add(self, start: int, length: int, high: int, low: int) -> None:
        self._cycles.append((start, length, high, low))
        self._period.add(start, length)
        self._high.add(start, high)
        self._low.add(start, low)

    def first_match(self, end: int, min_span: int) -> int | None:
        # Test each start at its first eligible end. A mismatch only rules out that start.
        while self._cycles:
            start, length, high, low = self._cycles[0]
            if end - start < min_span:
                return None
            if (
                self._period.fits(length, is_peak=False)
                and self._high.fits(high, is_peak=True)
                and self._low.fits(low, is_peak=True)
            ):
                return start
            self._cycles.popleft()
            self._period.discard(start)
            self._high.discard(start)
            self._low.discard(start)
        return None

    def clear(self) -> None:
        self._cycles.clear()
        self._period.clear()
        self._high.clear()
        self._low.clear()


def _tone_on_channel(clip: Pcm16, channel: int, before: int) -> FrameRange | None:
    fmt = _FRAME[clip.channels - 1]
    min_period = (clip.sample_rate_hz + 1199) // 1200
    max_period = clip.sample_rate_hz // 70
    min_span = (clip.sample_rate_hz * 2 + 4) // 5
    crossing = -1
    window: _ToneWindow | None = None
    high = low = previous = 0
    for i, samples in enumerate(fmt.iter_unpack(memoryview(clip.pcm)[: before * fmt.size])):
        sample = samples[channel]
        if sample > 0 and previous <= 0:
            length = i - crossing
            if crossing < 0 or not min_period <= length <= max_period or high < 512 or low < 512:
                if window is not None:
                    window.clear()
            else:
                if window is None:
                    window = _ToneWindow()
                window.add(crossing, length, high, low)
                start = window.first_match(i, min_span)
                if start is not None:
                    return start, i
            crossing = i
            high = low = 0
        high = max(high, sample)
        low = max(low, -sample)
        previous = sample
    return None


def held_tone_range(clip: Pcm16) -> tuple[FrameRange, int] | None:
    frames = frame_count(clip)
    if frames * 5 < clip.sample_rate_hz * 2 or clip.sample_rate_hz < 140:
        return None
    left = _tone_on_channel(clip, 0, frames)
    if clip.channels == 2:
        right = _tone_on_channel(clip, 1, frames if left is None else left[1])
        if right is not None:
            return right, 1
    return None if left is None else (left, 0)


def _repeat_end(
    view: memoryview, size: int, active: array[int], hashes: array[int]
) -> FrameRange | None:
    best = None
    best_end = len(hashes) + 1
    for period in range(10, 51):
        if 3 * period >= best_end:
            break
        run = 0
        for right in range(period, best_end - 1):
            run = run + 1 if hashes[right] == hashes[right - period] else 0
            if run < 2 * period:
                continue
            first = right + 1 - 3 * period
            if not 0 < active[first + period] - active[first] < period:
                continue
            # A fingerprint match is only a candidate. Drop the prefix through the first collision.
            for left in range(first, first + 2 * period):
                start = left * size
                other = (left + period) * size
                if view[start : start + size] != view[other : other + size]:
                    run = right - (left + period)
                    break
            else:
                best_end = right + 1
                best = first, best_end
                break
    return best


def loop_range(clip: Pcm16) -> FrameRange | None:
    if clip.sample_rate_hz < 1000:
        return None
    width = energy_window_size(clip.sample_rate_hz)
    count = frame_count(clip) // width
    if count < 30:
        return None
    active = array("I", [0])
    total = 0
    for i, energy in enumerate(energy_windows(clip)):
        if i == count:
            break
        total += energy == 2
        active.append(total)
    if total in (0, count):
        return None
    size = width * clip.channels * 2
    view = memoryview(clip.pcm)
    hashes = array("I", (zlib.adler32(view[i : i + size]) for i in range(0, count * size, size)))
    repeat = _repeat_end(view, size, active, hashes)
    return None if repeat is None else (repeat[0] * width, repeat[1] * width)
