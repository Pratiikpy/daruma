"""The core's RPC client and a node that rate-limits it: it waits what the node asks (``Retry-After``), within a budget,
and fails once the budget is spent (seen 2026-12-01: testnet's public RPC answered a burst with 429 and
``Retry-After: 300``, and a decision run died at its first refusal)."""

from __future__ import annotations

import json
import threading
import time
from collections.abc import Iterator
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import pytest

from daruma_core.chain.reader import RATE_LIMIT_BUDGET_S, ChainError, Rpc


class Node:
    """Answers 429 for the first ``refusals`` requests (with ``retry_after`` when given), then the chain id."""

    def __init__(self, refusals: int, retry_after: str | None) -> None:
        self.refusals = refusals
        self.retry_after = retry_after
        self.seen = 0


@pytest.fixture
def node() -> Iterator[tuple[Node, str]]:
    state = Node(0, None)

    class Handler(BaseHTTPRequestHandler):
        def do_POST(self) -> None:
            self.rfile.read(int(self.headers["content-length"]))
            state.seen += 1
            if state.seen <= state.refusals:
                self.send_response(429)
                if state.retry_after is not None:
                    self.send_header("Retry-After", state.retry_after)
                self.end_headers()
                return
            body = json.dumps({"jsonrpc": "2.0", "id": 1, "result": "0x85"}).encode()
            self.send_response(200)
            self.send_header("content-type", "application/json")
            self.end_headers()
            self.wfile.write(body)

        def log_message(self, *_: object) -> None:
            return

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    try:
        yield state, f"http://127.0.0.1:{server.server_address[1]}"
    finally:
        server.shutdown()


def test_it_waits_what_the_node_asks_and_then_reads(node: tuple[Node, str], monkeypatch: pytest.MonkeyPatch) -> None:
    state, url = node
    state.refusals, state.retry_after = 2, "7"
    slept: list[float] = []
    monkeypatch.setattr(time, "sleep", slept.append)
    assert Rpc(url).request("eth_chainId", []) == "0x85"
    assert slept == [7.0, 7.0]


def test_without_retry_after_the_pause_grows(node: tuple[Node, str], monkeypatch: pytest.MonkeyPatch) -> None:
    state, url = node
    state.refusals = 3
    slept: list[float] = []
    monkeypatch.setattr(time, "sleep", slept.append)
    assert Rpc(url).request("eth_chainId", []) == "0x85"
    assert slept == [0.5, 1.0, 2.0]


def test_a_node_that_stays_shut_fails_once_the_budget_is_spent(
    node: tuple[Node, str], monkeypatch: pytest.MonkeyPatch
) -> None:
    state, url = node
    state.refusals, state.retry_after = 10**6, "300"
    slept: list[float] = []
    monkeypatch.setattr(time, "sleep", slept.append)
    with pytest.raises(ChainError, match="HTTP 429"):
        Rpc(url).request("eth_chainId", [])
    assert sum(slept) <= RATE_LIMIT_BUDGET_S
    assert slept == [300.0, 300.0]


def test_one_pacer_per_endpoint_holds_the_whole_process_to_its_rate(monkeypatch: pytest.MonkeyPatch) -> None:
    """F13: every reader in the process shares one bucket per endpoint, so the spine and the keeper together stay
    under the node's limit; a local fork is not paced."""
    from daruma_core.chain import reader
    from daruma_core.chain.reader import Pacer, pacer_for

    clock = [1_000.0]
    slept: list[float] = []

    def sleep(s: float) -> None:
        slept.append(s)
        clock[0] += s

    monkeypatch.setattr(time, "monotonic", lambda: clock[0])
    monkeypatch.setattr(time, "sleep", sleep)
    pace = Pacer(per_second=2.0, burst=3)
    waits = [pace.take() for _ in range(5)]
    # the burst goes at once; after it, one request every half second
    assert waits[:3] == [0.0, 0.0, 0.0]
    assert waits[3:] == [0.5, 0.5]
    monkeypatch.setattr(reader, "_PACERS", {})
    monkeypatch.setenv("DARUMA_RPC_PER_SECOND", "3")
    a, b = pacer_for("https://rpc.invalid"), pacer_for("https://rpc.invalid")
    assert a is b and a.per_second == 3.0
    assert Rpc("http://127.0.0.1:8545").pacer is None
