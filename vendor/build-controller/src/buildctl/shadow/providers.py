"""DecisionProvider backends: the TypeSafe System One wire protocol (Kev, Strands Decider) and a deterministic fake.

Both Kev and Strands Decider serve `POST /v1/systemone` (TypeSafe-compatible): a request carries `state` and typed
`questions`; a choice question is `{"type": "choice", "instructions": ..., "criteria": {option: description}}` and its
answer is `{"type": "choice", "choice": option, "confidence": c, "probabilities": {option: p}}`. Kev also reports
`truncated` (with usage.state_tokens / state_tokens_used) when its server may truncate, and refuses an over-long state
with HTTP 422. Sources: github.com/jaredpalmer/kev kev/serve.py, github.com/strands-labs/strands-decider README
(checked 2026-10-02). No inference package is imported here; transport is standard-library HTTP, injectable for tests.

Identities are stamped by the controller from configuration; what a server reports is recorded beside it and a
mismatch is an error, never a silent fallback to whatever answered.

Input admission (every provider, every path: live worker, offline bake-off, benchmark): the complete request body is
serialized first and its bound (`input_bound`: UTF-8 bytes of the whole body plus the provider's declared server
allowance) is compared with the provider's declared `max_input_tokens`. Equal is admitted; greater is
`over_provider_limit` and nothing is sent. A server that says it read less than it was given (`truncated: true`, or
usage.state_tokens_used < usage.state_tokens) is `truncated`: kept for inspection, never comparable.

A credential (auth_env) is read only to build the request header and is scrubbed from everything recorded: response
bytes, error strings, the reported model and usage, even when a server echoes it.
"""

from __future__ import annotations

import json
import os
import time
import urllib.error
import urllib.request
import uuid
from dataclasses import dataclass, field
from typing import Any, Callable

from .config import ProviderConfig, check_endpoint, check_loopback
from .protocol import DecisionRequest, validate_response

# transport(url, body, headers, timeout_seconds, max_bytes) -> (status, headers, body bytes, possibly max_bytes + 1)
Transport = Callable[[str, bytes, dict[str, str], float, int], tuple[int, dict[str, str], bytes]]
QUESTION_ID = "decision"


@dataclass
class ProviderResult:
    status: str
    response: dict[str, Any] | None = None
    raw: bytes = b""
    reported_model: str | None = None
    usage: dict[str, Any] | None = None
    error: str = ""
    truncated: bool | None = None
    extra: dict[str, Any] = field(default_factory=dict)
    input_bound: int | None = None


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):  # noqa: ANN001
        raise urllib.error.HTTPError(req.full_url, code, f"redirect to {newurl} refused", headers, fp)


def http_transport(url: str, body: bytes, headers: dict[str, str], timeout: float, max_bytes: int, *,
                   handlers: tuple[urllib.request.BaseHandler, ...] = ()) -> tuple[int, dict[str, str], bytes]:
    """POST with redirects refused (never followed) and no proxy. `handlers` lets tests replace the network layer
    with an in-process urllib handler while keeping this redirect policy. Loopback, or remote HTTPS only."""
    check_loopback(url)
    opener = urllib.request.build_opener(_NoRedirect(), urllib.request.ProxyHandler({}), *handlers)
    request = urllib.request.Request(url, data=body, headers=headers, method="POST")
    try:
        with opener.open(request, timeout=timeout) as response:
            return response.status, dict(response.headers), response.read(max_bytes + 1)
    except urllib.error.HTTPError as exc:
        return exc.code, dict(exc.headers or {}), (exc.read(max_bytes + 1) if exc.fp else b"")


_TRANSPORTS: dict[str, Transport] = {}


def set_transport(provider_name: str, transport: Transport | None) -> None:
    """Injection point (tests, benchmarks against recorded traffic). None restores real HTTP."""
    if transport is None:
        _TRANSPORTS.pop(provider_name, None)
    else:
        _TRANSPORTS[provider_name] = transport


def wire_request(model: str, request: DecisionRequest) -> dict[str, Any]:
    return {"model": model, "state": request.state,
            "questions": {QUESTION_ID: {"type": "choice", "instructions": request.question,
                                        "criteria": {a["id"]: a["description"] for a in request.actions}}}}


def wire_body(model: str, request: DecisionRequest) -> bytes:
    return json.dumps(wire_request(model, request)).encode()


def admit(cfg: ProviderConfig, body: bytes) -> tuple[int, str | None]:
    """(input bound, refusal reason or None). The bound counts the entire serialized body, not only the state."""
    bound = len(body) + cfg.server_overhead_tokens
    limit = cfg.input_limit
    if cfg.count_method != "utf8_bytes":
        return bound, f"unknown counting method {cfg.count_method!r}: fit cannot be asserted"
    if limit is None:
        return bound, "the provider declares no max_input_tokens: fit cannot be asserted"
    if bound > limit:
        return bound, (f"input bound {bound} (UTF-8 bytes of the whole request + {cfg.server_overhead_tokens} server "
                       f"allowance) exceeds the declared limit {limit}; not sent")
    return bound, None


def _scrub_text(text: str, secrets: list[str]) -> str:
    for secret in secrets:
        if secret:
            text = text.replace(secret, "[REDACTED]")
    return text


def _scrub(result: ProviderResult, secrets: list[str]) -> ProviderResult:
    """Remove credentials from everything a result records (a server may echo the header back)."""
    secrets = [s for s in secrets if s]
    if not secrets:
        return result
    for secret in secrets:
        result.raw = result.raw.replace(secret.encode(), b"[REDACTED]")
    result.error = _scrub_text(result.error, secrets)
    if result.reported_model is not None:
        result.reported_model = _scrub_text(result.reported_model, secrets)
    if result.usage is not None:
        result.usage = json.loads(_scrub_text(json.dumps(result.usage), secrets))
    result.extra = json.loads(_scrub_text(json.dumps(result.extra, default=str), secrets))
    if result.response is not None:
        result.response = json.loads(_scrub_text(json.dumps(result.response), secrets))
    return result


class DecisionProvider:
    def __init__(self, cfg: ProviderConfig):
        self.cfg = cfg

    def identity(self) -> dict[str, Any]:
        return self.cfg.identity()

    def decide(self, request: DecisionRequest, deadline_seconds: float, max_bytes: int,
               request_id: str | None = None) -> ProviderResult:
        raise NotImplementedError


class FakeProvider(DecisionProvider):
    """Deterministic and offline: picks `fake_choice` when offered, else the first action. Admission applies to it
    exactly as to a real server (the same serialized body is counted)."""

    def decide(self, request: DecisionRequest, deadline_seconds: float, max_bytes: int,
               request_id: str | None = None) -> ProviderResult:
        bound, refused = admit(self.cfg, wire_body(self.cfg.model, request))
        if refused:
            return ProviderResult("over_provider_limit", error=refused, input_bound=bound)
        ids = [a["id"] for a in request.actions]
        choice = self.cfg.fake_choice if self.cfg.fake_choice in ids else ids[0]
        raw = {"choice": choice, "confidence": self.cfg.fake_confidence}
        return ProviderResult("ok", validate_response(ids, raw), json.dumps(raw).encode(),
                              reported_model=self.cfg.model, usage=None, input_bound=bound)


def _model_matches(configured: str, reported: str) -> bool:
    return reported == configured or configured.rsplit("/", 1)[-1] == reported


class SystemOneProvider(DecisionProvider):
    """One adapter, two configurations (kind = kev | strands); the wire protocol is shared."""

    def __init__(self, cfg: ProviderConfig, transport: Transport | None = None):
        super().__init__(cfg)
        self.transport = transport

    def wire_request(self, request: DecisionRequest) -> dict[str, Any]:
        return wire_request(self.cfg.model, request)

    def decide(self, request: DecisionRequest, deadline_seconds: float, max_bytes: int,
               request_id: str | None = None) -> ProviderResult:
        """`request_id` is a stable idempotency key (the offline runner passes one per unit, so a retried dispatch is
        recognizable by a server that deduplicates); without it each call gets a fresh id."""
        body = json.dumps(self.wire_request(request)).encode()
        bound, refused = admit(self.cfg, body)
        if refused:
            return ProviderResult("over_provider_limit", error=refused, input_bound=bound)
        secrets: list[str] = []
        try:
            result = self._send(request, body, deadline_seconds, max_bytes, request_id, secrets)
        except Exception as exc:  # noqa: BLE001 - recorded (scrubbed) status, never a fallback
            result = ProviderResult("transport_error", error=f"{type(exc).__name__}: {str(exc)[:500]}")
        if result.input_bound is None:
            result.input_bound = bound
        return _scrub(result, secrets)

    def _send(self, request: DecisionRequest, body: bytes, deadline_seconds: float, max_bytes: int,
              request_id: str | None, secrets: list[str]) -> ProviderResult:
        bound = len(body) + self.cfg.server_overhead_tokens
        transport = self.transport or _TRANSPORTS.get(self.cfg.name) or http_transport
        headers = {"content-type": "application/json", "x-typesafe-request-id": request_id or uuid.uuid4().hex}
        if self.cfg.auth_env:
            token = os.environ.get(self.cfg.auth_env)
            if not token:
                return ProviderResult("auth_error", error=f"environment variable {self.cfg.auth_env} is not set",
                                      input_bound=bound)
            secrets.append(token)
            headers["authorization"] = f"Bearer {token}"
        try:
            check_endpoint(self.cfg.endpoint, self.cfg.kind)
            status, _, raw = transport(self.cfg.endpoint, body, headers, deadline_seconds, max_bytes)
        except TimeoutError as exc:
            return ProviderResult("timeout", error=str(exc)[:500])
        except urllib.error.URLError as exc:
            kind = "timeout" if isinstance(getattr(exc, "reason", None), TimeoutError) else "transport_error"
            return ProviderResult(kind, error=str(exc)[:500])
        except Exception as exc:  # noqa: BLE001 - every failure is a recorded status, never a fallback
            return ProviderResult("transport_error", error=f"{type(exc).__name__}: {str(exc)[:500]}")
        if len(raw) > max_bytes:
            return ProviderResult("oversize", raw=raw[:max_bytes], error=f"response over {max_bytes} bytes")
        if status in {401, 403}:
            return ProviderResult("auth_error", raw=raw, error=f"HTTP {status}")
        if 300 <= status < 400:
            return ProviderResult("transport_error", raw=raw, error=f"HTTP {status}: redirect refused")
        if status == 422:
            return ProviderResult("invalid", raw=raw, error="HTTP 422: request refused (state over the model's "
                                                            "admitted length, or an unsupported question)")
        if status != 200:
            return ProviderResult("transport_error", raw=raw, error=f"HTTP {status}")
        try:
            data = json.loads(raw)
            answer = data["answers"][QUESTION_ID]
        except (ValueError, KeyError, TypeError) as exc:
            return ProviderResult("invalid", raw=raw, error=f"malformed System One response: {exc}")
        reported = data.get("model") if isinstance(data, dict) else None
        usage = data.get("usage") if isinstance(data.get("usage"), dict) else None
        truncated = data.get("truncated") if isinstance(data.get("truncated"), bool) else None
        base = dict(raw=raw, reported_model=reported if isinstance(reported, str) else None, usage=usage,
                    truncated=truncated, extra={"latency_ms_reported": data.get("latency_ms")})
        if reported is None and self.cfg.require_reported_model:
            return ProviderResult("identity_mismatch", error="server reported no model identity", **base)
        if isinstance(reported, str) and not _model_matches(self.cfg.model, reported):
            return ProviderResult("identity_mismatch", error=f"server reported model {reported!r}, configured "
                                                             f"{self.cfg.model!r}", **base)
        if not isinstance(answer, dict) or answer.get("type", "choice") != "choice":
            return ProviderResult("invalid", error="answer is not a choice answer", **base)
        try:
            response = validate_response([a["id"] for a in request.actions], {
                "choice": answer.get("choice"), "confidence": answer.get("confidence"),
                "probabilities": answer.get("probabilities"), "score_meaning": "typesafe choice confidence"})
        except ValueError as exc:
            return ProviderResult("invalid", error=str(exc)[:500], **base)
        if truncated or _usage_truncated(usage):
            # The model read only part of the state: keep the answer for inspection, never as a comparable result.
            return ProviderResult("truncated", response, error="server truncated the state" if truncated else
                                  "server usage reports fewer state tokens read than given", **base)
        return ProviderResult("ok", response, **base)


def _usage_truncated(usage: dict[str, Any] | None) -> bool:
    if not isinstance(usage, dict):
        return False
    given, used = usage.get("state_tokens"), usage.get("state_tokens_used")
    valid = all(isinstance(v, int) and not isinstance(v, bool) and v >= 0 for v in (given, used))
    return bool(valid and used < given)


def make_provider(cfg: ProviderConfig, transport: Transport | None = None) -> DecisionProvider:
    if cfg.kind == "fake":
        return FakeProvider(cfg)
    return SystemOneProvider(cfg, transport)


def timed(fn: Callable[[], ProviderResult]) -> tuple[ProviderResult, float]:
    started = time.perf_counter()
    result = fn()
    return result, (time.perf_counter() - started) * 1000
