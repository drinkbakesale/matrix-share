"""Explicit, local-only handover of Project Ruth tasks to the installed Codex runner.

This is intentionally not ``decisions.resume``.  Cancellation is terminal for the
normal controller and a migration is an auditable exception with a frozen preview.
The small public surface is useful both to the CLI and fixture-only acceptance
tests; callers may replace :data:`RUTH_REPO`, but the CLI has no scope option.
"""
from __future__ import annotations

import json
import os
import shutil
import hashlib
import time
from pathlib import Path
from typing import Any

from .release import identity
from .store import ACTIVE_STATES, add_event, cas_update
from .util import BuildctlError, new_id, sha256_json, utc_now
from .workspace import create_worktree, git, head, resolve_repo, status_entries
from .procutil import owned_process_alive, process_start_time

RUTH_REPO = Path.home() / "Projects" / "project-ruth"
PREDECESSOR = "t-20261130-43c0da47"
MAX_TASKS, MAX_ENTRIES, MAX_BYTES = 10_000, 100_000, 256 * 1024 * 1024
GPT = {"provider": "codex", "model": "gpt-5.6-terra"}
HANDOVER_NOTE = """GPT-only Ruth handover. No browser, board or Zapier integration is available; local receipts/status are the fallback. No send, payment, or Zapier-editor authority is inherited. For Cloudflare work, account separately for AI tokens and Worker/KV per-key reads, writes, lists, storage and CPU. Use bounded pagination and retries, failure cooldowns, revision-aware shared-cache invalidation, deduplication, daily budgets with submission headroom and early alerts; cache hits must not write. Preserve pending work, fail closed when data is unavailable, inventory shared consumers and expected per-run/day usage, test operation counts locally, and use only bounded live verification. Never benchmark by production scans or raise quotas/plans."""


def _owner_token() -> str:
    """A process-fenced capture owner, rather than a merely advisory row."""
    try:
        started = process_start_time(os.getpid()) or "pid-alive"
    except OSError:  # restricted offline test sandboxes may forbid `ps`
        started = "pid-alive"
    return f"{os.getpid()}|{started}|{new_id('migration-owner')}"


def _owner_alive(token: str | None) -> bool:
    if not token:
        return False
    try:
        pid, started, _ = token.split("|", 2)
        if started == "pid-alive":
            os.kill(int(pid), 0)
            return True
        return started != "unknown" and owned_process_alive(int(pid), started)
    except (TypeError, ValueError, ProcessLookupError, PermissionError):
        return False


def _canonical() -> Path:
    return resolve_repo(RUTH_REPO)


def _body_hash(body: dict[str, Any]) -> str:
    return sha256_json(body)


def _receipt(ctrl: Any, receipt_id: str) -> dict[str, Any]:
    row = ctrl.store.one("SELECT * FROM gpt_migration_receipts WHERE receipt_id=?", (receipt_id,))
    if not row:
        raise BuildctlError("receipt_invalid: unknown receipt")
    body = json.loads(row["body_json"])
    if row["body_hash"] != _body_hash(body):
        raise BuildctlError("receipt_invalid: stored receipt hash mismatch")
    if Path(row["repository"]).resolve() != _canonical():
        raise BuildctlError("receipt_invalid: foreign repository")
    return body


def _cancel_origin(ctrl: Any, task: dict[str, Any]) -> str | None:
    events = ctrl.store.events(task["task_id"])
    cancelled = [e for e in events if e["type"] == "task_cancelled"]
    if len(cancelled) != 1:
        return None
    previous = cancelled[0]["payload"].get("previous")
    return previous if isinstance(previous, str) else None


def _source_fingerprint(task: dict[str, Any]) -> dict[str, Any] | None:
    value = task.get("worktree_path")
    if not value:
        return None
    path = Path(value)
    if not path.is_dir():
        return {"missing": str(path)}


    try:
        entries = status_entries(path, ignored=True)
        files: list[dict[str, Any]] = []
        # `status` alone is not a snapshot: changing bytes in an already-dirty
        # file leaves porcelain unchanged.  Hash every regular source byte and
        # record the index separately, without touching either.
        for root, dirs, names in os.walk(path, followlinks=False):
            dirs[:] = [d for d in dirs if d != ".git"]
            for name in sorted(names):
                if root == str(path) and name == ".git":
                    # Linked worktrees have a .git *file*, not a directory.
                    # It is controller metadata, not owner source content.
                    continue
                p = Path(root) / name
                rel = p.relative_to(path).as_posix()
                st = p.lstat()
                if p.is_symlink():
                    files.append({"path": rel, "kind": "symlink", "target": os.readlink(p), "mode": st.st_mode & 0o777})
                elif p.is_file():
                    digest = hashlib.sha256(p.read_bytes()).hexdigest()
                    files.append({"path": rel, "kind": "file", "sha256": digest, "size": st.st_size,
                                  "mode": st.st_mode & 0o777})
                else:
                    files.append({"path": rel, "kind": "unsupported"})
        index = git(["diff", "--cached", "--binary"], path).decode("utf-8", "surrogateescape")
        return {"path": str(path.resolve()), "head": head(path),
                "status": [{"code": e.code, "path": e.path, "orig": e.orig_path} for e in entries],
                "files": files, "index_sha256": hashlib.sha256(index.encode("utf-8", "surrogateescape")).hexdigest()}
    except BuildctlError:
        return {"missing": str(path)}


def _source_context(source: dict[str, Any] | None) -> dict[str, Any]:
    """Record (rather than reinterpret) the source's Ruth instructions.

    Only small, named reconciliation files are attached.  This intentionally
    avoids recursively copying arbitrary ignored material such as credentials.
    """
    if not source or not source.get("path"):
        return {}
    root = Path(source["path"])
    out: dict[str, Any] = {}
    for name in ("CLAUDE.md", "RECONCILIATION.md", ".agents/reconciliation.md"):
        candidate = root / name
        if candidate.is_file() and not candidate.is_symlink() and candidate.stat().st_size <= 256 * 1024:
            raw = candidate.read_bytes()
            out[name] = {"sha256": hashlib.sha256(raw).hexdigest(), "text": raw.decode("utf-8", "replace")}
    return out


def _decision(task: dict[str, Any]) -> tuple[str, str] | None:
    if task.get("pending_decision_id") or task.get("blocked_reason") == "missing_user_decision":
        return "user_decision", task.get("blocked_detail") or "pending owner decision"
    if task["state"] in {"BLOCKED", "NEEDS_USER", "WAITING_DEPENDENCY", "RECOVERING"}:
        return "user_decision", task.get("blocked_detail") or task["state"].lower()
    return None


def _eligibility(ctrl: Any, task: dict[str, Any]) -> tuple[str, str, str | None]:
    if task["task_id"] == PREDECESSOR:
        return "unchanged", "predecessor_excluded", None
    if task["state"] == "ACCEPTED":
        return "unchanged", "accepted_excluded", None
    if _decision(task):
        code, detail = _decision(task)  # type: ignore[misc]
        return "deferred", code, None
    if ctrl.store.one("SELECT 1 FROM worker_leases WHERE task_id=?", (task["task_id"],)):
        return "deferred", "owner_lease", None
    # Historical dead calls are evidence, not an eternal block.  A started call
    # is unsafe only while its recorded process identity is alive or unknown.
    calls = ctrl.store.query("SELECT * FROM calls WHERE task_id=? AND status='started'", (task["task_id"],))
    if any(not c.get("proc_start") or owned_process_alive(c.get("pid"), c.get("proc_start")) for c in calls):
        return "deferred", "in_flight", None
    if (task.get("ctx", {}).get("parallel")
            or ctrl.store.one("SELECT 1 FROM external_jobs WHERE task_id=? AND status NOT IN ('finished','failed','cancelled')", (task["task_id"],))
            or ctrl.store.one("SELECT 1 FROM verifications WHERE task_id=? AND status='running'", (task["task_id"],))):
        return "deferred", "in_flight", None
    # Migration may not quietly replace certification/architecture authority.  A
    # fixture's fake bindings are allowed solely for the offline seam.
    for role in ("architect", "routine_reviewer", "astra_reviewer"):
        binding = task.get("models", {}).get(role, {})
        if binding.get("provider") not in {"codex", "fake"}:
            return "deferred", "unsupported_binding", None
    state = task["state"]
    if state == "CANCELLED":
        origin = _cancel_origin(ctrl, task)
        if origin is None:
            return "deferred", "ambiguous_cancellation", None
        state = origin
    if state not in {"QUEUED", "PLANNING", "CONTRACT_READY", "BUILDING", "VERIFYING", "REVIEWING", "ASTRA_REVIEWING"}:
        return "deferred", "unsupported_stage", None
    if state in {"VERIFYING", "REVIEWING", "ASTRA_REVIEWING"}:
        if not task.get("candidate_commit"):
            return "deferred", "missing_source", None
        state = "VERIFYING"
    if state == "BUILDING" and (not task.get("worktree_path") or not Path(task["worktree_path"]).is_dir()):
        return "deferred", "missing_source", None
    if state == "BUILDING" and task.get("builder") == "session":
        issued = ctrl.store.one("SELECT 1 FROM events WHERE task_id=? AND type='build_packet_issued'", (task["task_id"],))
        if issued:
            return "deferred", "ambiguous_owner", None
    if task.get("ctx", {}).get("budget_exhausted") or task.get("blocked_reason") in {"budget_exhausted", "repair_limit"}:
        return "deferred", "budget_boundary", None
    # A task is already GPT only if every migration-owned role is actually the
    # required binding.  Treating a Codex builder with a Claude recovery role as
    # unchanged would strand a later recovery on Claude.
    if (all(task.get("models", {}).get(role) == GPT for role in
            ("builder", "recovery_director", "recovery_operator"))
            and task["state"] != "CANCELLED"):
        return "unchanged", "already_gpt", state
    return "eligible", "safe_quiescent", state


def preview(ctrl: Any, task_ids: tuple[str, ...] = ()) -> dict[str, Any]:
    repo = _canonical()
    # Stored task paths predate canonical-path enforcement.  Resolve each SQLite
    # row (not a checkout scan) so a harmless alias of Ruth is included while a
    # lexical sibling such as ``project-ruth-copy`` never is.
    rows = [r for r in ctrl.store.query("SELECT * FROM tasks WHERE state != 'ACCEPTED' AND task_id != ? ORDER BY task_id", (PREDECESSOR,))
            if Path(r["repo_path"]).resolve() == repo]
    if task_ids:
        selected = set(task_ids)
        rows = [r for r in rows if r["task_id"] in selected]
        if {r["task_id"] for r in rows} != selected:
            raise BuildctlError("scope_invalid: selected tasks must be unfinished canonical Ruth tasks")
        if any(r["state"] != "CANCELLED" for r in rows):
            raise BuildctlError("scope_invalid: explicit selection requires CANCELLED tasks")
    if len(rows) > MAX_TASKS:
        raise BuildctlError("resource_limit: Ruth cohort exceeds 10000 tasks")
    tasks = []
    for raw in rows:
        task = ctrl.store.task(raw["task_id"])
        assert task is not None
        eligibility, reason, proposed = _eligibility(ctrl, task)
        tasks.append({"task_id": task["task_id"], "state": task["state"], "version": task["version"],
                      "eligibility": eligibility, "reason_code": reason, "reason_detail": reason,
                      "proposed_state": proposed, "proposed_bindings": {r: GPT for r in
                          ("builder", "recovery_director", "recovery_operator")} if eligibility == "eligible" else {},
                      "decision_references": [task["pending_decision_id"]] if task.get("pending_decision_id") else [],
                      "source": _source_fingerprint(task), "candidate": task.get("candidate_commit"),
                      "base": task["base_commit"], "ownership": task.get("builder"),
                      "fingerprint": sha256_json({"version": task["version"], "source": _source_fingerprint(task),
                                                   "models": task["models"], "state": task["state"]})})
    body = {"receipt_id": new_id("gpt-preview"), "repository": str(repo), "profile": "codex/gpt-5.6-terra",
            "release": identity()["release_id"], "limits": {"tasks": MAX_TASKS, "entries": MAX_ENTRIES, "bytes": MAX_BYTES},
            "tasks": tasks, "created_at": utc_now()}
    with ctrl.store.tx() as conn:
        conn.execute("INSERT INTO gpt_migration_receipts VALUES (?,?,?,?,?,?,?,?)",
                     (body["receipt_id"], "preview", str(repo), body["release"], json.dumps(body, sort_keys=True),
                      _body_hash(body), None, body["created_at"]))
    return body


def _copy_source(ctrl: Any, task: dict[str, Any], preview_row: dict[str, Any]) -> tuple[Path | None, dict[str, Any] | None, str | None]:
    source = preview_row.get("source")
    if not source:
        return None, None, None
    current = _source_fingerprint(task)
    if current != source:
        return None, None, "stale_source"
    src = Path(source["path"])
    files = source.get("files", [])
    if len(files) > MAX_ENTRIES:
        return None, None, "resource_limit"
    size = sum(int(x.get("size", 0)) for x in files)
    if size > MAX_BYTES:
        return None, None, "resource_limit"
    for item in files:
        if item.get("kind") == "unsupported": return None, None, "integrity_failure"
        if item.get("kind") == "symlink" and (os.path.isabs(item["target"]) or ".." in Path(item["target"]).parts):
            return None, None, "integrity_failure"
    # Ignored files are normally copied losslessly with the handover.  Do not
    # turn an ignored secret into a new controller-owned copy; the operator can
    # explicitly reconcile that source instead.  The inventory remains in the
    # immutable preview so this is an honest, actionable deferral.
    ignored = {e.path for e in status_entries(src, ignored=True) if e.code == "!!"}
    sensitive = {".env", ".pem", ".key", "credentials", "secret", "token"}
    if any(rel in ignored and any(word in Path(rel).name.lower() for word in sensitive) for rel in ignored):
        return None, None, "missing_source: ignored credential requires explicit handover"
    # Never reuse a directory merely because its name exists: a crash can leave
    # one behind.  It is safe to leave a controller-owned orphan for audit.
    dest = ctrl.config.state_root / "migration-worktrees" / task["task_id"] / new_id("capture")
    branch = f"gpt-migrate-{task['task_id'][-12:]}"
    try:
        create_worktree(Path(task["repo_path"]), task["base_commit"], branch, dest)
        # Remove the base tree first.  This reproduces source deletions instead
        # of accidentally restoring them from base_commit.
        for item in list(dest.iterdir()):
            if item.name == ".git": continue
            if item.is_dir() and not item.is_symlink(): shutil.rmtree(item)
            else: item.unlink()
        for item in src.iterdir():
            if item.name == ".git":
                continue
            target = dest / item.name
            if target.exists() or target.is_symlink():
                if target.is_dir() and not target.is_symlink(): shutil.rmtree(target)
                else: target.unlink()
            if item.is_symlink(): target.symlink_to(os.readlink(item))
            elif item.is_dir(): shutil.copytree(item, target, symlinks=True)
            else: shutil.copy2(item, target, follow_symlinks=False)
    except (OSError, BuildctlError) as exc:
        return None, None, f"capture_failed:{exc}"[:400]
    copied = _source_fingerprint({"worktree_path": str(dest)})
    if not copied or copied.get("files") != source.get("files"):
        return None, None, "integrity_failure"
    # Keep the distinct staged representation as a forensic attachment.  It is
    # not applied to the destination index, which deliberately has a clean,
    # executable handover index.
    forensic = ctrl.config.state_root / "migration-captures" / task["task_id"] / f"{preview_row['fingerprint'][-16:]}.index.patch"
    forensic.parent.mkdir(parents=True, exist_ok=True)
    forensic.write_bytes(git(["diff", "--cached", "--binary"], src))
    return dest, {"entries": len(files), "bytes": size, "source_head": source["head"],
                  "destination_head": copied["head"], "manifest": files,
                  "manifest_hash": sha256_json(files), "forensic_index": str(forensic)}, None


def apply(ctrl: Any, preview_id: str) -> dict[str, Any]:
    plan = _receipt(ctrl, preview_id)
    if plan.get("receipt_id") != preview_id or plan.get("repository") != str(_canonical()):
        raise BuildctlError("receipt_invalid: preview identity mismatch")
    existing = ctrl.store.one("SELECT body_json FROM gpt_migration_receipts WHERE kind='application' AND preview_id=?", (preview_id,))
    if existing:
        return json.loads(existing["body_json"])
    recorded = {r["task_id"]: json.loads(r["body_json"]) for r in ctrl.store.query(
        "SELECT task_id, body_json FROM gpt_migration_results WHERE preview_id=?", (preview_id,))}
    out = []

    def persist(item: dict[str, Any], conn: Any | None = None) -> dict[str, Any]:
        """One immutable row per preview task.  The applied row is written in
        the same transaction as its task transition; deferrals have no task
        mutation and receive their own immediate transaction."""
        prior = recorded.get(item["task_id"])
        if prior is not None:
            return prior
        if conn is None:
            with ctrl.store.tx() as own:
                own.execute("INSERT OR IGNORE INTO gpt_migration_results VALUES (?,?,?,?,?)", (preview_id, item["task_id"],
                            json.dumps(item, sort_keys=True), _body_hash(item), utc_now()))
        else:
            conn.execute("INSERT OR IGNORE INTO gpt_migration_results VALUES (?,?,?,?,?)", (preview_id, item["task_id"],
                         json.dumps(item, sort_keys=True), _body_hash(item), utc_now()))
        recorded[item["task_id"]] = item
        return item

    for row in plan["tasks"]:
        # A different apply process may have committed while this process was
        # preparing an earlier task.  The journal, not our initial snapshot,
        # is authoritative.
        durable = ctrl.store.one("SELECT body_json FROM gpt_migration_results WHERE preview_id=? AND task_id=?",
                                 (preview_id, row["task_id"]))
        if durable:
            item = json.loads(durable["body_json"])
            recorded[row["task_id"]] = item
            out.append(item)
            continue
        if row["task_id"] in recorded:
            out.append(recorded[row["task_id"]]); continue
        task = ctrl.store.task(row["task_id"])
        if not task or row["eligibility"] != "eligible":
            out.append(persist({"task_id": row["task_id"], "outcome": "unchanged" if row["eligibility"] == "unchanged" else "deferred",
                                "reason_code": row["reason_code"], "reason_detail": row["reason_detail"]})); continue
        eligible, reason, state = _eligibility(ctrl, task)
        if eligible != "eligible" or task["version"] != row["version"] or _source_fingerprint(task) != row["source"]:
            code = "stale_task" if task["version"] != row["version"] else ("stale_source" if _source_fingerprint(task) != row["source"] else reason)
            out.append(persist({"task_id": task["task_id"], "outcome": "deferred", "reason_code": code,
                                "reason_detail": reason})); continue
        # Fence worker dispatch before reading/copying the source.  Exactly one
        # living process owns a reservation; a contender only observes the
        # owner's immutable result.  A dead owner is safely taken over on a
        # public replay (the lock never implies that capture was committed).
        owner = _owner_token()
        claimed = False
        completed_while_waiting = False
        with ctrl.store.tx() as conn:
            # A prior owner can finish between the optimistic lookup above and
            # reservation.  The result is authoritative; never acquire a new
            # reservation and publish a competing stale row after that point.
            if conn.execute("SELECT 1 FROM gpt_migration_results WHERE preview_id=? AND task_id=?",
                            (preview_id, task["task_id"])).fetchone():
                completed_while_waiting = True
            elif conn.execute("SELECT 1 FROM worker_leases WHERE task_id=?", (task["task_id"],)).fetchone():
                out.append(persist({"task_id": task["task_id"], "outcome": "deferred", "reason_code": "owner_lease", "reason_detail": "lease appeared",}, conn)); continue
            if completed_while_waiting:
                pass
            else:
                lock = conn.execute("SELECT owner_token FROM gpt_migration_locks WHERE preview_id=? AND task_id=?",
                                (preview_id, task["task_id"])).fetchone()
                if lock is None:
                    conn.execute("INSERT INTO gpt_migration_locks(preview_id,task_id,generation,created_at,owner_token) VALUES (?,?,?,?,?)",
                             (preview_id, task["task_id"], row["fingerprint"], utc_now(), owner))
                    claimed = True
                elif not _owner_alive(lock.get("owner_token")):
                    conn.execute("UPDATE gpt_migration_locks SET owner_token=?, created_at=? WHERE preview_id=? AND task_id=?",
                             (owner, utc_now(), preview_id, task["task_id"]))
                    claimed = True
        if completed_while_waiting:
            durable = ctrl.store.one("SELECT body_json FROM gpt_migration_results WHERE preview_id=? AND task_id=?",
                                     (preview_id, task["task_id"]))
            assert durable is not None
            item = json.loads(durable["body_json"])
            recorded[task["task_id"]] = item
            out.append(item)
            continue
        if not claimed:
            # Do not publish a competing stale/deferred result.  The owner is
            # bounded by local capture limits; wait briefly for its atomic row.
            for _ in range(200):
                durable = ctrl.store.one("SELECT body_json FROM gpt_migration_results WHERE preview_id=? AND task_id=?",
                                         (preview_id, task["task_id"]))
                if durable:
                    item = json.loads(durable["body_json"])
                    recorded[task["task_id"]] = item
                    out.append(item)
                    break
                time.sleep(0.01)
            else:
                # Never freeze a partial application whose row was authored by
                # another process.  Results already journaled above are safe;
                # the caller retries after this bounded local wait.
                raise BuildctlError("migration in progress; retry the same preview")
            continue
        # A normal Python exception is not a process crash.  Release our
        # reservation before propagating it so public replay is sufficient for
        # failure-injection and operator recovery; a genuine process death is
        # still fenced by the owner identity above.
        try:
            dest, capture, failure = _copy_source(ctrl, task, row)
        except BaseException:
            with ctrl.store.tx() as conn:
                conn.execute("DELETE FROM gpt_migration_locks WHERE preview_id=? AND task_id=? AND owner_token=?",
                             (preview_id, task["task_id"], owner))
            raise
        if failure:
            item = persist({"task_id": task["task_id"], "outcome": "deferred", "reason_code": failure.split(":",1)[0], "reason_detail": failure})
            with ctrl.store.tx() as conn:
                conn.execute("DELETE FROM gpt_migration_locks WHERE preview_id=? AND task_id=?", (preview_id, task["task_id"]))
            out.append(item); continue
        models = dict(task["models"])
        models.update({role: dict(GPT) for role in ("builder", "recovery_director", "recovery_operator")})
        newctx = dict(task["ctx"]); newctx.update({"session_builder": "worker", "gpt_migration": {"preview_id": preview_id,
            "generation": row["fingerprint"], "handover_note": HANDOVER_NOTE, "capture": capture,
            "source_context": _source_context(row.get("source"))}})
        with ctrl.store.tx() as conn:
            # Re-read every mutable guard inside the one writer transaction.
            now = ctrl.store.task(task["task_id"])
            fresh = _eligibility(ctrl, now) if now else ("deferred", "stale_task", None)
            if (not now or now["version"] != task["version"] or _source_fingerprint(now) != row["source"]
                    or conn.execute("SELECT 1 FROM worker_leases WHERE task_id=?", (task["task_id"],)).fetchone()):
                code = "stale_source" if now and _source_fingerprint(now) != row["source"] else "stale_task"
                out.append(persist({"task_id": task["task_id"], "outcome": "deferred", "reason_code": code, "reason_detail": "changed during apply"}, conn)); conn.execute("DELETE FROM gpt_migration_locks WHERE preview_id=? AND task_id=?", (preview_id, task["task_id"])); continue
            if fresh[0] != "eligible":
                out.append(persist({"task_id": task["task_id"], "outcome": "deferred", "reason_code": fresh[1],
                                    "reason_detail": "eligibility changed during apply"}, conn))
                conn.execute("DELETE FROM gpt_migration_locks WHERE preview_id=? AND task_id=?", (preview_id, task["task_id"]))
                continue
            if not cas_update(conn, task["task_id"], task["version"], "gpt_migration_applied",
                              {"preview_id": preview_id, "prior_models": task["models"], "new_models": models,
                               "capture": capture}, state=state, models_json=json.dumps(models, sort_keys=True),
                              ctx_json=json.dumps(newctx, sort_keys=True), worktree_path=str(dest) if dest else task.get("worktree_path"),
                              branch=f"gpt-migrate-{task['task_id'][-12:]}"):
                out.append(persist({"task_id": task["task_id"], "outcome": "deferred", "reason_code": "stale_task", "reason_detail": "CAS failed"}, conn)); conn.execute("DELETE FROM gpt_migration_locks WHERE preview_id=? AND task_id=?", (preview_id, task["task_id"])); continue
            add_event(conn, task["task_id"], "gpt_handover_attachment", {"hash": sha256_json(HANDOVER_NOTE), "text": HANDOVER_NOTE,
                      "source_context": newctx["gpt_migration"]["source_context"]})
            out.append(persist({"task_id": task["task_id"], "outcome": "applied", "reason_code": "migrated", "reason_detail": "Codex binding installed",
                                "before": {"version": task["version"], "state": task["state"]}, "after": {"state": state, "worktree": str(dest) if dest else None}}, conn))
            conn.execute("DELETE FROM gpt_migration_locks WHERE preview_id=? AND task_id=?", (preview_id, task["task_id"]))
    body = {"receipt_id": new_id("gpt-apply"), "preview_id": preview_id, "repository": str(_canonical()), "tasks": out,
            "created_at": utc_now()}
    with ctrl.store.tx() as conn:
        prior = conn.execute("SELECT body_json FROM gpt_migration_receipts WHERE kind='application' AND preview_id=?", (preview_id,)).fetchone()
        if prior: return json.loads(prior["body_json"])
        conn.execute("INSERT INTO gpt_migration_receipts VALUES (?,?,?,?,?,?,?,?)", (body["receipt_id"], "application", str(_canonical()), identity()["release_id"], json.dumps(body, sort_keys=True), _body_hash(body), preview_id, body["created_at"]))
    return body


def status(ctrl: Any, preview_id: str) -> dict[str, Any]:
    plan = _receipt(ctrl, preview_id)
    app = ctrl.store.one("SELECT body_json FROM gpt_migration_receipts WHERE kind='application' AND preview_id=?", (preview_id,))
    observed = []
    from .procutil import owned_process_alive
    for item in plan["tasks"]:
        task = ctrl.store.task(item["task_id"])
        if not task: continue
        calls = ctrl.store.query("SELECT * FROM calls WHERE task_id=? AND status='started'", (task["task_id"],))
        # A reviewer or architect happens to be Codex too, but it is not a
        # builder.  Match the supported builder/orchestrator/unit roles and the
        # current task generation before reporting a live builder.
        live = [c for c in calls if c["provider"] == GPT["provider"] and c.get("model") == GPT["model"]
                and c.get("role") in {"builder", "orchestrator", "parallel_unit"}
                and c.get("task_version") == task["version"] and c.get("proc_start")
                and owned_process_alive(c["pid"], c["proc_start"])]
        observed.append({"task_id": task["task_id"], "current_state": task["state"], "binding": task["models"].get("builder"),
                         "pending_decision": task.get("pending_decision_id"), "builder_running": bool(live),
                         "execution_evidence": [c["call_id"] for c in live] or "queued/waiting/deferred"})
    return {"preview": plan, "application": json.loads(app["body_json"]) if app else None, "tasks": observed}
