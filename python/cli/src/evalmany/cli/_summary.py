"""The generated workflow retains the complete comparison separately as an artifact."""

MAX_SUMMARY_BYTES = 1024 * 1024
_NOTICE = (
    "\n\nSummary truncated to GitHub's 1 MiB limit. Download the comparison artifact "
    "from this workflow run for the complete report.\n"
)


def summary_text(source: str) -> str:
    text = source if source.endswith("\n") else source + "\n"
    encoded = text.encode("utf-8")
    if len(encoded) <= MAX_SUMMARY_BYTES:
        return text
    room = MAX_SUMMARY_BYTES - len(_NOTICE.encode("utf-8"))
    prefix = encoded[:room].decode("utf-8", errors="ignore")
    line = prefix.rfind("\n")
    if line > 0:
        prefix = prefix[:line]
    return prefix + _NOTICE
