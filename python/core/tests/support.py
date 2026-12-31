"""Helpers that the tests of evalmany.core share.

Another test module imports this one by its dotted path (`python.core.tests.support`): pytest
runs in `importlib` mode (see the root `pyproject.toml`), which puts no folder on `sys.path`.
"""

from __future__ import annotations

import asyncio
import functools
import inspect
import json
import math
import re
import shutil
import subprocess
import sys
import traceback
import zipfile
from collections import Counter
from collections.abc import Callable, Coroutine, Iterator, Mapping, Sequence
from contextlib import contextmanager
from dataclasses import replace
from datetime import datetime
from email import message_from_bytes
from email.message import Message
from pathlib import Path
from typing import Any, Literal, ParamSpec, cast

from packaging.requirements import Requirement

import evalmany.core
from evalmany.core import (
    Attachment,
    Dataset,
    EvalCase,
    EvalDefinition,
    InfrastructureError,
    ScoreValue,
    Task,
    TrialContext,
    scorer,
)

SPEC = Path(__file__).resolve().parents[3] / "spec"


@contextmanager
def built_wheel(distribution: str, destination: Path) -> Iterator[tuple[zipfile.ZipFile, Message]]:
    """Build exactly one wheel offline and open its archive and METADATA."""
    uv = shutil.which("uv")
    assert uv is not None, "uv is required to build the wheel"
    subprocess.run(
        [
            uv,
            "build",
            "--package",
            distribution,
            "--wheel",
            "--out-dir",
            str(destination),
            "--no-build-isolation",
            "--offline",
            "--python",
            sys.executable,
        ],
        cwd=SPEC.parent,
        check=True,
        capture_output=True,
        text=True,
        timeout=180,
    )
    (wheel,) = destination.glob("*.whl")
    with zipfile.ZipFile(wheel) as archive:
        (metadata,) = [name for name in archive.namelist() if name.endswith(".dist-info/METADATA")]
        yield archive, message_from_bytes(archive.read(metadata))


def wheel_files(src: Path, package: str) -> set[str]:
    """The files that a wheel holds for `package` (`evalmany/cases`), read from the source tree.

    A module, data file or `py.typed` that is in `src/` and not in the wheel fails the test; a new
    module needs no edit here.
    """
    return {
        f"{package}/{file.name}"
        for file in (src / package).iterdir()
        if file.suffix in {".py", ".json"} or file.name == "py.typed"
    }


def wheel_release_range(metadata: Message) -> str:
    """Expected bounds for a dependency on another wheel of the same release."""
    version = metadata["Version"]
    major, minor, _ = version.split(".", 2)
    upper = f"0.{int(minor) + 1}" if major == "0" else str(int(major) + 1)
    return f">={version},<{upper}"


def assert_wheel_requirements(metadata: Message, *expected: str) -> None:
    """Compare normalized requirements without dropping duplicates or requiring a header order."""
    assert Counter(map(Requirement, metadata.get_all("Requires-Dist", []))) == Counter(
        map(Requirement, expected)
    )


def assert_wheel_license(
    archive: zipfile.ZipFile,
    metadata: Message,
    *,
    expression: str = "MIT",
    notices: tuple[Path, ...] = (),
) -> None:
    """Check the project's MIT license and any explicitly expected third-party notices."""
    assert metadata["License-Expression"] == expression
    expected = (SPEC.parent / "LICENSE", *notices)
    assert metadata.get_all("License-File") == [path.name for path in expected]
    for path in expected:
        (name,) = [
            item for item in archive.namelist() if item.endswith(f".dist-info/licenses/{path.name}")
        ]
        assert archive.read(name) == path.read_bytes()


_NUMBERS = {"NaN": math.nan, "Infinity": math.inf, "-Infinity": -math.inf}
_UNTAGGED = object()


def read_spec(path: str) -> Any:
    """Reads a JSON file from the `spec` folder of the repository."""
    return json.loads((SPEC / path).read_text("utf-8"))


def nested(levels: int, of: Literal["arrays", "objects"]) -> Any:
    """A value with `levels` levels of lists or dicts, the innermost one empty.

    `[[]]` is 2 levels of `"arrays"`, and `{"k": {}}` is 2 levels of `"objects"`. The loop does not
    recurse, so a value of 100 000 levels is fine.
    """
    value: Any = [] if of == "arrays" else {}
    for _ in range(levels - 1):
        value = [value] if of == "arrays" else {"k": value}
    return value


def made_by_the_task(attachments: Sequence[Attachment]) -> tuple[Attachment, ...]:
    """The attachments that the task recorded: without `run`, which core records for each call."""
    return tuple(attachment for attachment in attachments if attachment.name != "run")


def events_of_the_task(events: Sequence[dict[str, Any]]) -> list[dict[str, Any]]:
    """The events, except the `run` attachments that core records for each call."""
    return [
        event
        for event in events
        if not (event["type"] == "AttachmentAdded" and event["name"] == "run")
    ]


def nothing(*arguments: Any, **keywords: Any) -> None:
    """The function that a `$function` tag stands for: it does nothing."""


class _EmptyInstance:
    """The non-plain empty instance that a span fixture names."""

    def __repr__(self) -> str:
        return "{}"


def revive(value: Any) -> Any:
    """The value of a spec fixture as the tests use it.

    JSON cannot write every value, so a fixture uses tags. An object with the single key `$number`
    stands for `NaN`, `Infinity` or `-Infinity`, one with `$function` stands for a function that
    does nothing, and one with `$nested` stands for a value with many levels (see `nested`). Span
    fixtures also use `$spanList`, `$repeatString` and `$instance`. Every other value stays as it
    is. `spec/values.md` and `spec/agent-spans.md` describe the tags.
    """
    if isinstance(value, dict):
        tagged = _revived_tag(value)
        if tagged is not _UNTAGGED:
            return tagged
        return {key: revive(item) for key, item in value.items()}
    if isinstance(value, list):
        return [revive(item) for item in value]
    return value


def _revived_tag(value: dict[Any, Any]) -> object:
    result: object = _UNTAGGED
    if len(value) == 1:
        tag = next(iter(value))
        tagged = value[tag]
        if tag == "$number":
            result = _NUMBERS[tagged]
        elif tag == "$function":
            result = nothing
        elif tag == "$invalidObject":
            result = object()
        elif tag == "$nested":
            result = nested(tagged["levels"], tagged["of"])
        elif tag == "$spanList":
            result = [
                {"name": "chat", "spanId": f"s-{index}", "attributes": {}, "status": "ok"}
                for index in range(tagged["count"])
            ]
        elif tag == "$repeatString":
            result = tagged["text"] * tagged["count"]
        elif tag == "$instance":
            if tagged != "empty":
                raise ValueError(f"unknown instance tag {tagged!r}")
            result = _EmptyInstance()
    return result


def assert_frames_of_core_are_hidden(error: BaseException) -> None:
    """Checks that each frame of `evalmany.core` in the traceback sets `__tracebackhide__`.

    pytest and IPython drop such a frame, so that an error in your definition points at your line
    and not at the library.
    """
    frames = [frame for frame, _ in traceback.walk_tb(error.__traceback__)]
    core = Path(evalmany.core.__file__).parent
    in_core = [frame for frame in frames if Path(frame.f_code.co_filename).parent == core]
    assert in_core, "the error did not pass through core"
    shown = [
        frame.f_code.co_name
        for frame in in_core
        if frame.f_locals.get("__tracebackhide__") is not True
    ]
    assert shown == [], f"frames of core that a runner shows: {shown}"


class SchemaError(AssertionError):
    """An instance that does not match the schema."""


class Schema:
    """A validator for the part of JSON Schema that `spec/schemas/events.schema.json` uses.

    The repository allows no new dependency, so this is not a general validator. It raises
    `NotImplementedError` for a keyword that it does not know, so a later change of the schema
    cannot weaken the tests unseen.
    """

    # Keywords that describe the schema and do not constrain an instance.
    _ANNOTATIONS = frozenset({"$schema", "$id", "$defs", "title", "description"})

    def __init__(self, schema: Mapping[str, Any]) -> None:
        self._root = schema
        self._keywords: dict[str, Callable[[Any, Any, Mapping[str, Any], str], list[str]]] = {
            "$ref": self._ref,
            "type": self._type,
            "const": self._const,
            "enum": self._enum,
            "required": self._required,
            "properties": self._properties,
            "additionalProperties": self._additional_properties,
            "propertyNames": self._property_names,
            "items": self._items,
            "uniqueItems": self._unique_items,
            "oneOf": self._one_of,
            "minimum": self._minimum,
            "maximum": self._maximum,
            "minLength": self._min_length,
            "pattern": self._pattern,
            "maxLength": self._max_length,
            "maxItems": self._max_items,
            "minItems": self._min_items,
            "format": self._format,
        }

    def validate(self, instance: object) -> None:
        """Raises a `SchemaError` that names the first problems of the instance."""
        problems = self.problems(instance)
        if problems:
            raise SchemaError(f"{json.dumps(instance, default=repr)}: {'; '.join(problems[:5])}")

    def problems(self, instance: object) -> list[str]:
        """What is wrong with the instance, as a list of texts. It is empty for a valid instance."""
        return self._check(instance, self._root, "$")

    def _check(self, instance: Any, schema: Mapping[str, Any], path: str) -> list[str]:
        problems: list[str] = []
        for keyword, rule in schema.items():
            if keyword in self._ANNOTATIONS:
                continue
            check = self._keywords.get(keyword)
            if check is None:
                raise NotImplementedError(f"the test validator does not support {keyword!r}")
            problems.extend(check(instance, rule, schema, path))
        return problems

    def _resolve(self, reference: str) -> Mapping[str, Any]:
        if not reference.startswith("#/"):
            raise NotImplementedError(f"the test validator takes only a local $ref: {reference!r}")
        node: Any = self._root
        for part in reference[2:].split("/"):
            node = node[part]
        return cast("Mapping[str, Any]", node)

    def _ref(self, instance: Any, rule: str, _: Mapping[str, Any], path: str) -> list[str]:
        return self._check(instance, self._resolve(rule), path)

    def _type(self, instance: Any, rule: str, _: Mapping[str, Any], path: str) -> list[str]:
        ok = {
            "object": isinstance(instance, dict),
            "array": isinstance(instance, list | tuple),
            "string": isinstance(instance, str),
            "boolean": isinstance(instance, bool),
            "integer": _is_integer(instance),
            "number": _is_number(instance),
        }[rule]
        return [] if ok else [f"{path} must be {rule}, got {instance!r}"]

    def _const(self, instance: Any, rule: Any, _: Mapping[str, Any], path: str) -> list[str]:
        return [] if _same(instance, rule) else [f"{path} must be {rule!r}, got {instance!r}"]

    def _enum(self, instance: Any, rule: list[Any], _: Mapping[str, Any], path: str) -> list[str]:
        if any(_same(instance, option) for option in rule):
            return []
        return [f"{path} must be one of {rule!r}, got {instance!r}"]

    def _required(
        self, instance: Any, rule: list[str], _: Mapping[str, Any], path: str
    ) -> list[str]:
        if not isinstance(instance, dict):
            return []
        return [f"{path} needs {key!r}" for key in rule if key not in instance]

    def _properties(
        self, instance: Any, rule: Mapping[str, Any], _: Mapping[str, Any], path: str
    ) -> list[str]:
        if not isinstance(instance, dict):
            return []
        return [
            problem
            for key, subschema in rule.items()
            if key in instance
            for problem in self._check(instance[key], subschema, f"{path}.{key}")
        ]

    def _additional_properties(
        self,
        instance: Any,
        rule: bool | Mapping[str, Any],  # noqa: FBT001 - JSON Schema: `false`, `true` or a schema
        schema: Mapping[str, Any],
        path: str,
    ) -> list[str]:
        if not isinstance(instance, dict):
            return []
        declared = schema.get("properties", {})
        problems: list[str] = []
        for key, value in instance.items():
            if key in declared:
                continue
            if rule is False:
                problems.append(f"{path} must not have {key!r}")
            elif isinstance(rule, Mapping):
                problems.extend(self._check(value, rule, f"{path}.{key}"))
        return problems

    def _property_names(
        self, instance: Any, rule: Mapping[str, Any], _: Mapping[str, Any], path: str
    ) -> list[str]:
        if not isinstance(instance, dict):
            return []
        return [
            problem for key in instance for problem in self._check(key, rule, f"{path}.<{key}>")
        ]

    def _items(
        self, instance: Any, rule: Mapping[str, Any], _: Mapping[str, Any], path: str
    ) -> list[str]:
        if not isinstance(instance, list | tuple):
            return []
        return [
            problem
            for index, item in enumerate(instance)
            for problem in self._check(item, rule, f"{path}[{index}]")
        ]

    def _unique_items(
        self, instance: Any, enabled: object, schema: Mapping[str, Any], path: str
    ) -> list[str]:
        if not enabled or not isinstance(instance, list | tuple):
            return []
        if schema.get("items", {}).get("type") != "string":
            raise NotImplementedError("the test validator checks uniqueItems for strings only")
        seen: set[str] = set()
        for item in instance:
            if isinstance(item, str):
                if item in seen:
                    return [f"{path} must have unique items"]
                seen.add(item)
        return []

    def _min_items(self, instance: Any, rule: int, _: Mapping[str, Any], path: str) -> list[str]:
        if not isinstance(instance, list | tuple) or len(instance) >= rule:
            return []
        return [f"{path} must have at least {rule} items"]

    def _max_items(self, instance: Any, rule: int, _: Mapping[str, Any], path: str) -> list[str]:
        if not isinstance(instance, list | tuple) or len(instance) <= rule:
            return []
        return [f"{path} must have at most {rule} items"]

    def _one_of(
        self, instance: Any, rule: list[Mapping[str, Any]], _: Mapping[str, Any], path: str
    ) -> list[str]:
        results = [self._check(instance, subschema, path) for subschema in rule]
        matching = sum(1 for problems in results if not problems)
        if matching == 1:
            return []
        if matching > 1:
            return [f"{path} matches {matching} of {len(rule)} alternatives, and must match one"]
        # No alternative matches. When the `type` of an event selects one, name its problems.
        kind = instance.get("type") if isinstance(instance, dict) else None
        if isinstance(kind, str):
            for subschema, problems in zip(rule, results, strict=True):
                selected = self._resolve(subschema["$ref"]) if "$ref" in subschema else subschema
                if selected.get("properties", {}).get("type", {}).get("const") == kind:
                    return problems
        details = "; ".join(problem for problems in results for problem in problems[:1])
        return [f"{path} matches none of the {len(rule)} alternatives: {details}"]

    def _minimum(self, instance: Any, rule: float, _: Mapping[str, Any], path: str) -> list[str]:
        if not _is_number(instance) or instance >= rule:
            return []
        return [f"{path} must be >= {rule}, got {instance!r}"]

    def _maximum(self, instance: Any, rule: float, _: Mapping[str, Any], path: str) -> list[str]:
        if not _is_number(instance) or instance <= rule:
            return []
        return [f"{path} must be <= {rule}, got {instance!r}"]

    def _min_length(self, instance: Any, rule: int, _: Mapping[str, Any], path: str) -> list[str]:
        if not isinstance(instance, str) or len(instance) >= rule:
            return []
        return [f"{path} must have at least {rule} characters"]

    def _max_length(self, instance: Any, rule: int, _: Mapping[str, Any], path: str) -> list[str]:
        if not isinstance(instance, str) or len(instance) <= rule:
            return []
        return [f"{path} must have at most {rule} characters"]

    def _pattern(self, instance: Any, rule: str, _: Mapping[str, Any], path: str) -> list[str]:
        if not isinstance(instance, str) or re.search(rule, instance):
            return []
        return [f"{path} must match {rule!r}, got {instance!r}"]

    def _format(self, instance: Any, rule: str, _: Mapping[str, Any], path: str) -> list[str]:
        if rule != "date-time":
            raise NotImplementedError(f"the test validator takes only date-time, got {rule!r}")
        if not isinstance(instance, str) or _is_date_time(instance):
            return []
        return [f"{path} must be a date-time, got {instance!r}"]


EVENT_SCHEMA = Schema(read_spec("schemas/events.schema.json"))


def event_problems(event: object) -> list[str]:
    """What is wrong with an event, as a list of texts. It is empty for an event that is valid."""
    return EVENT_SCHEMA.problems(event)


def assert_valid_event(event: object) -> None:
    """Raises a `SchemaError` when the event does not match `spec/schemas/events.schema.json`."""
    EVENT_SCHEMA.validate(event)


def _is_integer(value: object) -> bool:
    if isinstance(value, bool):
        return False
    return isinstance(value, int) or (isinstance(value, float) and value.is_integer())


def _is_number(value: object) -> bool:
    return isinstance(value, int | float) and not isinstance(value, bool) and math.isfinite(value)


def _same(a: object, b: object) -> bool:
    """Equal as JSON values: `True` is not `1`."""
    if isinstance(a, bool) or isinstance(b, bool):
        return isinstance(a, bool) and isinstance(b, bool) and a == b
    return a == b


_DATE_TIME = re.compile(r"\d{4}-\d{2}-\d{2}[Tt]\d{2}:\d{2}:\d{2}(\.\d+)?([Zz]|[+-]\d{2}:\d{2})")


def _is_date_time(text: str) -> bool:
    if not _DATE_TIME.fullmatch(text):
        return False
    try:
        datetime.fromisoformat(text.upper().replace("Z", "+00:00"))
    except ValueError:
        return False
    return True


class MemoryReporter:
    """Keeps the events as JSON would write them, and checks each one against the schema."""

    def __init__(self) -> None:
        self.events: list[dict[str, Any]] = []

    def on_event(self, event: object) -> None:
        copy = json.loads(json.dumps(event))
        assert_valid_event(copy)
        self.events.append(copy)

    def types(self) -> list[str]:
        return [event["type"] for event in self.events]


@scorer(name="equals", version="1")
def equals(case: EvalCase[Any, Any], output: Any, ctx: TrialContext) -> ScoreValue:
    """Passes when the output equals the expected value."""
    passed = output == case.expected
    return ScoreValue(1.0 if passed else 0.0, passed, f"expected {case.expected}, got {output}")


Step = Literal["pass", "fail", "error", "throw", "skip"]


class ScriptedError(InfrastructureError):
    """What a scripted `error` step raises: an infrastructure error, so the trial errors."""


def scripted_eval(
    scripts: Mapping[str, Sequence[Step]], **overrides: Any
) -> tuple[EvalDefinition[str, str, str], dict[str, int]]:
    """An eval whose task follows a script for each case: trial n takes step n.

    A step is `pass` (the right output), `fail` (a wrong output), `error` (an infrastructure error,
    so the trial ends in `error`), `throw` (an error that is no infrastructure problem, so the
    trial fails) or `skip` (`ctx.skip`, so the trial has no result). Returns the definition and
    the number of trials that ran for each case. A trial past the end of its script ends in
    `error`. `overrides` replaces fields of the definition.
    """
    calls: dict[str, int] = {}
    cases = [EvalCase(id=case_id, input=case_id, expected="right") for case_id in scripts]

    async def task(case_id: str, ctx: TrialContext) -> str:
        trial = calls.get(case_id, 0) + 1
        calls[case_id] = trial
        steps = scripts[case_id]
        step = steps[trial - 1] if trial <= len(steps) else "error"
        if step == "error":
            raise ScriptedError(f"scripted error in {case_id} trial {trial}")
        if step == "throw":
            raise TypeError(f"scripted throw in {case_id} trial {trial}")
        if step == "skip":
            ctx.skip(f"scripted skip in {case_id} trial {trial}")
        return "right" if step == "pass" else "wrong"

    definition = EvalDefinition(
        name="scripted",
        dataset=Dataset(id="scripted", cases=cases),
        task=task,
        scorers=[equals],
    )
    return replace(definition, **overrides), calls


def single_case_eval(task: Task[str, str], **overrides: Any) -> EvalDefinition[str, str, str]:
    """An eval with one case, `only`, whose expected value is `right`."""
    definition = EvalDefinition(
        name="single",
        dataset=Dataset(id="single", cases=[EvalCase(id="only", input="in", expected="right")]),
        task=task,
        scorers=[equals],
    )
    return replace(definition, **overrides)


def named_scorer(name: str, version: str = "1") -> Any:
    """A scorer that always passes, with this name and version."""

    @scorer(name=name, version=version)
    def always(case: EvalCase[Any, Any], output: Any, ctx: TrialContext) -> ScoreValue:
        return ScoreValue(1.0, passed=True)

    return always


P = ParamSpec("P")


def asynctest(test: Callable[P, Coroutine[Any, Any, None]]) -> Callable[P, None]:
    """Runs an async test function in its own event loop (there is no pytest plugin for it)."""

    @functools.wraps(test)
    def run(*args: P.args, **kwargs: P.kwargs) -> None:
        asyncio.run(test(*args, **kwargs))

    return run


def loop_problems() -> list[dict[str, Any]]:
    """Records what the running event loop reports: an error that nobody read, a failing callback.

    Call it first in an async test. The loop gives such a problem to its exception handler, which
    only logs it, so a test that does not look at the problems passes unseen.
    """
    problems: list[dict[str, Any]] = []
    asyncio.get_running_loop().set_exception_handler(
        lambda _loop, context: problems.append(context)
    )
    return problems


def keyword_defaults(function: Callable[..., Any]) -> dict[str, Any]:
    """The keyword-only parameters of the function, each with its default.

    A parameter without a default has `inspect.Parameter.empty`.
    """
    return {
        name: parameter.default
        for name, parameter in inspect.signature(function).parameters.items()
        if parameter.kind is inspect.Parameter.KEYWORD_ONLY
    }
