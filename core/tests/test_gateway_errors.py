"""X10: a gateway refusal carries whether it will pass, and the spine waits out one that will rather than stopping.

The client is exercised against a real local HTTP server answering as the gateway does: a restarted gateway waiting out
its predecessor's key lease answers 503 with ``retryable: true``; a refusal on the merits says ``retryable: false``; a
429 or 503 whose body cannot be read counts as retryable; a gateway not listening at all is retryable too.
"""

from __future__ import annotations

import json
import socket
import threading
from collections.abc import Iterator
from http.server import BaseHTTPRequestHandler, HTTPServer
from types import SimpleNamespace

import pytest

from daruma_core.keeper.runner import GatewayClient, GatewayError
from daruma_core.spine.run import RETRY_S, Spine, SpineError, Waiting

ANSWERS: dict[str, tuple[int, bytes]] = {
    "/lease": (503, json.dumps({"error": {"code": "LEASE_NOT_HELD", "retryable": True}}).encode()),
    "/merits": (400, json.dumps({"error": {"code": "INVALID_PARAMS", "retryable": False}}).encode()),
    "/busy": (429, b"slow down"),
}


class _Handler(BaseHTTPRequestHandler):
    def do_GET(self) -> None:
        status, body = ANSWERS[self.path]
        self.send_response(status)
        self.send_header("content-type", "application/json")
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, *_: object) -> None:
        return


@pytest.fixture(scope="module")
def gateway() -> Iterator[str]:
    server = HTTPServer(("127.0.0.1", 0), _Handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    try:
        yield f"http://127.0.0.1:{server.server_address[1]}"
    finally:
        server.shutdown()


def _refusal(url: str, path: str) -> GatewayError:
    with pytest.raises(GatewayError) as caught:
        GatewayClient(url, "t" * 32, timeout_s=5)._call("GET", path, None)
    return caught.value


def test_the_gateways_own_word_decides_whether_a_refusal_will_pass(gateway: str) -> None:
    assert _refusal(gateway, "/lease").retryable is True
    assert "LEASE_NOT_HELD" in str(_refusal(gateway, "/lease"))
    assert _refusal(gateway, "/merits").retryable is False


def test_a_busy_answer_without_a_readable_body_and_a_gateway_not_listening_will_pass(gateway: str) -> None:
    assert _refusal(gateway, "/busy").retryable is True
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        closed = s.getsockname()[1]
    assert _refusal(f"http://127.0.0.1:{closed}", "/anything").retryable is True


def test_the_spine_waits_out_a_refusal_that_will_pass_and_stops_on_one_that_will_not() -> None:
    spine = SimpleNamespace(chain_now=lambda: 1_795_000_000)
    waiting = Spine.retry_later(spine, GatewayError("HTTP 503: LEASE_NOT_HELD", retryable=True))  # type: ignore[arg-type]
    assert isinstance(waiting, Waiting)
    assert waiting.until == 1_795_000_000 + RETRY_S
    with pytest.raises(SpineError, match="the gateway refused"):
        Spine.retry_later(spine, GatewayError("HTTP 400: INVALID_PARAMS"))  # type: ignore[arg-type]
