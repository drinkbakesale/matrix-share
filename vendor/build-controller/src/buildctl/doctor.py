"""`doctor`: static capability checks. `doctor --live-smoke`: explicit, bounded real model calls."""

from __future__ import annotations

import json
import os
import secrets
import shutil
import sqlite3
import subprocess
import sys
import time
import uuid
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from .adapters import AgentRequest, make_adapter
from .config import Config, load_config
from .policy import load_policy
from .prompts import TEMPLATES, prompt_fingerprint
from .store import Store
from .util import BuildctlError, atomic_write_json, utc_now

CODEX_EXEC_FLAGS = ["--json", "--output-schema", "--model", "--sandbox", "--cd", "--output-last-message",
                    "--skip-git-repo-check", "--config"]
CLAUDE_FLAGS = ["--print", "--output-format", "--json-schema", "--session-id", "--resume", "--model",
                "--permission-mode", "--allowedTools", "--permission-prompts", "--add-dir"]


@dataclass
class Check:
    name: str
    status: str  # PASS | FAIL | WARN | INFO
    detail: str


def _run(argv: list[str], timeout: float = 60) -> tuple[int, str]:
    try:
        proc = subprocess.run(argv, capture_output=True, text=True, timeout=timeout)
        return proc.returncode, proc.stdout + proc.stderr
    except (OSError, subprocess.TimeoutExpired) as exc:
        return -1, f"{type(exc).__name__}: {exc}"


def _codex_checks(config: Config) -> list[Check]:
    checks = []
    exe = shutil.which(config.codex["executable"])
    if exe is None:
        return [Check("codex executable", "FAIL", f"{config.codex['executable']} not found on PATH")]
    checks.append(Check("codex version", "INFO", _run([exe, "--version"])[1].strip()))
    _, help_text = _run([exe, "exec", "--help"])
    missing = [f for f in CODEX_EXEC_FLAGS if f not in help_text]
    checks.append(Check("codex exec flags", "FAIL" if missing else "PASS", f"missing {missing}" if missing else
                        "json events, output schema, model, sandbox, cd, last message"))
    rc, login = _run([exe, "login", "status"])
    first = (login.strip().splitlines() or [""])[0][:120]
    checks.append(Check("codex authentication", "PASS" if rc == 0 and "logged in" in login.lower() else "FAIL", first))
    if os.environ.get("CODEX_API_KEY"):
        checks.append(Check("codex billing path", "FAIL" if config.codex["forbid_api_key_env"] else "WARN",
                            "CODEX_API_KEY is set; the adapter refuses to launch while forbid_api_key_env=true"))
    if os.environ.get("OPENAI_API_KEY"):
        checks.append(Check("codex billing path", "INFO", "OPENAI_API_KEY present in environment; `codex login "
                            "status` above reports the authentication Codex uses"))
    cache = Path("~/.codex/models_cache.json").expanduser()
    if cache.is_file():
        try:
            slugs = {m.get("slug") for m in json.loads(cache.read_text()).get("models", [])}
            for label, binding in config.models().items():
                if binding["provider"] != "codex":
                    continue
                model = binding["model"]
                if model:
                    listed = model in slugs
                    checks.append(Check(f"codex model list: {label}", "INFO" if listed else "WARN",
                                        f"{model} {'listed' if listed else 'NOT listed'} in local models cache "
                                        "(a listing is not proof of access; use --live-smoke)"))
        except ValueError:
            checks.append(Check("codex model list", "WARN", "models cache unreadable"))
    if config.routine_reviewer_model and config.routine_reviewer_model == config.astra_model:
        checks.append(Check("routine reviewer", "WARN", "routine reviewer model equals Astra; no cost reduction"))
    return checks


def _claude_checks(config: Config) -> list[Check]:
    exe = shutil.which(config.claude["executable"])
    if exe is None:
        return [Check("claude executable", "FAIL", f"{config.claude['executable']} not found on PATH")]
    checks = [Check("claude version", "INFO", _run([exe, "--version"])[1].strip())]
    _, help_text = _run([exe, "--help"])
    missing = [f for f in CLAUDE_FLAGS if f not in help_text]
    checks.append(Check("claude print-mode flags", "FAIL" if missing else "PASS",
                        f"missing {missing}" if missing else "print, stream-json, json-schema, explicit sessions"))
    rc, status = _run([exe, "auth", "status"])
    try:
        data = json.loads(status)
        detail = f"loggedIn={data.get('loggedIn')} authMethod={data.get('authMethod')}"
        if not data.get("loggedIn") and os.environ.get("CODEX_SANDBOX"):
            detail += (f" (observed inside a Codex sandbox, CODEX_SANDBOX={os.environ['CODEX_SANDBOX']}, which hides "
                       "the keychain login; the launchd worker is not sandboxed: rerun doctor outside the sandbox)")
        checks.append(Check("claude authentication", "PASS" if data.get("loggedIn") else "FAIL", detail))
    except ValueError:
        checks.append(Check("claude authentication", "FAIL" if rc else "WARN", "auth status output not JSON"))
    if os.environ.get("ANTHROPIC_API_KEY"):
        checks.append(Check("claude billing path", "FAIL" if config.claude["forbid_api_key_env"] else "WARN",
                            "ANTHROPIC_API_KEY is set; the adapter refuses to launch while forbid_api_key_env=true"))
    return checks


def static_checks(config_path: str | None) -> tuple[list[Check], Config | None]:
    checks = [Check("python", "PASS" if sys.version_info >= (3, 11) else "FAIL", sys.version.split()[0])]
    rc, out = _run(["git", "--version"])
    checks.append(Check("git", "PASS" if rc == 0 else "FAIL", out.strip()))
    _, out = _run(["git", "worktree", "-h"])
    checks.append(Check("git worktree", "PASS" if "add" in out else "FAIL", "worktree add available"))
    checks.append(Check("sqlite", "PASS", sqlite3.sqlite_version))
    try:
        config = load_config(config_path)
    except BuildctlError as exc:
        checks.append(Check("config", "FAIL", str(exc)))
        return checks, None
    checks.append(Check("config", "PASS", str(config.path)))
    checks += [Check("config readiness", "FAIL", e) for e in config.readiness_errors()]
    try:
        policy = load_policy(config.policy_file)
        checks.append(Check("policy", "PASS", f"{config.policy_file} version {policy['policy_version']} {policy.hash}"))
        checks.append(Check("routine auto-accept", "INFO", f"routine_auto_accept={policy['routine_auto_accept']} "
                            f"audit_rate={policy['audit']['rate_percent']}%"))
        if "CHANGE-ME" in policy["audit"]["salt"]:
            checks.append(Check("audit salt", "WARN", "policy audit.salt still has the template value"))
    except BuildctlError as exc:
        checks.append(Check("policy", "FAIL", str(exc)))
    try:
        config.state_root.mkdir(parents=True, exist_ok=True)
        probe = config.state_root / f".doctor-{uuid.uuid4().hex}"
        probe.write_text("ok")
        probe.unlink()
        checks.append(Check("state root", "PASS", f"{config.state_root} writable (outside target repositories)"))
        store = Store(config.state_root / "controller.sqlite")
        certs = store.query("SELECT cert_id, reviewer_model, status FROM reviewer_certifications")
        checks.append(Check("reviewer certifications", "INFO", json.dumps(certs) if certs else
                            "none: routine approvals are shadow-reviewed by Astra"))
    except OSError as exc:
        checks.append(Check("state root", "FAIL", str(exc)))
    checks.append(Check("roles", "INFO", json.dumps(config.models())))
    checks.append(Check("prompt fingerprints", "INFO", json.dumps({r: prompt_fingerprint(r) for r in TEMPLATES})))
    if config.provider_mode == "fake":
        checks.append(Check("providers", "WARN", "provider_mode=fake: scripted adapters; no model access exercised"))
    else:
        providers = {binding["provider"] for binding in config.models().values()}
        if "codex" in providers:
            checks += _codex_checks(config)
        if "claude" in providers:
            checks += _claude_checks(config)
    checks.append(Check("model access", "INFO", "static checks do not prove model access or identity; run "
                                                "`buildctl doctor --live-smoke` (small real model calls)"))
    return checks, config


def _smoke_call(config: Config, role: str, profile: str, work: Path, label: str, prompt: str,
                resume: str | None) -> tuple[Any, float]:
    bound = config.role_model(role)
    attempt = work / label
    attempt.mkdir(parents=True)
    (attempt / "prompt.txt").write_text(prompt)
    req = AgentRequest(call_id=f"smoke-{role}-{label}", role=role, provider=bound.provider, model=bound.model,
                       profile=profile, cwd=work, attempt_dir=attempt, prompt_path=attempt / "prompt.txt",
                       schema_name="smoke", deadline_ts=time.time() + 300, resume_session_id=resume,
                       new_session_id=None if resume else str(uuid.uuid4()),
                       writable_dirs=[work] if profile == "astra_review" else [])
    started = time.time()
    return make_adapter(bound.provider, config).run(req, lambda *_: None, None), time.time() - started


def live_smoke(config: Config) -> dict[str, Any]:
    config.require_ready()
    if config.provider_mode == "fake":
        raise BuildctlError("live smoke requires provider_mode=live")
    root = config.state_root / "smoke" / time.strftime("%Y%m%dT%H%M%S")
    results: dict[str, Any] = {"started_at": utc_now(), "roles": {}}
    for role, profile in (("architect", "astra_review"), ("routine_reviewer", "routine_review"),
                          ("builder", "builder"), ("recovery_director", "recovery_direction"),
                          ("recovery_operator", "recovery_operator")):
        bound = config.role_model(role)
        work = root / role
        work.mkdir(parents=True)
        nonce = secrets.token_hex(6)
        first, t1 = _smoke_call(config, role, profile, work, "turn1",
                                "Connectivity check. Do not run commands, read files or use tools. Respond with "
                                f'ok=true and nonce="{nonce}".', None)
        entry: dict[str, Any] = {
            "provider": bound.provider, "requested_model": bound.model,
            "turn1": {**first.as_dict(), "seconds": round(t1, 1)},
            "structured_output_ok": bool(first.status == "ok" and isinstance(first.parsed, dict)
                                         and first.parsed.get("nonce") == nonce),
            "reported_model": first.reported_model,
            "identity_verification": first.reported_model or f"not observed: {first.identity_note}",
        }
        if bound.provider == "codex":
            entry["session_binding_ok"] = None  # not applicable: Codex calls are always fresh sessions
        elif first.status == "ok" and first.session_id:
            second, t2 = _smoke_call(config, role, profile, work, "turn2",
                                     "Session binding check. Do not run commands or use tools. Respond with ok=true "
                                     "and nonce equal to the exact nonce you returned in your previous turn.",
                                     first.session_id)
            entry["turn2"] = {**second.as_dict(), "seconds": round(t2, 1)}
            entry["session_binding_ok"] = bool(second.status == "ok" and isinstance(second.parsed, dict)
                                               and second.parsed.get("nonce") == nonce
                                               and second.session_id == first.session_id)
        else:
            entry["session_binding_ok"] = False
        results["roles"][role] = entry
    results["all_passed"] = all(e["structured_output_ok"] and e["session_binding_ok"] is not False
                                for e in results["roles"].values())
    results["summary"] = {role: {"model": e["requested_model"], "structured_output_ok": e["structured_output_ok"],
                                 "session_binding_ok": e["session_binding_ok"],
                                 "identity": e["identity_verification"],
                                 "error": e["turn1"].get("error_detail", "")[:300]}
                          for role, e in results["roles"].items()}
    results["note"] = ("architect and astra_reviewer share astra_model; the architect entry verifies Astra access. "
                       "Usage figures are provider reports, not bills.")
    path = root / "smoke_results.json"
    atomic_write_json(path, results)
    results["path"] = str(path)
    return results
