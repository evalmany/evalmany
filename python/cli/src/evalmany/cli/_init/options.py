"""The command line of `evalmany init`: its options, their values and its usage text.

The contract is `spec/init.md`. The TypeScript command line takes the same options, with other
values for `--model` and `--pm`, and `--runner`, which pytest has no use for.
"""

from __future__ import annotations

from collections.abc import Sequence
from dataclasses import dataclass
from typing import Literal, TypeVar

from evalmany.cli._args import UsageError

Model = Literal["fake", "openai", "anthropic"]
PackageManager = Literal["uv", "pip"]
Ci = Literal["github", "none"]

MODELS: tuple[Model, ...] = ("fake", "openai", "anthropic")
PACKAGE_MANAGERS: tuple[PackageManager, ...] = ("uv", "pip")
CIS: tuple[Ci, ...] = ("github", "none")

INIT_USAGE = """evalmany init [options]

  --dir <path>           Project folder (default: current folder).
  --model <client>       fake, openai or anthropic (default: fake).
  --replay, --no-replay  Record and replay real model calls (default: replay).
  --pm <name>            uv or pip.
  --ci <name>            github or none (default: github).
  --install              Install dependencies.
  --dry-run              Print the plan and diff; write nothing.
  --force                Replace conflicting files.
  --yes                  Ask nothing.

Exit codes: 0 written or unchanged; 1 conflict or error; 2 invalid arguments.
"""

_VALUES = frozenset({"dir", "model", "pm", "ci"})
_FLAGS = frozenset({"replay", "no-replay", "install", "dry-run", "force", "yes", "help"})
_T = TypeVar("_T", bound=str)


@dataclass(frozen=True, slots=True)
class InitArgs:
    """What the command line says. `None` means that the option is absent."""

    dir: str = "."
    model: Model | None = None
    replay: bool | None = None
    pm: PackageManager | None = None
    ci: Ci | None = None
    install: bool = False
    dry_run: bool = False
    force: bool = False
    yes: bool = False
    help: bool = False


def parse_init(argv: Sequence[str]) -> InitArgs:
    """Reads the arguments that follow `init`. Raises `UsageError` for an invalid command line."""
    values, flags, positionals = tokenize(argv, _VALUES, _FLAGS)
    if "help" in flags:
        return InitArgs(help=True)
    if positionals:
        raise UsageError("init takes no positional arguments")
    if "replay" in flags and "no-replay" in flags:
        raise UsageError("--replay and --no-replay cannot be used together")
    if values.get("dir") == "":
        raise UsageError("--dir must not be empty")
    replay: bool | None = None
    if "replay" in flags:
        replay = True
    elif "no-replay" in flags:
        replay = False
    return InitArgs(
        dir=values.get("dir", "."),
        model=_choice("model", values.get("model"), MODELS),
        replay=replay,
        pm=_choice("pm", values.get("pm"), PACKAGE_MANAGERS),
        ci=_choice("ci", values.get("ci"), CIS),
        install="install" in flags,
        dry_run="dry-run" in flags,
        force="force" in flags,
        yes="yes" in flags,
    )


def tokenize(
    argv: Sequence[str], value_names: frozenset[str], flag_names: frozenset[str]
) -> tuple[dict[str, str], set[str], int]:
    """Splits the arguments of a command into `--name value` options, `--name` flags (and `-h`) and
    the number of positional arguments. Raises `UsageError` for an unknown option or a missing
    value. The names are those that the command takes, without the dashes."""
    values: dict[str, str] = {}
    flags: set[str] = set()
    positionals = 0
    index = 0
    while index < len(argv):
        token = argv[index]
        index += 1
        if token == "--":
            positionals += len(argv) - index
            break
        if token == "-h":
            flags.add("help")
        elif token.startswith("--"):
            index = _long_option(token, argv, index, (values, flags), (value_names, flag_names))
        elif token.startswith("-") and token != "-":
            raise UsageError(f"Unknown option '{token}'")
        else:
            positionals += 1
    return values, flags, positionals


def _long_option(
    token: str,
    argv: Sequence[str],
    index: int,
    found: tuple[dict[str, str], set[str]],
    names: tuple[frozenset[str], frozenset[str]],
) -> int:
    """Reads `--name` or `--name=value` into `found`, and returns the index of the next argument."""
    values, flags = found
    value_names, flag_names = names
    name, equals, value = token[2:].partition("=")
    if name in flag_names:
        if equals:
            raise UsageError(f"Option '--{name}' does not take an argument")
        flags.add(name)
        return index
    if name not in value_names:
        raise UsageError(f"Unknown option '{token}'")
    if not equals:
        value = _next_value(name, argv, index)
        index += 1
    values[name] = value
    return index


def _next_value(name: str, argv: Sequence[str], index: int) -> str:
    if index == len(argv) or (argv[index].startswith("-") and argv[index] != "-"):
        raise UsageError(f"Option '--{name}' argument missing")
    return argv[index]


def _choice(name: str, value: str | None, choices: tuple[_T, ...]) -> _T | None:
    if value is None:
        return None
    for choice in choices:
        if choice == value:
            return choice
    raise UsageError(f'--{name} must be {", ".join(choices)}, got "{value}"')
