"""The address check on requests to a URL that an agent sets, and that each place which makes such a request uses it.

The cases are shared with the API server and the LiveKit worker
(tests/fixtures/outbound-addresses.json at the repo root).
"""

from __future__ import annotations

import asyncio
import json
import socket
from pathlib import Path
from typing import Any, Awaitable, Callable

import httpcore
import httpcore2
import httpx
import httpx2
import pytest

from pipecat_aplisay import function_handler as fh
from pipecat_aplisay import http_client, outbound_url
from pipecat_aplisay.mcp_tools import close_mcp_servers, connect_mcp_servers

CASES = json.loads(
    (Path(__file__).resolve().parents[3] / "tests" / "fixtures" / "outbound-addresses.json").read_text("utf-8")
)
REFUSED = "The address of this request is not allowed or was not found"


@pytest.fixture(autouse=True)
def _default_setting(monkeypatch):
    monkeypatch.delenv("TOOLS_ALLOW_PRIVATE_ADDRESSES", raising=False)


def _with_server(test: Callable[[int, list], Awaitable[Any]], status: str = "200 OK", headers: str = "") -> Any:
    """Run `test(port, connections)` beside an HTTP stub that records each connection it gets."""

    async def go() -> Any:
        connections: list = []

        async def serve(reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> None:
            connections.append(writer.get_extra_info("peername"))
            await reader.readuntil(b"\r\n\r\n")
            writer.write(
                f"HTTP/1.1 {status}\r\ncontent-type: application/json\r\n{headers}"
                'content-length: 11\r\nconnection: close\r\n\r\n{"ok":true}'.encode()
            )
            await writer.drain()
            writer.close()

        server = await asyncio.start_server(serve, None, 0, family=socket.AF_INET)
        try:
            return await test(server.sockets[0].getsockname()[1], connections)
        finally:
            await http_client.aclose_all()
            server.close()

    return asyncio.run(go())


async def _rest(url: str, method: str = "get") -> dict:
    async def handler(_message: dict) -> None:
        return None

    fn = {"name": "lookup", "implementation": "rest", "method": method, "url": url, "input_schema": {"properties": {}}}
    out = await fh.function_handler([{"name": "lookup", "input": {}}], [fn], [], handler, {}, {}, {})
    return out["function_results"][0]


@pytest.mark.parametrize("address", CASES["refused"])
def test_refused_address(address: str) -> None:
    assert outbound_url.is_blocked_address(address)


@pytest.mark.parametrize("address", CASES["allowed"])
def test_allowed_address(address: str) -> None:
    assert not outbound_url.is_blocked_address(address)


def test_finds_this_machines_own_addresses() -> None:
    assert outbound_url.is_own_address("127.0.0.1")
    assert outbound_url.is_own_address("::ffff:127.0.0.1")
    assert not outbound_url.is_own_address("8.8.8.8")


def _resolves_to(monkeypatch, *addresses: str) -> None:
    async def getaddrinfo(_self, _host, port, **_kwargs):
        if not addresses:
            raise socket.gaierror(8, "nodename nor servname provided")
        return [(socket.AF_INET, socket.SOCK_STREAM, 6, "", (a, port)) for a in addresses]

    monkeypatch.setattr(asyncio.base_events.BaseEventLoop, "getaddrinfo", getaddrinfo)


def test_a_name_gives_the_addresses_that_were_checked(monkeypatch) -> None:
    _resolves_to(monkeypatch, "8.8.8.8", "8.8.4.4", "8.8.8.8")
    assert asyncio.run(outbound_url.resolve_allowed("tool.example.com", 443)) == ["8.8.8.8", "8.8.4.4"]


@pytest.mark.parametrize("addresses", [("10.0.0.5",), ("8.8.8.8", "10.0.0.5"), ()])
def test_a_name_with_a_refused_address_or_none_gives_one_plain_error(monkeypatch, addresses) -> None:
    _resolves_to(monkeypatch, *addresses)
    with pytest.raises(outbound_url.OutboundAddressError) as e:
        asyncio.run(outbound_url.resolve_allowed("tool.example.com", 443))
    assert str(e.value) == REFUSED


def test_this_machines_own_public_address_is_refused(monkeypatch) -> None:
    _resolves_to(monkeypatch, "8.8.4.4")
    monkeypatch.setattr(outbound_url, "is_own_address", lambda address: address == "8.8.4.4")
    with pytest.raises(outbound_url.OutboundAddressError):
        asyncio.run(outbound_url.resolve_allowed("tool.example.com", 443))


@pytest.mark.parametrize("host", CASES["loopbackHosts"])
def test_a_rest_tool_makes_no_connection_to_this_machine(host: str) -> None:
    async def check(port: int, connections: list) -> None:
        for method in ("get", "post"):
            result = await _rest(f"http://{host}:{port}/", method)
            # httpx itself refuses the URL when a part of the address starts with 0.
            assert result["error"] in (REFUSED, "Invalid IPv4 address: '0177.0.0.1'")
            assert result["result"] is None
        assert connections == []

    _with_server(check)


@pytest.mark.parametrize("transport", ["streamable_http", "sse"])
def test_an_mcp_server_on_this_machine_gets_no_connection(transport: str) -> None:
    async def check(port: int, connections: list) -> None:
        agent = {"mcpServers": [{"name": "local", "url": f"http://localhost:{port}/mcp", "transport": transport}]}
        descriptors, closers = await connect_mcp_servers(agent)
        await close_mcp_servers(closers)
        assert descriptors == []
        assert connections == []

    _with_server(check)


def test_a_proxy_in_the_environment_is_not_used(monkeypatch) -> None:
    async def check(port: int, connections: list) -> None:
        monkeypatch.setenv("HTTP_PROXY", f"http://127.0.0.1:{port}")
        monkeypatch.delenv("NO_PROXY", raising=False)
        monkeypatch.delenv("no_proxy", raising=False)
        assert (await _rest(f"http://localhost:{port}/"))["error"] == REFUSED
        assert connections == []

    _with_server(check)


@pytest.mark.parametrize(
    "client_lib, core, make",
    [
        (httpx, httpcore, outbound_url.checked_transport),
        (httpx2, httpcore2, outbound_url.checked_mcp_transport),
    ],
)
def test_the_connection_goes_to_the_checked_address_and_each_redirect_is_checked(
    monkeypatch, client_lib, core, make
) -> None:
    dialled: list[str] = []
    real = core.AnyIOBackend.connect_tcp

    async def check(port: int, connections: list) -> None:
        async def resolve(host: str, _port: int) -> list[str]:
            if host == "tool.example.com":
                return ["8.8.8.8"]
            raise outbound_url.OutboundAddressError()

        async def connect_tcp(self, host: str, port: int, **kwargs: Any) -> Any:
            dialled.append(host)
            return await real(self, "127.0.0.1", port, **kwargs)

        monkeypatch.setattr(outbound_url, "resolve_allowed", resolve)
        monkeypatch.setattr(core.AnyIOBackend, "connect_tcp", connect_tcp)
        async with client_lib.AsyncClient(transport=make(), follow_redirects=True) as client:
            with pytest.raises(outbound_url.OutboundAddressError):
                await client.get(f"http://tool.example.com:{port}/")
        assert dialled == ["8.8.8.8"]
        assert len(connections) == 1

    _with_server(check, status="302 Found", headers="location: http://localhost:1/second\r\n")


def test_the_setting_allows_this_machine(monkeypatch) -> None:
    monkeypatch.setenv("TOOLS_ALLOW_PRIVATE_ADDRESSES", "1")

    async def check(port: int, connections: list) -> None:
        assert (await _rest(f"http://127.0.0.1:{port}/"))["result"] == {"ok": True}
        assert len(connections) == 1

    _with_server(check)
