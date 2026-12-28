"""The address check for requests to a URL that an agent sets: REST tools and MCP servers. Only a public address is
allowed. Keep the rules the same as lib/outbound-url.js: tests/fixtures/outbound-addresses.json tests both."""

from __future__ import annotations

import asyncio
import ipaddress
import os
import socket
from typing import Any, Optional

import httpcore
import httpcore2
import httpx
import httpx2
from loguru import logger

_BLOCKED_NETWORKS = [
    ipaddress.ip_network(network)
    for network in (
        "0.0.0.0/8",  # unspecified
        "10.0.0.0/8",  # private
        "100.64.0.0/10",  # carrier-grade NAT
        "127.0.0.0/8",  # loopback
        "169.254.0.0/16",  # link-local
        "172.16.0.0/12",  # private
        "192.0.0.0/24",  # protocol assignments
        "192.0.2.0/24",  # documentation
        "192.31.196.0/24",  # AS112
        "192.52.193.0/24",  # AMT
        "192.88.99.0/24",  # 6to4 relay
        "192.168.0.0/16",  # private
        "192.175.48.0/24",  # AS112
        "198.18.0.0/15",  # benchmarking
        "198.51.100.0/24",  # documentation
        "203.0.113.0/24",  # documentation
        "224.0.0.0/4",  # multicast
        "240.0.0.0/4",  # reserved, broadcast
        "::/96",  # unspecified, loopback, IPv4-compatible
        "::ffff:0:0:0/96",  # IPv4-translated
        "64:ff9b::/96",  # NAT64
        "64:ff9b:1::/48",  # local NAT64
        "100::/64",  # discard
        "2001::/23",  # Teredo and protocol assignments
        "2001:db8::/32",  # documentation
        "2002::/16",  # 6to4
        "2620:4f:8000::/48",  # AS112
        "fc00::/7",  # unique local
        "fe80::/10",  # link-local
        "fec0::/10",  # site-local
        "ff00::/8",  # multicast
    )
]


class OutboundAddressError(RuntimeError):
    """Its message reaches the model, so it does not say what the host resolved to, or whether it did."""

    def __init__(self) -> None:
        super().__init__("The address of this request is not allowed or was not found")


def is_blocked_address(address: str) -> bool:
    """True when the address is not a public one, or is not an address."""
    try:
        ip = ipaddress.ip_address(address.split("%")[0])
    except ValueError:
        return True
    ip = getattr(ip, "ipv4_mapped", None) or ip
    return any(ip in network for network in _BLOCKED_NETWORKS)


def is_own_address(address: str) -> bool:
    """True when the address is one of this machine's own, which can be a public one."""
    # connect() on a UDP socket sends nothing. The kernel picks the source
    # address, and for one of the machine's own addresses that is the address itself.
    ip = ipaddress.ip_address(address.split("%")[0])
    ip = getattr(ip, "ipv4_mapped", None) or ip
    family = socket.AF_INET if ip.version == 4 else socket.AF_INET6
    try:
        with socket.socket(family, socket.SOCK_DGRAM) as probe:
            probe.connect((str(ip), 9))
            return ipaddress.ip_address(probe.getsockname()[0].split("%")[0]) == ip
    except OSError:
        return False


async def resolve_allowed(host: str, port: int) -> list[str]:
    """Every address of the host, or an error unless all of them are allowed."""
    try:
        found = await asyncio.get_running_loop().getaddrinfo(host, port, type=socket.SOCK_STREAM)
    except (OSError, UnicodeError) as e:
        logger.bind(host=host, error=str(e)).warning("outbound request: host did not resolve")
        raise OutboundAddressError() from None
    addresses = list(dict.fromkeys(str(entry[4][0]) for entry in found))
    bad = next((a for a in addresses if is_blocked_address(a) or is_own_address(a)), None)
    if bad or not addresses:
        logger.bind(host=host, address=bad).warning("outbound request: address refused")
        raise OutboundAddressError()
    return addresses


def _checked_backend(core: Any) -> Any:
    """A network backend for `core` that connects only to the addresses it has checked, so no second lookup is made."""

    class CheckedBackend(core.AnyIOBackend):
        async def connect_tcp(self, host: str, port: int, timeout: Optional[float] = None, **kwargs: Any) -> Any:
            try:
                addresses = await asyncio.wait_for(resolve_allowed(host, port), timeout)
            except asyncio.TimeoutError as e:
                raise core.ConnectTimeout() from e
            for address in addresses[:-1]:
                try:
                    return await super().connect_tcp(address, port, timeout=timeout, **kwargs)
                except (core.ConnectError, core.ConnectTimeout):
                    continue
            return await super().connect_tcp(addresses[-1], port, timeout=timeout, **kwargs)

    return CheckedBackend()


def _transport(client_lib: Any, core: Any, **kwargs: Any) -> Any:
    # A client that is given a transport ignores the proxy settings in the
    # environment. A proxy would look the host up itself, after the check.
    transport = client_lib.AsyncHTTPTransport(**kwargs)
    # The transport has no argument for the backend. Read the attribute first: if an upgrade
    # moves it, this must fail and not make a client with no check.
    if not isinstance(transport._pool._network_backend, core.AsyncNetworkBackend):
        raise RuntimeError(f"{core.__name__}: the connection pool has no network backend to replace")
    transport._pool._network_backend = _checked_backend(core)
    return transport


def _private_addresses_allowed() -> bool:
    return os.environ.get("TOOLS_ALLOW_PRIVATE_ADDRESSES", "").lower() in ("1", "true")


def checked_transport(**kwargs: Any) -> Optional[httpx.AsyncHTTPTransport]:
    """The httpx transport for a URL that an agent sets. None (httpx's own) when private addresses are allowed."""
    return None if _private_addresses_allowed() else _transport(httpx, httpcore, **kwargs)


def checked_mcp_transport(**kwargs: Any) -> Optional[httpx2.AsyncHTTPTransport]:
    """The same for httpx2, which the mcp client uses."""
    return None if _private_addresses_allowed() else _transport(httpx2, httpcore2, **kwargs)
