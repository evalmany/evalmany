"""Run the shared case-mark verdicts through all three public entry points."""

from __future__ import annotations

import asyncio
import hashlib
from collections.abc import MutableMapping
from dataclasses import dataclass
from types import MappingProxyType
from typing import Any, cast

import pytest

from python.core.tests.support import MemoryReporter, asynctest, read_spec, revive
from trialkit.core import (
    Dataset,
    EvalCase,
    EvalDefinition,
    ScoreValue,
    cases_from_rows,
    dataset_hash,
    rate,
    run_eval,
    scorer,
)
from trialkit.core._hashing import canonical_cases
from trialkit.core.adapter import (
    CaseMarks,
    create_eval_suite,
    create_suite,
    eval_settings,
    start_run,
)

FIXTURE = read_spec("fixtures/case-marks.json")


@scorer(name="ok", version="1")
def passing(case: Any, output: Any, ctx: Any) -> ScoreValue:
    return ScoreValue(1, passed=True)


@pytest.mark.parametrize("row", FIXTURE["cases"], ids=lambda row: row["why"])
@asynctest
async def test_shared_marks_have_one_verdict_for_each_entry_point(row: dict[str, Any]) -> None:
    marks = revive(row["marks"])
    case = EvalCase(id="case", input=1, **marks)
    definition = EvalDefinition(
        name=f"marks-{row['why']}",
        dataset=Dataset(cases=[case]),
        task=lambda value: value,
        scorers=[passing],
    )
    verdicts = []
    try:
        await run_eval(definition)
        verdicts.append(True)
    except TypeError:
        verdicts.append(False)
    try:
        create_eval_suite(
            eval_settings(definition.name, task=definition.task),
            [("case", CaseMarks(**marks))],
        )
        verdicts.append(True)
    except TypeError:
        verdicts.append(False)
    try:
        cases_from_rows([{"id": "case", "input": 1, **marks}], source="fixture")
        verdicts.append(True)
    except TypeError:
        verdicts.append(False)
    assert verdicts == [row["valid"]] * 3


@asynctest
async def test_registration_hashes_and_runs_only_the_validated_marks() -> None:
    reads: list[str] = []

    class Metadata(dict[str, Any]):
        def __getitem__(self, key: str) -> Any:
            reads.append(key)
            return "public" if len(reads) == 1 else ["changed"]

    metadata = Metadata(label=["private"])
    tags = ["registered"]
    selected: list[tuple[object, tuple[str, ...]]] = []

    def select(case: EvalCase[Any, Any]) -> bool:
        selected.append((case.metadata.get("label"), tuple(case.tags)))
        tags.append("later")
        metadata["label"] = ["later"]
        return True

    @scorer(name="snapshot", version="1")
    def check(case: EvalCase[Any, Any], output: Any, ctx: Any) -> ScoreValue:
        passed = case.metadata.get("label") == "public" and tuple(case.tags) == ("registered",)
        return ScoreValue(1.0 if passed else 0.0, passed=passed)

    dataset = Dataset(cases=[EvalCase("case", 0, tags=tags, metadata=metadata)])
    definition = EvalDefinition("snapshot", dataset, lambda value: value, [check])
    result = await run_eval(definition, filter=select)
    assert result.summary.ok
    assert selected == [("public", ("registered",))]
    assert result.dataset_hash == dataset_hash(
        Dataset(cases=[EvalCase("case", 0, tags=["registered"], metadata={"label": "public"})])
    )
    assert reads == ["label"]


@asynctest
async def test_registered_marks_are_read_only_in_filters_scorers_and_checks() -> None:
    def expect_registered(case: EvalCase[int, int]) -> bool:
        assert case.tags == ("registered",)
        assert case.metadata["label"] == "public"
        return True

    def select(case: EvalCase[int, int]) -> bool:
        with pytest.raises(TypeError):
            cast(MutableMapping[str, object], case.metadata)["label"] = "changed"
        return expect_registered(case)

    @scorer(name="snapshot", version="1")
    def check(case: EvalCase[int, int], output: int, ctx: Any) -> ScoreValue:
        return ScoreValue(1, passed=expect_registered(case))

    metadata = MappingProxyType({"label": "public"})
    dataset = Dataset(cases=[EvalCase("case", 0, tags=["registered"], metadata=metadata)])
    definition = EvalDefinition(
        "immutable marks",
        dataset,
        lambda value: value,
        [check],
        checks=[rate("marks", where=expect_registered).at_least(1)],
    )
    result = await run_eval(definition, filter=select)
    assert result.summary.ok
    assert result.dataset_hash == dataset_hash(dataset)
    assert result.checks[0].outcome == "pass"


@pytest.mark.parametrize("entry", ["run", "suite"])
@asynctest
async def test_registration_preserves_supported_case_properties_and_methods(entry: str) -> None:
    constructed: list[str] = []

    @dataclass(frozen=True)
    class Greeting(EvalCase[str, str]):
        __slots__ = ()

        def __post_init__(self) -> None:
            EvalCase.__post_init__(self)
            constructed.append(self.id)

        @property
        def label(self) -> object:
            return self.metadata["label"]

        def matches(self, value: str) -> bool:
            return value == self.expected

    @scorer(name="match", version="1")
    def check(case: EvalCase[str, str], output: str, ctx: Any) -> ScoreValue:
        assert isinstance(case, Greeting)
        assert case is not original
        return ScoreValue(1, passed=case.matches(output))

    def select(case: EvalCase[str, str]) -> bool:
        assert isinstance(case, Greeting)
        return case.label == "registered"

    original = Greeting("case", "hello", "hello", metadata={"label": "registered"})
    definition = EvalDefinition("greeting", Dataset(cases=[original]), lambda value: value, [check])
    if entry == "run":
        assert (await run_eval(definition, filter=select)).summary.ok
    else:
        suite = create_suite(definition, filter=select)
        try:
            assert (await suite.tests[0].run()).status == "pass"
        finally:
            assert await suite.close() == []
    assert constructed == ["case"]


@asynctest
async def test_a_writable_case_subclass_cannot_relabel_a_registered_result() -> None:
    class WritableCase(EvalCase[int, int]):
        __slots__ = ()
        __setattr__ = object.__setattr__

    seen: list[tuple[str, tuple[str, ...]]] = []
    scored: list[tuple[str, tuple[str, ...]]] = []
    sibling_done = asyncio.Event()

    def select(case: EvalCase[int, int]) -> bool:
        if case.id == "bad":
            writable = cast(Any, case)
            writable.id = "good"
            writable.tags = ("changed",)
        return True

    def covered(case: EvalCase[int, int]) -> bool:
        seen.append((case.id, tuple(case.tags)))
        return True

    @scorer(name="sibling", version="1")
    async def sibling(case: EvalCase[int, int], output: int, ctx: Any) -> ScoreValue:
        if isinstance(case, WritableCase):
            writable = cast(Any, case)
            writable.id = "another"
            writable.tags = ("another",)
        sibling_done.set()
        return ScoreValue(1, passed=True)

    @scorer(name="verdict", version="1")
    async def verdict(case: EvalCase[int, int], output: int, ctx: Any) -> ScoreValue:
        await sibling_done.wait()
        scored.append((case.id, tuple(case.tags)))
        return ScoreValue(output, passed=bool(output))

    cases = [
        WritableCase("bad", 0, tags=["registered"]),
        EvalCase("good", 1, tags=["registered"]),
    ]
    definition = EvalDefinition(
        "writable case",
        Dataset(cases=cases),
        lambda value: value,
        [sibling, verdict],
        checks=[rate("both", where=covered).at_least(1)],
    )
    result = await run_eval(definition, filter=select)
    assert [(case.case_id, case.outcome) for case in result.cases] == [
        ("bad", "fail"),
        ("good", "pass"),
    ]
    assert not result.summary.ok
    assert seen == [("bad", ("registered",)), ("good", ("registered",))]
    assert scored == seen


@asynctest
async def test_registration_refuses_case_subclasses_that_intercept_field_access() -> None:
    class UnstableCase(EvalCase[int, int]):
        def __getattribute__(self, name: str) -> Any:
            if name == "tags":
                return ["different"]
            return super().__getattribute__(name)

    definition = EvalDefinition(
        "unstable case",
        Dataset(cases=[UnstableCase("case", 1)]),
        lambda value: value,
        [passing],
    )
    with pytest.raises(TypeError, match=r'dataset\.cases\[0\] overrides "__getattribute__"'):
        await run_eval(definition)


@asynctest
async def test_registration_refuses_extra_private_slots_instead_of_losing_them() -> None:
    class PrivateCase(EvalCase[int, int]):
        __slots__ = ("__note",)

        def __post_init__(self) -> None:
            object.__setattr__(self, "_PrivateCase__note", "retained by a method")

    definition = EvalDefinition(
        "extra slot",
        Dataset(cases=[PrivateCase("case", 1)]),
        lambda value: value,
        [passing],
    )
    reason = r'dataset\.cases\[0\] has unknown field "_PrivateCase__note"'
    with pytest.raises(TypeError, match=reason):
        await run_eval(definition)


class _TextType(type):
    def __eq__(self, other: object) -> bool:
        return self is other or other is str


class _Word(str):
    def __hash__(self) -> int:
        return object.__hash__(self)

    def __eq__(self, other: object) -> bool:
        return self is other


class _SpoofedWord(_Word, metaclass=_TextType):
    pass


@pytest.mark.parametrize("dataset_id", [_Word(""), _SpoofedWord("tickets")], ids=["empty", "named"])
@asynctest
async def test_rejects_dataset_id_subclasses_at_declaration_and_before_run(dataset_id: str) -> None:
    calls: list[int] = []
    reporter = MemoryReporter()

    def task(value: int) -> int:
        calls.append(value)
        return value

    definition = EvalDefinition(
        "dataset ID", Dataset(id=dataset_id, cases=[EvalCase("a", 1)]), task, [passing]
    )
    message = r"dataset\.id must be a non-empty built-in str"
    with pytest.raises(TypeError, match=message):
        await run_eval(definition, reporters=[reporter])
    assert calls == []
    assert reporter.events == []
    with pytest.raises(TypeError, match=message):
        create_suite(definition)


class _TagList(list[str]):
    pass


class _TagTuple(tuple[str, ...]):
    pass


class _Count(int):
    pass


class _Ratio(float):
    pass


@pytest.mark.parametrize("entry", ["definition", "test-form", "rows"])
@pytest.mark.parametrize(
    ("field", "values"),
    [
        pytest.param("id", {"id": _SpoofedWord("failing case")}, id="spoofed-id-type"),
        pytest.param("tags", {"tags": [_Word("tag")]}, id="tag-str-subclass"),
        pytest.param("tags", {"tags": _TagList(["tag"])}, id="tag-list-subclass"),
        pytest.param("tags", {"tags": _TagTuple(("tag",))}, id="tag-tuple-subclass"),
        pytest.param("skip", {"skip": _Word("later")}, id="skip-str-subclass"),
        pytest.param("xfail", {"xfail": _Word("later")}, id="xfail-str-subclass"),
        pytest.param(
            "metadata", {"metadata": {"label": _Word("text")}}, id="metadata-str-subclass"
        ),
        pytest.param("metadata", {"metadata": {"count": _Count(2)}}, id="metadata-int-subclass"),
        pytest.param(
            "metadata", {"metadata": {"ratio": _Ratio(0.5)}}, id="metadata-float-subclass"
        ),
    ],
)
def test_registration_refuses_case_id_and_mark_subclasses(
    entry: str, field: str, values: dict[str, Any]
) -> None:
    _reject_case_data(entry, field, values)


@pytest.mark.parametrize("entry", ["definition", "test-form", "rows"])
@pytest.mark.parametrize("subclass_first", [True, False])
def test_registration_refuses_a_metadata_key_subclass_before_values(
    entry: str, *, subclass_first: bool
) -> None:
    pairs = [(_Word("risk"), float("nan")), ("risk", True)]
    metadata = dict(pairs if subclass_first else reversed(pairs))
    assert len(metadata) == 2
    _reject_case_data(entry, "metadata", {"metadata": metadata})


def _reject_case_data(entry: str, field: str, values: dict[str, Any]) -> None:
    row = {"id": "case", **values}
    message = rf"dataset\.cases\[0\]\.{field} must .*built-in"
    if entry == "definition":
        definition = EvalDefinition(
            "refuse case subclasses",
            Dataset(cases=[EvalCase(input=1, **row)]),
            lambda value: value,
            [passing],
        )
        with pytest.raises(TypeError, match=message):
            create_suite(definition, concurrency=2)
    elif entry == "test-form":
        name = row.pop("id")
        settings = eval_settings("refuse case subclasses", task=lambda value: value)
        with pytest.raises(TypeError, match=message):
            create_eval_suite(settings, [(name, CaseMarks(**row))])
    else:
        with pytest.raises(TypeError, match=message):
            cases_from_rows([{"input": 1, **row}], source="rows")


@asynctest
async def test_manual_run_refuses_a_case_id_subclass_without_claiming_the_case() -> None:
    class Alias(str):
        pass

    case = EvalCase("case", 1)
    definition = EvalDefinition(
        "plain case ID", Dataset(cases=[case]), lambda value: value, [passing]
    )
    run = await start_run(definition)
    try:
        with pytest.raises(RuntimeError, match='case "case" is not in the dataset'):
            await run.run_case(EvalCase(Alias("case"), 1))
        assert (await run.run_case(case)).outcome == "pass"
    finally:
        await run.finish()


def test_empty_string_metadata_has_the_shared_hash_even_though_it_is_not_a_valid_mark() -> None:
    block = FIXTURE["invalidMetadataHash"]
    case = EvalCase(**block["dataset"]["cases"][0])
    dataset = Dataset(cases=[case])
    canonical = block["canonical"]
    assert canonical_cases(dataset) == canonical
    digest = hashlib.sha256(canonical.encode("utf-8")).hexdigest()
    assert dataset_hash(dataset) == f"sha256:{digest}"
