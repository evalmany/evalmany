"""Shared URL keys must select the same request through every adapter."""

from __future__ import annotations

import importlib
import json
from collections.abc import Callable
from pathlib import Path
from typing import Any, NoReturn

import pytest

from trialkit.core.util import describe_value
from trialkit.judge.http import HttpRequest, HttpResponse
from trialkit.replay import Cassette, read_cassette, recording_http, replay_http, write_cassette

URLS = json.loads(
    (Path(__file__).resolve().parents[3] / "spec/fixtures/replay/urls.json").read_text("utf-8")
)
CASES = URLS["cases"]


@pytest.mark.parametrize("backend", ["httpx", "httpx2"])
def test_invalid_query_octets_do_not_consume_a_genuine_reply(backend: str, tmp_path: Path) -> None:
    http = importlib.import_module(backend)
    adapter = importlib.import_module(f"trialkit.replay.{backend}")
    row = URLS["queryUtf8"]
    rows: Cassette = []
    path = tmp_path / "query.json"

    def upstream(request: Any) -> Any:
        assert request.url.query == b"cursor=%EF%BF%BD"
        return http.Response(200, json="genuine")

    mock = http.MockTransport(upstream)
    with http.Client(transport=adapter.recording_transport(mock, rows), trust_env=False) as client:
        for url in row["invalid"]:
            with pytest.raises(TypeError, match="query must be UTF-8"):
                client.get(url)
        assert client.get(row["url"]).json() == "genuine"
    assert rows[0]["request"]["url"] == row["canonical"]
    write_cassette(path, rows)
    seed = read_cassette(path)
    for transport in (
        adapter.replay_transport(seed),
        adapter.recording_transport(
            http.MockTransport(lambda _: pytest.fail("auto should serve the genuine seed")),
            seed,
            mode="auto",
        ),
    ):
        with http.Client(transport=transport, trust_env=False) as client:
            for url in reversed(row["invalid"]):
                with pytest.raises(TypeError, match="query must be UTF-8"):
                    client.get(url)
            assert client.get(row["url"]).json() == "genuine"


def test_ambiguous_old_query_keys_are_refused_at_every_cassette_boundary(tmp_path: Path) -> None:
    rows: Cassette = [
        {
            "request": {"method": "GET", "url": URLS["queryUtf8"]["url"]},
            "responses": [{"status": 200, "body": "old"}],
        }
    ]
    path = tmp_path / "old-query.json"
    path.write_text(json.dumps({"version": 1, "entries": rows}), "utf-8")
    for operation in (
        lambda: read_cassette(path),
        lambda: write_cassette(path, rows),
        lambda: replay_http(rows),
        lambda: recording_http(lambda _: pytest.fail("unexpected upstream"), rows, mode="auto"),
    ):
        with pytest.raises(TypeError, match=r"request\.url .*re-record from an empty cassette"):
            operation()


@pytest.mark.parametrize("backend", ["stdlib", "httpx", "httpx2"])
def test_scoped_ipv6_does_not_consume_an_unscoped_reply(backend: str) -> None:
    base = "http://[fe80::12]/v1"
    rows: Cassette = [
        {"request": {"method": "GET", "url": base}, "responses": [{"status": 200, "body": "seed"}]}
    ]

    def upstream(_: object) -> NoReturn:
        pytest.fail("scoped IPv6 reached upstream")

    def check(get: Callable[[str], bytes]) -> None:
        for row in URLS["invalidReasons"]:
            if row["name"].startswith("scoped-ipv6-"):
                with pytest.raises(TypeError, match="invalid host"):
                    get(row["url"])
        assert get(base) == b'"seed"'

    if backend == "stdlib":
        replay = recording_http(upstream, rows, mode="auto")
        check(lambda url: replay(HttpRequest("GET", url, {}, b"")).body)
    else:
        http = importlib.import_module(backend)
        adapter = importlib.import_module(f"trialkit.replay.{backend}")
        with http.Client(
            transport=adapter.recording_transport(http.MockTransport(upstream), rows, mode="auto"),
            trust_env=False,
        ) as client:
            check(lambda url: client.get(url).content)
    assert len(rows[0]["responses"]) == 1


@pytest.mark.parametrize("backend", ["stdlib", "httpx", "httpx2"])
@pytest.mark.parametrize("row", CASES, ids=lambda row: row["url"])
def test_shared_url_normalization_and_selection(backend: str, row: dict[str, Any]) -> None:
    cassette: Cassette = []
    if backend == "stdlib":
        record = recording_http(
            lambda _: HttpResponse(200, {"content-type": "application/json"}, b'"reply"'),
            cassette,
        )
        record(HttpRequest("GET", row["url"], {}, b""))
    else:
        http = importlib.import_module(backend)
        adapter = importlib.import_module(f"trialkit.replay.{backend}")
        with http.Client(
            transport=adapter.recording_transport(
                http.MockTransport(lambda _: http.Response(200, json="reply")), cassette
            ),
            trust_env=False,
        ) as client:
            client.get(row["url"])
    assert cassette[0]["request"]["url"] == row["canonical"]

    def status(entries: Cassette, url: str) -> int:
        if backend == "stdlib":
            return replay_http(entries)(HttpRequest("GET", url, {}, b"")).status
        with http.Client(transport=adapter.replay_transport(entries), trust_env=False) as client:
            return int(client.get(url).status_code)

    for url in [row["url"], row["canonical"], *row["equivalent"]]:
        assert status(cassette, url) == 200
        duplicate: Cassette = [
            *cassette,
            {
                "request": {"method": "GET", "url": url},
                "responses": [{"status": 200, "body": "other"}],
            },
        ]
        with pytest.raises(TypeError, match="same request"):
            replay_http(duplicate)
    for url in row["different"]:
        assert status(cassette, url) == 404
        distinct: Cassette = [
            *cassette,
            {
                "request": {"method": "GET", "url": url},
                "responses": [{"status": 200, "body": "other"}],
            },
        ]
        assert status(distinct, url) == 200


@pytest.mark.parametrize(
    "url",
    json.loads(
        (Path(__file__).resolve().parents[3] / "spec/fixtures/replay/urls.json").read_text("utf-8")
    )["invalid"],
)
def test_invalid_normalized_urls_fail_before_upstream(url: str) -> None:
    record = recording_http(lambda _: pytest.fail("invalid URL reached upstream"), [])
    with pytest.raises(TypeError):
        record(HttpRequest("GET", url, {}, b""))
    with pytest.raises(TypeError):
        replay_http([])(HttpRequest("GET", url, {}, b""))


@pytest.mark.parametrize("backend", ["httpx", "httpx2"])
def test_literal_and_escaped_native_paths_replay_in_reverse_order(
    backend: str, tmp_path: Path
) -> None:
    http = importlib.import_module(backend)
    adapter = importlib.import_module(f"trialkit.replay.{backend}")
    row = next(row for row in CASES if row["url"].endswith("/a^b"))
    urls = [row["url"], *row["different"]]
    paths = ["/a^b", "/a%5Eb"]
    rows: Cassette = []
    path = tmp_path / "paths.json"

    def upstream(request: Any) -> Any:
        return http.Response(200, json=request.url.raw_path.decode("ascii"))

    with http.Client(
        transport=adapter.recording_transport(http.MockTransport(upstream), rows),
        trust_env=False,
    ) as client:
        assert [client.get(url).json() for url in urls] == paths
    write_cassette(path, rows)
    with http.Client(
        transport=adapter.replay_transport(read_cassette(path)), trust_env=False
    ) as client:
        assert [client.get(url).json() for url in reversed(urls)] == paths[::-1]


def test_malformed_bracket_authority_does_not_consume_a_valid_seed() -> None:
    row = next(row for row in CASES if row["url"].endswith("]:8000/v1"))
    malformed = next(url for url in URLS["invalid"] if url.endswith("]8000/v1"))
    for mode in ("auto", "replay"):
        rows: Cassette = [
            {
                "request": {"method": "GET", "url": url},
                "responses": [{"status": 200, "body": index}],
            }
            for index, url in enumerate([row["url"], *row["different"]])
        ]
        transport = (
            replay_http(rows)
            if mode == "replay"
            else recording_http(lambda _: pytest.fail("unexpected upstream"), rows, mode="auto")
        )
        with pytest.raises(TypeError, match="invalid host"):
            transport(HttpRequest("GET", malformed, {}, b""))
        for index, url in enumerate([row["url"], *row["different"]]):
            assert json.loads(transport(HttpRequest("GET", url, {}, b"")).body) == index


# Native clients encode raw Unicode to punycode before the transport receives it.
@pytest.mark.parametrize("backend", ["stdlib", "httpx", "httpx2"])
@pytest.mark.parametrize("mode", ["record", "auto", "replay"])
@pytest.mark.parametrize(
    "row",
    [row for row in URLS["nonAsciiHosts"] if row["url"].isascii()],
    ids=lambda row: row["url"],
)
def test_non_ascii_transport_hosts_require_punycode(
    backend: str, mode: str, row: dict[str, Any]
) -> None:
    cassette: Cassette = [
        {
            "request": {"method": "GET", "url": row["different"][0]},
            "responses": [{"status": 200, "body": "different host"}],
        }
    ]
    calls = 0

    def upstream_stdlib(request: HttpRequest) -> HttpResponse:
        nonlocal calls
        calls += 1
        return HttpResponse(200, {"content-type": "application/json"}, b'"unexpected"')

    if backend == "stdlib":
        transport = (
            replay_http(cassette)
            if mode == "replay"
            else recording_http(upstream_stdlib, cassette, mode=mode)
        )
        with pytest.raises(TypeError, match=r"host.*ASCII.*punycode"):
            transport(HttpRequest("GET", row["url"], {}, b""))
    else:
        http = importlib.import_module(backend)
        adapter = importlib.import_module(f"trialkit.replay.{backend}")

        def upstream(request: Any) -> Any:
            nonlocal calls
            calls += 1
            return http.Response(200, json="unexpected")

        transport = (
            adapter.replay_transport(cassette)
            if mode == "replay"
            else adapter.recording_transport(http.MockTransport(upstream), cassette, mode=mode)
        )
        with (
            http.Client(transport=transport, trust_env=False) as client,
            pytest.raises(TypeError, match=r"host.*ASCII.*punycode"),
        ):
            client.get(row["url"])
    assert calls == 0
    assert len(cassette) == 1
    if row["canonical"] is not None:
        assert replay_http(cassette)(HttpRequest("GET", row["canonical"], {}, b"")).status == 404
    invalid: Cassette = [
        {
            "request": {"method": "GET", "url": row["url"]},
            "responses": [{"status": 200, "body": "unportable key"}],
        }
    ]
    with pytest.raises(TypeError, match=r"host.*ASCII.*punycode"):
        replay_http(invalid)


@pytest.mark.parametrize(
    "url",
    [
        "https://a%E2%80%8Cb.test/v1",
        "https://a%E2%80%8Db.test/v1",
        "https://%CD%B8.test/v1",
        "https://%E2%80%AE.test/v1",
    ],
)
def test_non_ascii_escaped_control_hosts_require_punycode(url: str) -> None:
    record = recording_http(lambda _: pytest.fail("non-ASCII host reached upstream"), [])
    with pytest.raises(TypeError, match=r"host.*ASCII.*punycode"):
        record(HttpRequest("GET", url, {}, b""))
    with pytest.raises(TypeError, match=r"host.*ASCII.*punycode"):
        replay_http([])(HttpRequest("GET", url, {}, b""))


@pytest.mark.parametrize("mode", ["record", "auto", "replay"])
@pytest.mark.parametrize(
    "row",
    [row for row in URLS["nonAsciiHosts"] if not row["url"].isascii()],
    ids=lambda row: row["url"],
)
def test_raw_non_ascii_request_host_requires_punycode(mode: str, row: dict[str, Any]) -> None:
    transport = (
        replay_http([])
        if mode == "replay"
        else recording_http(lambda _: pytest.fail("non-ASCII host reached upstream"), [], mode=mode)
    )
    with pytest.raises(TypeError, match=r"host.*ASCII.*punycode"):
        transport(HttpRequest("GET", row["url"], {}, b""))


@pytest.mark.parametrize("row", URLS["nonAsciiHosts"], ids=lambda row: row["url"])
def test_non_ascii_cassette_host_is_refused_at_read(tmp_path: Path, row: dict[str, Any]) -> None:
    path = tmp_path / "unicode-host.json"
    path.write_text(
        json.dumps(
            {
                "version": 1,
                "entries": [
                    {
                        "request": {"method": "GET", "url": row["url"]},
                        "responses": [{"status": 200, "body": "must not replay on another host"}],
                    }
                ],
            }
        ),
        encoding="utf-8",
    )
    with pytest.raises(TypeError, match=r"host.*ASCII.*punycode"):
        read_cassette(path)


@pytest.mark.parametrize("source", ["request", "cassette"])
@pytest.mark.parametrize("host", ["\ud800.test", "bad\uff1a.test"])
def test_non_ascii_host_error_never_contains_url_path_or_query(
    tmp_path: Path, source: str, host: str
) -> None:
    url = f"https://{host}/private/path?api_key=secret-123"
    if source == "request":
        with pytest.raises(TypeError) as caught:
            replay_http([])(HttpRequest("GET", url, {}, b""))
    else:
        path = tmp_path / "private-host.json"
        path.write_text(
            json.dumps(
                {
                    "version": 1,
                    "entries": [
                        {
                            "request": {"method": "GET", "url": url},
                            "responses": [{"status": 200, "body": "not replayable"}],
                        }
                    ],
                }
            ),
            encoding="utf-8",
        )
        with pytest.raises(TypeError) as caught:
            read_cassette(path)
    message = str(caught.value)
    assert "api_key" not in message
    assert "secret-123" not in message
    assert "private/path" not in message
    assert "https://" not in message
    assert describe_value(host) in message
    assert "punycode" in message


@pytest.mark.parametrize(
    ("url", "canonical"),
    [
        ("https://\t[::1]/v1", "https://[::1]/v1"),
        ("https:/\t/model.test/v1", "https://model.test/v1"),
    ],
)
def test_ascii_host_control_removal_is_preserved(url: str, canonical: str) -> None:
    cassette: Cassette = [
        {
            "request": {"method": "GET", "url": url},
            "responses": [{"status": 200, "body": "same host"}],
        }
    ]
    assert replay_http(cassette)(HttpRequest("GET", canonical, {}, b"")).status == 200
