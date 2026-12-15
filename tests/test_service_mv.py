"""A `mv` message without from_idx / to_idx must be ignored, not close the client's connection."""

import asyncio
import json

from mod_rack.service import RackWSServer


class FakeSocket:
    """An async-iterable websocket: yields the given raw messages, records what the server sends."""

    remote_address = ("test", 0)

    def __init__(self, messages):
        self._messages = list(messages)
        self.sent = []

    async def send(self, data):
        self.sent.append(json.loads(data))

    def __aiter__(self):
        return self._gen()

    async def _gen(self):
        for m in self._messages:
            yield m


def make_server():
    srv = RackWSServer.__new__(RackWSServer)  # no rack, no sockets: only the handler is exercised
    srv._clients = set()
    srv._get_order_data = lambda: []  # type: ignore[method-assign]
    srv._config_payload = lambda error=None: {"event": "config"}  # type: ignore[method-assign]
    srv.moves = []
    srv._move_slot = lambda a, b: srv.moves.append((a, b))  # type: ignore[method-assign]
    return srv


def test_mv_without_indexes_is_ignored_and_the_handler_keeps_going():
    srv = make_server()
    ws = FakeSocket(
        [
            json.dumps({"cmd": "mv"}),
            json.dumps({"cmd": "mv", "from_idx": 1}),
            json.dumps({"cmd": "mv", "from_idx": 0, "to_idx": 2}),
            json.dumps({"cmd": "nope"}),
        ]
    )
    asyncio.run(srv._handle_client(ws))  # type: ignore[arg-type]
    assert srv.moves == [(0, 2)]  # the valid move after the two broken ones was still handled
    assert {"error": "unknown cmd: nope"} in ws.sent  # ...and so was the message after it
