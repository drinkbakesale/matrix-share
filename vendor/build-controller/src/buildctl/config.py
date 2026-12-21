"""Controller configuration. Model identities are configuration; there is no fallback model."""

from __future__ import annotations

import os
import re
import tomllib
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from .util import BuildctlError

DEFAULT_CONFIG_PATH = Path("~/.config/agent-build-controller/config.toml").expanduser()
ROLES = ("architect", "astra_reviewer", "routine_reviewer", "builder", "recovery_director", "recovery_operator")
# Astra designs and gives the escalation review (a different model checks Claude's code and Terra's accepts). Claude,
# which writes every repair, also directs the recovery cycles (user, 2026-10-26). Terra operates scoped micro-repairs.
ASTRA_ROLES = ("architect", "astra_reviewer")
CLAUDE_ROLES = ("builder", "recovery_director")

_TOP_KEYS = {"state_root", "policy_file", "provider_mode", "astra_model", "roles", "codex", "claude",
             "worker", "limits", "fake", "notify", "watch", "resources", "shadow"}
_CODEX_KEYS = {"executable", "extra_args", "forbid_api_key_env"}
_CLAUDE_KEYS = {"executable", "extra_args", "allowed_tools", "permission_mode", "forbid_api_key_env"}
_WORKER_KEYS = {"lease_seconds", "heartbeat_seconds", "idle_max_seconds"}
_LIMIT_KEYS = {"format_retries", "provider_retries", "call_timeout_seconds"}
_RESOURCE_KEYS = {"min_free_bytes", "critical_free_bytes", "min_free_memory_percent", "max_heavy_under_pressure",
                  "max_heavy", "max_concurrent_builds", "max_load_per_cpu"}

DEFAULT_CLAUDE_TOOLS = [
    "Read", "Edit", "Write", "Glob", "Grep",
    "Bash(git status:*)", "Bash(git diff:*)", "Bash(python -m pytest:*)", "Bash(pytest:*)",
    "Bash(python3 -m pytest:*)", "Bash(uv run:*)", "Bash(ls:*)",
]


@dataclass(frozen=True)
class RoleModel:
    role: str
    provider: str
    model: str


@dataclass
class Config:
    path: Path | None
    state_root: Path
    policy_file: Path
    provider_mode: str
    astra_model: str
    routine_reviewer_model: str
    builder_model: str
    recovery_operator_model: str = ""
    codex: dict[str, Any] = field(default_factory=dict)
    claude: dict[str, Any] = field(default_factory=dict)
    worker: dict[str, float] = field(default_factory=dict)
    limits: dict[str, int] = field(default_factory=dict)
    fake_script: Path | None = None
    notify: bool = False
    matrix_url: str = ""  # Matrix server that relays a build's question into the chat that started it; "" = off
    watch: dict[str, Any] = field(default_factory=lambda: {"stall_minutes": 20.0, "pod_dispatch_env": ""})
    resources: dict[str, float] = field(default_factory=dict)  # host thresholds (src/buildctl/resources.py)
    builder_provider: str = "claude"
    shadow: Any = None  # shadow.config.ShadowConfig; absent [shadow] = disabled (docs/SHADOW_DECISIONS.md)

    def role_model(self, role: str) -> RoleModel:
        if role not in ROLES:
            raise BuildctlError(f"unknown role {role}")
        if self.provider_mode == "fake":
            provider = "fake"
        else:
            provider = self.builder_provider if role in CLAUDE_ROLES else "codex"
        model = {
            "architect": self.astra_model,
            "astra_reviewer": self.astra_model,
            "recovery_director": self.builder_model,
            "routine_reviewer": self.routine_reviewer_model,
            "builder": self.builder_model,
            "recovery_operator": self.recovery_operator_model,
        }[role]
        return RoleModel(role, provider, model)

    def models(self) -> dict[str, dict[str, str]]:
        return {role: {"provider": rm.provider, "model": rm.model}
                for role in ROLES for rm in [self.role_model(role)]}

    def readiness_errors(self) -> list[str]:
        """Configuration problems that must stop work. Never auto-filled."""
        errors = []
        if self.builder_provider not in {"claude", "codex"}:
            errors.append("roles.builder.provider must be claude or codex")
        if not self.astra_model:
            errors.append("astra_model is empty: Astra is required for architecture and escalation")
        if not self.routine_reviewer_model:
            errors.append("roles.routine_reviewer.model is empty: choose a cheaper GPT model available "
                          "to your Codex account (the controller does not pick one)")
        if not self.builder_model:
            errors.append("roles.builder.model is empty: choose an explicit model id for the configured builder provider")
        if not self.recovery_operator_model:
            errors.append("roles.recovery_operator.model is empty: the recovery operator (Terra) diagnoses operational "
                          "faults and runs authorized runbooks; there is no fallback model")
        if self.provider_mode == "fake" and (self.fake_script is None or not self.fake_script.exists()):
            errors.append("provider_mode=fake requires fake.script pointing at an existing script file")
        if not self.policy_file.exists():
            errors.append(f"policy_file does not exist: {self.policy_file}")
        return errors

    def require_ready(self) -> None:
        errors = self.readiness_errors()
        if errors:
            raise BuildctlError("configuration is not ready:\n  - " + "\n  - ".join(errors))


def _check_keys(section: str, data: dict, allowed: set[str]) -> None:
    unknown = set(data) - allowed
    if unknown:
        raise BuildctlError(f"unknown configuration keys in [{section}]: {sorted(unknown)}")


def _path(value: str, base: Path | None) -> Path:
    path = Path(os.path.expandvars(value)).expanduser()
    if not path.is_absolute() and base is not None:
        path = base / path
    return path


def config_path(explicit: str | None) -> Path:
    if explicit:
        return Path(explicit).expanduser()
    if os.environ.get("BUILDCTL_CONFIG"):
        return Path(os.environ["BUILDCTL_CONFIG"]).expanduser()
    return DEFAULT_CONFIG_PATH


def load_config(explicit: str | None = None) -> Config:
    path = config_path(explicit)
    if not path.exists():
        raise BuildctlError(
            f"configuration file not found: {path}\n"
            "Copy config/buildctl.example.toml there (or pass --config / set BUILDCTL_CONFIG)."
        )
    with open(path, "rb") as handle:
        data = tomllib.load(handle)
    _check_keys("top level", data, _TOP_KEYS)
    base = path.parent
    roles = data.get("roles", {})
    _check_keys("roles", roles, {"routine_reviewer", "builder", "recovery_operator"})
    for name, section in roles.items():
        _check_keys(f"roles.{name}", section, {"model", "provider"} if name == "builder" else {"model"})
    codex = {"executable": "codex", "extra_args": [], "forbid_api_key_env": True, **data.get("codex", {})}
    claude = {"executable": "claude", "extra_args": [], "allowed_tools": DEFAULT_CLAUDE_TOOLS,
              "permission_mode": "acceptEdits", "forbid_api_key_env": True, **data.get("claude", {})}
    _check_keys("codex", codex, _CODEX_KEYS)
    _check_keys("claude", claude, _CLAUDE_KEYS)
    if claude["permission_mode"] in {"bypassPermissions"}:
        raise BuildctlError("claude.permission_mode=bypassPermissions is not allowed by this controller")
    worker = {"lease_seconds": 60.0, "heartbeat_seconds": 15.0, "idle_max_seconds": 3600.0,
              **data.get("worker", {})}
    _check_keys("worker", worker, _WORKER_KEYS)
    limits = {"format_retries": 1, "provider_retries": 1, "call_timeout_seconds": 5400,
              **data.get("limits", {})}
    _check_keys("limits", limits, _LIMIT_KEYS)
    fake = data.get("fake", {})
    _check_keys("fake", fake, {"script"})
    notify = data.get("notify", {})
    _check_keys("notify", notify, {"enabled", "matrix_url"})
    matrix_url = str(notify.get("matrix_url", "http://127.0.0.1:7778")).rstrip("/")
    if matrix_url and not re.fullmatch(r"http://(127\.0\.0\.1|localhost)(:\d{1,5})?", matrix_url):
        raise BuildctlError(f"notify.matrix_url must be http://127.0.0.1[:port] on this Mac (or \"\" for off), "
                            f"got {matrix_url!r}")
    watch = {"stall_minutes": 20.0, "pod_dispatch_env": "", **data.get("watch", {})}
    _check_keys("watch", watch, {"stall_minutes", "pod_dispatch_env"})
    watch["stall_minutes"] = float(watch["stall_minutes"])
    watch["pod_dispatch_env"] = str(_path(watch["pod_dispatch_env"], base)) if watch["pod_dispatch_env"] else ""
    resources = dict(data.get("resources", {}))
    _check_keys("resources", resources, _RESOURCE_KEYS)
    for key, value in resources.items():
        if not isinstance(value, (int, float)) or isinstance(value, bool) or value < 0:
            raise BuildctlError(f"resources.{key} must be a non-negative number, got {value!r}")
    from .shadow.config import parse_shadow

    shadow = parse_shadow(data.get("shadow"))
    mode = data.get("provider_mode", "live")
    if mode not in {"live", "fake"}:
        raise BuildctlError(f"provider_mode must be live or fake, got {mode!r}")
    builder_provider = roles.get("builder", {}).get("provider", "claude")
    if builder_provider not in ("codex", "claude"):
        raise BuildctlError("roles.builder.provider must be codex or claude")
    return Config(
        builder_provider=builder_provider,
        path=path,
        state_root=_path(data.get("state_root", "~/.local/state/agent-build-controller"), base),
        policy_file=_path(data.get("policy_file", str(base / "policy.json")), base),
        provider_mode=mode,
        astra_model=str(data.get("astra_model", "")),
        routine_reviewer_model=str(roles.get("routine_reviewer", {}).get("model", "")),
        builder_model=str(roles.get("builder", {}).get("model", "")),
        recovery_operator_model=str(roles.get("recovery_operator", {}).get("model", "")),
        codex=codex,
        claude=claude,
        worker=worker,
        limits=limits,
        fake_script=_path(fake["script"], base) if fake.get("script") else None,
        notify=bool(notify.get("enabled", False)),
        matrix_url=matrix_url,
        watch=watch,
        resources=resources,
        shadow=shadow,
    )
