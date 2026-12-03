"""Pin the shared timeline and energy contracts."""

import asyncio
import struct
from typing import Any

import pytest

from trialkit.core import Dataset, EvalCase, EvalDefinition, run_eval
from trialkit.scorers._voice_evidence import read_voice_evidence
from trialkit.scorers._voice_signal import energy_windows
from trialkit.scorers.audio import (
    Pcm16,
    Scorer,
    VoiceEvidence,
    VoiceTurn,
    abrupt_cutoff,
    agent_responsiveness,
    audio_dropout,
    audio_glitch,
    audio_integrity,
    audio_loop,
    dead_stream,
    held_tone,
    voice_reliability,
)

from .support import read_fixture, score

FIXTURE = read_fixture("voice-evidence.json")


def pcm_of(row: dict[str, Any]) -> Pcm16:
    channels = row["channels"]
    pcm = b"".join(
        b"".join(struct.pack(f"<{channels}h", *frame) for frame in pattern) * count
        for count, pattern in row["runs"]
    )
    return Pcm16(pcm=pcm, sample_rate_hz=row["sampleRateHz"], channels=channels)


def timeline_input(raw: dict[str, Any], clips: dict[str, Any]) -> dict[str, Any]:
    result = dict(raw)
    for source, target in (("callEndReason", "call_end_reason"), ("callEndMs", "call_end_ms")):
        if source in result:
            result[target] = result.pop(source)
    if "turns" in raw:
        result["turns"] = []
        for original in raw["turns"]:
            turn = dict(original)
            for source, target in (("startMs", "start_ms"), ("endMs", "end_ms")):
                if source in turn:
                    turn[target] = turn.pop(source)
            if "clip" in turn:
                turn["audio"] = pcm_of(clips[turn.pop("clip")])
            result["turns"].append(turn)
    return result


@pytest.mark.parametrize("row", FIXTURE["timelines"], ids=lambda row: row["name"])
def test_timeline(row: dict[str, Any]) -> None:
    evidence = timeline_input(row["input"], FIXTURE["clips"])
    if "error" in row:
        with pytest.raises(ValueError, match=row["error"]):
            read_voice_evidence(evidence)
    else:
        assert [turn.id for turn in read_voice_evidence(evidence).turns] == row["ids"]


def test_timeline_length_and_entries_come_from_list_storage() -> None:
    class AlternateTurns(list[VoiceTurn]):
        def __len__(self) -> int:
            return 0

    turns = AlternateTurns({"id": f"r{i}", "role": "assistant"} for i in range(1001))
    with pytest.raises(ValueError, match="at most 1000 entries"):
        read_voice_evidence({"turns": turns})


def test_timeline_refuses_container_subclasses() -> None:
    class AlternateList(list[VoiceTurn]):
        pass

    class AlternateTuple(tuple[VoiceTurn, ...]):
        pass

    for turns in (AlternateList(), AlternateTuple()):
        with pytest.raises(ValueError, match="built-in list or tuple"):
            read_voice_evidence({"turns": turns})


def test_timeline_accepts_a_plain_tuple() -> None:
    turn = VoiceTurn(id="reply", role="assistant")
    timeline = read_voice_evidence(VoiceEvidence(turns=(turn,)))
    assert [entry.id for entry in timeline.turns] == ["reply"]


def test_timeline_snapshots_all_turns_before_reading_input_fields() -> None:
    turns: list[VoiceTurn] = []

    class ClearingId(str):
        def __hash__(self) -> int:
            turns.clear()
            return str.__hash__(self)

    turns.extend(
        [VoiceTurn(id=ClearingId("caller"), role="caller"), VoiceTurn(id="reply", role="assistant")]
    )
    timeline = read_voice_evidence({"turns": turns})
    assert [turn.id for turn in timeline.turns] == ["caller", "reply"]


@pytest.mark.parametrize("name", list(FIXTURE["clips"]))
def test_energy_windows(name: str) -> None:
    row = FIXTURE["clips"][name]
    assert list(energy_windows(pcm_of(row))) == row["energy"]


DETECTORS = {
    "dead-stream": dead_stream,
    "dropout": audio_dropout,
    "held-tone": held_tone,
    "abrupt-cutoff": abrupt_cutoff,
    "loop": audio_loop,
}
DEFECTS = read_fixture("voice-defects.json")


@pytest.mark.parametrize("row", DEFECTS["cases"], ids=lambda row: row["name"])
def test_detector(row: dict[str, Any]) -> None:
    check: Scorer[object, object, object] = DETECTORS[row["scorer"]]()
    assert check.version == "1"
    result = score(check, timeline_input(row, DEFECTS["clips"]))
    events = [row["event"]] if "event" in row else []
    eligible = row["eligible"]
    passed = eligible - len(events)
    assert result.value == (passed / eligible if eligible else 0)
    assert result.passed is (eligible > 0 and passed == eligible)
    assert result.data == {
        "eligible": eligible,
        "passed": passed,
        "eventCount": len(events),
        "componentEligible": {row["scorer"]: eligible},
        "events": events,
    }


def test_cutoff_only_reads_the_normalized_pcm_slice() -> None:
    backing = b"\0" * 120 + struct.pack("<h", 2048) * 40
    audio = Pcm16(pcm=memoryview(backing)[:120], channels=1, sample_rate_hz=1000)
    evidence = VoiceEvidence(
        call_end_reason="unexpected", turns=[VoiceTurn(id="r", role="assistant", audio=audio)]
    )
    check: Scorer[object, VoiceEvidence, object] = abrupt_cutoff()
    result = score(check, evidence)
    assert result.passed
    assert result.data == {
        "eligible": 1,
        "passed": 1,
        "componentEligible": {"abrupt-cutoff": 1},
        "eventCount": 0,
        "events": [],
    }


@pytest.mark.parametrize("wav", [False, True], ids=["pcm", "wav"])
def test_scorer_uses_admitted_bytes_after_the_caller_changes_them(*, wav: bool) -> None:
    row = read_fixture("audio.json")["wav"][0]
    source = bytearray.fromhex(row["hex"] if wav else row["pcmHex"])
    view = memoryview(source)
    size = len(row["pcmHex"]) // 2
    audio = view if wav else Pcm16(pcm=view, sample_rate_hz=1000, channels=1)

    class MutatingId(str):
        def __hash__(self) -> int:
            source[-size:] = b"\0" * size
            return str.__hash__(self)

    evidence = VoiceEvidence(
        turns=[
            VoiceTurn(id="r", role="assistant", audio=audio),
            VoiceTurn(id=MutatingId("later"), role="caller"),
        ]
    )
    check: Scorer[object, VoiceEvidence, object] = dead_stream()
    result = score(check, evidence)
    assert result.passed
    assert result.data is not None
    assert result.data["eligible"] == 1
    assert result.data["eventCount"] == 0


COMPOSITES = read_fixture("voice-composites.json")


@pytest.mark.parametrize("row", COMPOSITES["cases"], ids=lambda row: row["name"])
def test_composites(row: dict[str, Any]) -> None:
    evidence = timeline_input(row["input"], {**DEFECTS["clips"], **COMPOSITES["clips"]})
    glitch: Scorer[object, object, object] = audio_glitch()
    integrity: Scorer[object, object, object] = audio_integrity()
    for check, key in ((glitch, "glitch"), (integrity, "integrity")):
        assert check.name == f"audio-{key}"
        assert check.version == "1"
        data = row[key]
        eligible, passed = data["eligible"], data["passed"]
        result = score(check, evidence)
        assert result.value == (passed / eligible if eligible else 0)
        assert result.passed is (eligible > 0 and eligible == passed)
        assert result.reason == f"{passed}/{eligible} replies clear of audio-{key}"
        assert result.data == {**data, "eventCount": len(data["events"])}


def test_composite_caps_event_data_without_dropping_replies() -> None:
    audio = pcm_of(DEFECTS["clips"]["zero"])
    turns: list[VoiceTurn] = [
        {"id": f"r{i}", "role": "assistant", "audio": audio} for i in range(40)
    ]
    glitch: Scorer[object, object, object] = audio_glitch()
    integrity: Scorer[object, object, object] = audio_integrity()
    for check in (glitch, integrity):
        result = score(check, VoiceEvidence(turns=turns))
        assert not result.passed
        assert result.data is not None
        assert result.data["eligible"] == result.data["eventCount"] == 40
        assert result.data["passed"] == 0
        events = result.data["events"]
        assert isinstance(events, list)
        assert [e["id"] for e in events if isinstance(e, dict)] == [t["id"] for t in turns[:32]]


def test_composite_picker_separates_misuse_from_missing_or_undelivered() -> None:
    def evidence(id_: str) -> VoiceEvidence:
        turn = VoiceTurn(id=id_, role="assistant")
        if id_ == "bad":
            turn["audio"] = b"?"
        elif id_ == "silent":
            turn["audio"] = None
        return VoiceEvidence(turns=[turn])

    result = asyncio.run(
        run_eval(
            EvalDefinition(
                name="voice deliveries",
                dataset=Dataset(
                    cases=[EvalCase(id_, id_) for id_ in ("bad", "silent", "unmeasured")]
                ),
                task=lambda id_: id_,
                scorers=[audio_integrity(name="delivery", output=evidence)],
            )
        )
    )
    assert [case.outcome for case in result.cases] == ["error", "fail", "fail"]
    assert result.cases[0].trials[0].error_class == "misuse"
    trial = result.cases[1].trials[0]
    assert [(a.name, a.value) for a in trial.attachments] == [
        ("run", {"input": "silent", "output": "silent"})
    ]
    assert trial.scores[0].name == "delivery"
    assert trial.scores[0].data["events"] == [{"id": "silent", "code": "silent-reply"}]


EXCHANGES = read_fixture("voice-exchanges.json")
EXCHANGE_SCORERS = (agent_responsiveness, voice_reliability)
RESPONSIVE_COMPONENTS = dict.fromkeys(
    ("missing-answer", "silent-reply", "unexpected-call-end", "reprompt"), 0
)
INTEGRITY_COMPONENTS = dict.fromkeys(("abrupt-cutoff", "loop", "dropout", "clipping"), 0)


@pytest.mark.parametrize("row", EXCHANGES["cases"], ids=lambda row: row["name"])
def test_exchange_composites(row: dict[str, Any]) -> None:
    evidence = timeline_input(row["input"], {**DEFECTS["clips"], **EXCHANGES["clips"]})
    for factory in EXCHANGE_SCORERS:
        check: Scorer[object, object, object] = factory()
        reliable = factory is voice_reliability
        eligible = row["eligible"]
        passed = row.get("reliabilityPassed", row["passed"]) if reliable else row["passed"]
        events = row.get("reliabilityEvents", row["events"]) if reliable else row["events"]
        components = {**RESPONSIVE_COMPONENTS, **row["componentEligible"]}
        if reliable:
            components.update(INTEGRITY_COMPONENTS)
            components.update(row.get("integrityEligible", {}))
        name = "voice-reliability" if reliable else "agent-responsiveness"
        assert check.name == name
        assert check.version == "1"
        result = score(check, evidence)
        assert result.value == (passed / eligible if eligible else 0)
        assert result.passed is (eligible > 0 and passed == eligible)
        assert result.reason == f"{passed}/{eligible} exchanges clear of {name}"
        assert result.data == {
            "eligible": eligible,
            "passed": passed,
            "componentEligible": components,
            "events": events,
            "eventCount": len(events),
        }


def test_exchange_cap_for_missing_answers() -> None:
    cap = EXCHANGES["eventCap"]
    count, max_events, gap_ms = cap["exchanges"], cap["maxEvents"], cap["gapMs"]
    evidence = VoiceEvidence(
        turns=[
            VoiceTurn(id=f"c{i}", role="caller", start_ms=i * gap_ms, end_ms=i * gap_ms)
            for i in range(count + 1)
        ]
    )
    for factory in EXCHANGE_SCORERS:
        check: Scorer[object, VoiceEvidence, object] = factory()
        result = score(check, evidence)
        assert result.value == 0
        assert not result.passed
        assert result.data is not None
        assert result.data["eligible"] == result.data["eventCount"] == count
        assert result.data["passed"] == 0
        assert result.data["componentEligible"] == {
            **RESPONSIVE_COMPONENTS,
            **(INTEGRITY_COMPONENTS if factory is voice_reliability else {}),
            "missing-answer": count,
        }
        assert result.data["events"] == [
            {
                "code": "missing-answer",
                "id": f"c{i}",
                "startMs": i * gap_ms,
                "endMs": (i + 1) * gap_ms,
            }
            for i in range(max_events)
        ]


@pytest.mark.parametrize("length", [1024, 1025])
def test_reprompt_bounds_utf16_transcript_length(length: int) -> None:
    transcript = "🎧" * 512 + "x" * (length - 1024)
    evidence = VoiceEvidence(
        turns=[
            VoiceTurn(id="c1", role="caller", end_ms=1, transcript=transcript),
            VoiceTurn(id="c2", role="caller", start_ms=1, transcript=transcript),
        ]
    )
    for factory in EXCHANGE_SCORERS:
        check: Scorer[object, VoiceEvidence, object] = factory()
        result = score(check, evidence)
        assert result.value == 0
        assert not result.passed
        assert result.data is not None
        assert result.data["eventCount"] == (1 if length == 1024 else 0)


@pytest.mark.parametrize("factory", EXCHANGE_SCORERS)
def test_exchange_picker_and_event_cap(factory: Any) -> None:
    turns: list[VoiceTurn] = []
    for i in range(40):
        turns.extend(
            (
                VoiceTurn(id=f"c{i}", role="caller", transcript="do not log this"),
                VoiceTurn(id=f"a{i}", role="assistant", audio=None),
            )
        )

    def pick_voice(id_: str) -> VoiceEvidence:
        if id_ == "bad":
            return VoiceEvidence(turns=[VoiceTurn(id="opening", role="assistant", audio=b"?")])
        return VoiceEvidence(turns=turns)

    result = asyncio.run(
        run_eval(
            EvalDefinition(
                name="voice exchanges",
                dataset=Dataset(cases=[EvalCase("bad", "bad"), EvalCase("silent", "silent")]),
                task=lambda id_: id_,
                scorers=[factory(name="delivery", output=pick_voice)],
            )
        )
    )
    assert [case.outcome for case in result.cases] == ["error", "fail"]
    assert result.cases[0].trials[0].error_class == "misuse"
    trial = result.cases[1].trials[0]
    assert [(a.name, a.value) for a in trial.attachments] == [
        ("run", {"input": "silent", "output": "silent"})
    ]
    check = trial.scores[0]
    assert check.name == "delivery"
    assert check.data is not None
    assert check.data["eligible"] == check.data["eventCount"] == 40
    assert check.data["passed"] == 0
    assert check.data["events"] == [
        {"code": "silent-reply", "id": f"a{i}", "exchangeId": f"c{i}"} for i in range(32)
    ]
