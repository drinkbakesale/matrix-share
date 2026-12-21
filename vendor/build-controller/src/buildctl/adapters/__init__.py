"""Agent adapters. The controller never substitutes one provider or model for another."""

from __future__ import annotations

from ..config import Config
from ..util import BuildctlError
from .base import AgentAdapter, AgentRequest, AgentResult


def make_adapter(provider: str, config: Config) -> AgentAdapter:
    if provider == "codex":
        from .codex import CodexAdapter
        return CodexAdapter(config.codex)
    if provider == "claude":
        from .claude import ClaudeAdapter
        return ClaudeAdapter(config.claude)
    if provider == "fake":
        from .fake import FakeAdapter
        if config.fake_script is None:
            raise BuildctlError("fake provider requires fake.script")
        return FakeAdapter(config.fake_script)
    raise BuildctlError(f"unknown provider {provider!r}")


__all__ = ["AgentAdapter", "AgentRequest", "AgentResult", "make_adapter"]
