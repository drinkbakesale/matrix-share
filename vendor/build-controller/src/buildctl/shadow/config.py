"""Strict `[shadow]` configuration. Absent or disabled means no capture and no provider is ever invoked.

There is deliberately no authority, promotion or gating mode: shadow results can only be logged. Endpoints are
loopback (local sidecars, or a pod reached through an operator-established tunnel), except a hosted `jev` provider,
which must use HTTPS. Credentials are named by environment variable and never read into configuration or logs.

Every provider declares the largest complete request it admits (`max_input_tokens`, counted as described in
`input_bound`); a request over it is never sent. A provider is called for live captures only when `live` is true,
which is the default for loopback and fake providers and NOT for remote ones, so listing a hosted provider cannot
quietly spend on every capture: remote providers are used by `shadow bakeoff` unless explicitly opted in.
"""

from __future__ import annotations

import ipaddress
import re
from dataclasses import dataclass, field
from typing import Any
from urllib.parse import urlsplit

from ..util import BuildctlError
from .protocol import NODES

PROVIDER_KINDS = {"kev", "strands", "jev", "fake"}
_SHADOW_KEYS = {"enabled", "mode", "nodes", "worker", "queue_max_pending", "queue_ttl_seconds", "lease_seconds",
                "max_attempts", "capture_max_bytes", "artifact_max_bytes", "lock_wait_seconds", "storage_max_bytes",
                "retention_days", "max_response_bytes", "providers", "claude_code", "brief_max_tokens"}
_PROVIDER_KEYS = {"kind", "endpoint", "model", "revision", "runtime", "precision", "deadline_seconds", "auth_env",
                  "require_reported_model", "fake_choice", "fake_confidence", "max_input_tokens",
                  "server_overhead_tokens", "count_method", "live"}
_FORBIDDEN = {"authority", "authoritative", "promote", "promotion", "gate", "execute", "control", "threshold",
              "thresholds", "auto_promote"}
_CC_KEYS = {"enabled", "sample_every", "max_state_tokens", "max_turns"}
# The provider sidecar refuses states over 65,536 tokens; the hook's state budget stays below that with room for the
# node question and actions.
CC_MAX_STATE_TOKENS_LIMIT = 60000
_NAME = re.compile(r"^[a-z0-9][a-z0-9_-]{0,40}$")
_REVISION = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._:@/+-]{2,200}$")
_MUTABLE_REVISIONS = {"main", "master", "latest", "head", "dev", "default"}

# Declared complete-request limits when a configuration names none (conservative: the smallest window each kind is
# known to serve). Strands Decider hobson-v19 was trained at 4,096 tokens and silently squeezes longer inputs; Kev
# refuses states over 65,536 (kev/model.py SERVE_MAX_STATE). A hosted `jev` provider has no default: it must declare.
DEFAULT_INPUT_LIMITS = {"strands": 4096, "kev": 65536, "fake": 4096}
DEFAULT_SERVER_OVERHEAD_TOKENS = 256
# The only counting method shipped: the UTF-8 byte length of the entire serialized request body is an upper bound on
# its token count for byte-level BPE / SentencePiece-with-byte-fallback tokenizers (each token covers >= 1 byte), plus
# a fixed allowance for the server's own chat template. A deployment whose tokenizer or template breaks that
# assumption must raise server_overhead_tokens; no other method is accepted, so an unknown one cannot assert a fit.
COUNT_METHODS = {"utf8_bytes"}
DEFAULT_BRIEF_MAX_TOKENS = 3000


@dataclass(frozen=True)
class ProviderConfig:
    name: str
    kind: str
    model: str
    revision: str
    endpoint: str = ""
    runtime: str = ""
    precision: str = ""
    deadline_seconds: float = 30.0
    auth_env: str = ""
    require_reported_model: bool = True
    fake_choice: str = ""
    fake_confidence: float | None = None
    max_input_tokens: int | None = None   # None: the kind's DEFAULT_INPUT_LIMITS (jev has none: nothing is admitted)
    server_overhead_tokens: int = DEFAULT_SERVER_OVERHEAD_TOKENS
    count_method: str = "utf8_bytes"
    live: bool | None = None              # None: true for loopback/fake endpoints, false for remote ones

    def identity(self) -> dict[str, Any]:
        return {"provider": self.name, "kind": self.kind, "model": self.model, "model_revision": self.revision,
                "runtime": self.runtime, "precision": self.precision, "endpoint": self.endpoint}

    @property
    def input_limit(self) -> int | None:
        return self.max_input_tokens if self.max_input_tokens is not None else DEFAULT_INPUT_LIMITS.get(self.kind)

    @property
    def live_enabled(self) -> bool:
        """Whether live captures queue this provider. Remote providers are offline-only unless opted in."""
        if self.live is not None:
            return self.live
        return self.kind == "fake" or is_loopback(self.endpoint)

    def admission(self) -> dict[str, Any]:
        """The input-admission rule recorded with every result (what was counted, how, against which limit)."""
        return {"count_method": self.count_method, "server_overhead_tokens": self.server_overhead_tokens,
                "max_input_tokens": self.input_limit,
                "counted": "UTF-8 bytes of the whole serialized request body (state, question, actions, wrapping)"}


@dataclass(frozen=True)
class ClaudeCodeConfig:
    """`[shadow.claude_code]`: capture from Claude Code lifecycle hooks (`buildctl shadow hook`). Off by default."""
    enabled: bool = False
    sample_every: int = 10       # a tool call is captured iff sha256(tool_use_id) % sample_every == 0; Stop always
    max_state_tokens: int = 16000  # upper budget, enforced as UTF-8 bytes (a token covers at least one byte)
    max_turns: int = 40          # most recent transcript entries kept


@dataclass(frozen=True)
class ShadowConfig:
    enabled: bool = False
    nodes: tuple[str, ...] = ()
    worker: str = "external"  # "thread": one bounded background thread per controller process; "external": `shadow worker`
    queue_max_pending: int = 2000
    queue_ttl_seconds: float = 86400.0
    lease_seconds: float = 120.0
    max_attempts: int = 3
    capture_max_bytes: int = 4_000_000
    artifact_max_bytes: int = 1_000_000
    lock_wait_seconds: float = 0.25
    storage_max_bytes: int = 2_000_000_000
    retention_days: float = 30.0
    max_response_bytes: int = 65536
    providers: tuple[ProviderConfig, ...] = field(default_factory=tuple)
    claude_code: ClaudeCodeConfig = field(default_factory=ClaudeCodeConfig)
    brief_max_tokens: int = DEFAULT_BRIEF_MAX_TOKENS

    @property
    def live_providers(self) -> tuple[ProviderConfig, ...]:
        return tuple(p for p in self.providers if p.live_enabled)

    def provider(self, name: str) -> ProviderConfig:
        for p in self.providers:
            if p.name == name:
                return p
        raise BuildctlError(f"no shadow provider named {name!r} is configured")


DISABLED = ShadowConfig()


def is_loopback(endpoint: str) -> bool:
    try:
        host = urlsplit(endpoint).hostname
    except ValueError:
        return False
    if not host:
        return False
    if host == "localhost":
        return True
    try:
        return ipaddress.ip_address(host).is_loopback
    except ValueError:
        return False


def check_endpoint(endpoint: str, kind: str | None = None) -> None:
    """Loopback over http(s) (local sidecars and operator tunnels to the pod), or, for a hosted `jev` provider only,
    a remote HTTPS URL without credentials, query or fragment. Remote plaintext HTTP is always refused. `kind` None
    (the transport layer, which does not know the provider) accepts loopback or any remote HTTPS."""
    try:
        parts = urlsplit(endpoint)
        hostname = parts.hostname
    except ValueError as exc:
        raise BuildctlError(f"shadow endpoint is not a valid URL: {exc}") from exc
    if parts.scheme not in {"http", "https"} or not hostname:
        raise BuildctlError(f"shadow endpoint must be an http(s) URL, got {endpoint!r}")
    if parts.username or parts.password:
        raise BuildctlError("shadow endpoint must not embed credentials; use auth_env")
    if is_loopback(endpoint):
        return
    if parts.scheme != "https":
        raise BuildctlError(f"shadow endpoint {endpoint!r} is remote plaintext HTTP; remote endpoints must use HTTPS")
    if kind is not None and kind != "jev":
        raise BuildctlError(f"shadow endpoint {endpoint!r} is not loopback; only a hosted kind = \"jev\" provider may "
                            "use a remote (HTTPS) endpoint. Reach pod-served models through a loopback tunnel")
    if parts.query or parts.fragment:
        raise BuildctlError("a remote shadow endpoint must not carry a query or fragment (credentials go in auth_env)")


def check_loopback(endpoint: str) -> None:
    """Back-compatible name: the transport-level endpoint rule (loopback, or remote HTTPS)."""
    check_endpoint(endpoint)


def _positive_int(section: str, key: str, value: Any) -> int:
    if not isinstance(value, int) or isinstance(value, bool) or value < 1:
        raise BuildctlError(f"{section}.{key} must be a positive integer, got {value!r}")
    return value


def _number(section: str, key: str, value: Any, minimum: float = 0.0) -> float:
    if not isinstance(value, (int, float)) or isinstance(value, bool) or value < minimum:
        raise BuildctlError(f"{section}.{key} must be a number >= {minimum}, got {value!r}")
    return value


def _provider(name: str, data: dict[str, Any]) -> ProviderConfig:
    section = f"shadow.providers.{name}"
    if not _NAME.match(name):
        raise BuildctlError(f"invalid provider name {name!r}")
    if not isinstance(data, dict):
        raise BuildctlError(f"[{section}] must be a table")
    forbidden = set(data) & _FORBIDDEN
    if forbidden:
        raise BuildctlError(f"[{section}] {sorted(forbidden)}: shadow providers have no authority settings")
    unknown = set(data) - _PROVIDER_KEYS
    if unknown:
        raise BuildctlError(f"unknown configuration keys in [{section}]: {sorted(unknown)}")
    kind = data.get("kind")
    if kind not in PROVIDER_KINDS:
        raise BuildctlError(f"{section}.kind must be one of {sorted(PROVIDER_KINDS)}, got {kind!r}")
    model, revision = str(data.get("model", "")), str(data.get("revision", ""))
    if not model:
        raise BuildctlError(f"{section}.model is required (the exact model id)")
    if not _REVISION.match(revision) or revision.lower() in _MUTABLE_REVISIONS:
        raise BuildctlError(f"{section}.revision must name an immutable revision (a commit or weights hash), "
                            f"got {revision!r}")
    endpoint = str(data.get("endpoint", ""))
    if kind != "fake":
        if not endpoint:
            raise BuildctlError(f"{section}.endpoint is required for kind={kind}")
        check_endpoint(endpoint, kind)
    auth_env = str(data.get("auth_env", ""))
    if auth_env and not re.match(r"^[A-Z_][A-Z0-9_]*$", auth_env):
        raise BuildctlError(f"{section}.auth_env must be an environment variable NAME, not a value")
    if kind == "jev" and not is_loopback(endpoint) and not auth_env:
        raise BuildctlError(f"{section}.auth_env is required for a hosted jev endpoint (the variable NAME)")
    confidence = data.get("fake_confidence")
    if confidence is not None:
        _number(section, "fake_confidence", confidence)
    limit = data.get("max_input_tokens")
    if limit is not None:
        limit = _positive_int(section, "max_input_tokens", limit)
    elif kind not in DEFAULT_INPUT_LIMITS:
        raise BuildctlError(f"{section}.max_input_tokens is required for kind={kind} (no context size is assumed)")
    overhead = data.get("server_overhead_tokens", DEFAULT_SERVER_OVERHEAD_TOKENS)
    if not isinstance(overhead, int) or isinstance(overhead, bool) or overhead < 0:
        raise BuildctlError(f"{section}.server_overhead_tokens must be a non-negative integer, got {overhead!r}")
    method = data.get("count_method", "utf8_bytes")
    if method not in COUNT_METHODS:
        raise BuildctlError(f"{section}.count_method must be one of {sorted(COUNT_METHODS)}, got {method!r}")
    live = data.get("live")
    if live is not None and not isinstance(live, bool):
        raise BuildctlError(f"{section}.live must be true or false")
    return ProviderConfig(
        name=name, kind=kind, model=model, revision=revision, endpoint=endpoint,
        runtime=str(data.get("runtime", "")), precision=str(data.get("precision", "")),
        deadline_seconds=float(_number(section, "deadline_seconds", data.get("deadline_seconds", 30.0), 0.01)),
        auth_env=auth_env, require_reported_model=bool(data.get("require_reported_model", True)),
        fake_choice=str(data.get("fake_choice", "")), fake_confidence=confidence, max_input_tokens=limit,
        server_overhead_tokens=overhead, count_method=method, live=live)


def _claude_code(data: Any) -> ClaudeCodeConfig:
    if data is None:
        return ClaudeCodeConfig()
    if not isinstance(data, dict):
        raise BuildctlError("[shadow.claude_code] must be a table")
    forbidden = set(data) & _FORBIDDEN
    if forbidden:
        raise BuildctlError(f"[shadow.claude_code] {sorted(forbidden)}: hook capture has no authority settings")
    unknown = set(data) - _CC_KEYS
    if unknown:
        raise BuildctlError(f"unknown configuration keys in [shadow.claude_code]: {sorted(unknown)}")
    enabled = data.get("enabled", False)
    if not isinstance(enabled, bool):
        raise BuildctlError("shadow.claude_code.enabled must be true or false")
    values: dict[str, int] = {}
    for key in ("sample_every", "max_state_tokens", "max_turns"):
        if key in data:
            value = data[key]
            if not isinstance(value, int) or isinstance(value, bool) or value < 1:
                raise BuildctlError(f"shadow.claude_code.{key} must be a positive integer, got {value!r}")
            values[key] = value
    if values.get("max_state_tokens", 0) > CC_MAX_STATE_TOKENS_LIMIT:
        raise BuildctlError(f"shadow.claude_code.max_state_tokens must be <= {CC_MAX_STATE_TOKENS_LIMIT} (the "
                            f"provider refuses states over 65,536 tokens), got {values['max_state_tokens']}")
    return ClaudeCodeConfig(enabled=enabled, **values)


def parse_shadow(data: Any) -> ShadowConfig:
    if data is None:
        return DISABLED
    if not isinstance(data, dict):
        raise BuildctlError("[shadow] must be a table")
    forbidden = set(data) & _FORBIDDEN
    if forbidden:
        raise BuildctlError(f"[shadow] {sorted(forbidden)}: the shadow experiment has no authority or promotion mode")
    unknown = set(data) - _SHADOW_KEYS
    if unknown:
        raise BuildctlError(f"unknown configuration keys in [shadow]: {sorted(unknown)}")
    mode = data.get("mode", "shadow")
    if mode != "shadow":
        raise BuildctlError(f"shadow.mode must be 'shadow' (observe only), got {mode!r}; there is no authority mode")
    nodes = data.get("nodes", list(NODES))
    if not isinstance(nodes, list) or any(n not in NODES for n in nodes):
        raise BuildctlError(f"shadow.nodes must list known decision classes {sorted(NODES)}, got {nodes!r}")
    worker = data.get("worker", "external")
    if worker not in {"thread", "external"}:
        raise BuildctlError(f"shadow.worker must be 'thread' or 'external', got {worker!r}")
    providers = data.get("providers", {})
    if not isinstance(providers, dict):
        raise BuildctlError("[shadow.providers] must be a table of named providers")
    parsed = tuple(_provider(name, section) for name, section in providers.items())
    enabled = data.get("enabled", False)
    if not isinstance(enabled, bool):
        raise BuildctlError("shadow.enabled must be true or false")
    if enabled and not parsed:
        raise BuildctlError("shadow.enabled = true requires at least one [shadow.providers.<name>]")
    ints = {}
    for key in ("queue_max_pending", "max_attempts", "capture_max_bytes", "artifact_max_bytes", "storage_max_bytes",
                "max_response_bytes", "brief_max_tokens"):
        if key in data:
            value = data[key]
            if not isinstance(value, int) or isinstance(value, bool) or value < 1:
                raise BuildctlError(f"shadow.{key} must be a positive integer, got {value!r}")
            ints[key] = value
    floats = {key: float(_number("shadow", key, data[key], 0.001)) for key in
              ("queue_ttl_seconds", "lease_seconds", "lock_wait_seconds", "retention_days") if key in data}
    return ShadowConfig(enabled=enabled, nodes=tuple(nodes), worker=worker, providers=parsed,
                        claude_code=_claude_code(data.get("claude_code")), **ints, **floats)
