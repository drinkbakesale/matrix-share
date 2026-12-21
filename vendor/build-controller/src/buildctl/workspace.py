"""Git repository access, task worktrees, candidate snapshots and fresh exports.

The user's checkout is never reset, stashed or cleaned. Only the controller-owned
task worktree is modified by the controller.
"""

from __future__ import annotations

import json
import os
import shutil
import subprocess
import tempfile
import tarfile
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from .util import BuildctlError, IntegrityError, any_glob, atomic_write_bytes, sha256_file, utc_now

_GIT_ENV = {
    "GIT_TERMINAL_PROMPT": "0",
    "GIT_AUTHOR_NAME": "buildctl", "GIT_AUTHOR_EMAIL": "buildctl@localhost",
    "GIT_COMMITTER_NAME": "buildctl", "GIT_COMMITTER_EMAIL": "buildctl@localhost",
}


def git(args: list[str], cwd: str | Path, *, check: bool = True, stdin: bytes | None = None) -> bytes:
    env = {**os.environ, **_GIT_ENV}
    proc = subprocess.run(["git", *args], cwd=cwd, input=stdin, capture_output=True, env=env)
    if check and proc.returncode != 0:
        raise BuildctlError(f"git {' '.join(args[:3])} failed in {cwd}: "
                            f"{proc.stderr.decode(errors='replace').strip()[:800]}")
    return proc.stdout


def git_text(args: list[str], cwd: str | Path) -> str:
    return git(args, cwd).decode("utf-8", errors="replace").strip()


def resolve_repo(path: str | Path) -> Path:
    path = Path(path).expanduser()
    if not path.is_dir():
        raise BuildctlError(f"repository path does not exist: {path}")
    return Path(os.path.realpath(git_text(["rev-parse", "--show-toplevel"], path)))


def resolve_commit(repo: Path, ref: str) -> str:
    return git_text(["rev-parse", "--verify", "--end-of-options", f"{ref}^{{commit}}"], repo)


@dataclass
class StatusEntry:
    code: str
    path: str
    orig_path: str | None = None


def parse_porcelain_z(data: bytes) -> list[StatusEntry]:
    entries: list[StatusEntry] = []
    parts = data.split(b"\0")
    i = 0
    while i < len(parts):
        raw = parts[i]
        i += 1
        if not raw:
            continue
        text = raw.decode("utf-8", errors="surrogateescape")
        code, path = text[:2], text[3:]
        orig = None
        if code[0] in "RC" or code[1] in "RC":
            orig = parts[i].decode("utf-8", errors="surrogateescape")
            i += 1
        entries.append(StatusEntry(code, path, orig))
    return entries


def status_entries(worktree: Path, ignored: bool = False) -> list[StatusEntry]:
    args = ["status", "--porcelain=v1", "-z", "--untracked-files=all"]
    if ignored:
        args.append("--ignored=matching")
    return parse_porcelain_z(git(args, worktree))


def user_changes(repo: Path) -> list[StatusEntry]:
    """Uncommitted changes, minus the running records (lessons.RUNNING_RECORDS) that live uncommitted on purpose."""
    from .lessons import RUNNING_RECORDS

    return [entry for entry in status_entries(repo)
            if entry.path not in RUNNING_RECORDS and (entry.orig_path or entry.path) not in RUNNING_RECORDS]


def dirty_paths(repo: Path) -> list[str]:
    return [entry.path for entry in user_changes(repo)]


def changed_files(repo: Path, base: str, commit: str) -> list[dict[str, Any]]:
    parts = git(["diff", "--name-status", "-z", "-M", base, commit], repo).split(b"\0")
    out, i = [], 0
    while i < len(parts):
        status = parts[i].decode()
        i += 1
        if not status:
            continue
        if status[0] in "RC":
            out.append({"status": status[0], "orig_path": parts[i].decode(), "path": parts[i + 1].decode()})
            i += 2
        else:
            out.append({"status": status[0], "orig_path": None, "path": parts[i].decode()})
            i += 1
    return out


def tree_files(repo: Path, commit: str) -> set[str]:
    """Tracked paths at a commit (for path-semantics validation of a contract before any build)."""
    return set(git_text(["ls-tree", "-r", "--name-only", commit], repo).splitlines())


def diff_text(repo: Path, base: str, commit: str) -> bytes:
    return git(["diff", "--binary", base, commit], repo)


def create_worktree(repo: Path, base_commit: str, branch: str, path: Path) -> None:
    if path.exists():
        if (path / ".git").exists() and git_text(["rev-parse", "--abbrev-ref", "HEAD"], path) == branch:
            return
        raise BuildctlError(f"worktree path exists but is not task branch {branch}: {path}")
    path.parent.mkdir(parents=True, exist_ok=True)
    git(["worktree", "add", "-b", branch, str(path), base_commit], repo)


def head(worktree: Path) -> str:
    return git_text(["rev-parse", "HEAD"], worktree)


def current_branch(worktree: Path) -> str:
    return git_text(["rev-parse", "--abbrev-ref", "HEAD"], worktree)


def worktree_revision(worktree: Path) -> tuple[str, bool]:
    """(revision, dirty): HEAD for a clean worktree; otherwise a commit object capturing exactly the current worktree
    (tracked changes and non-ignored untracked files) on top of HEAD, written without touching the worktree, its
    index or HEAD. Author, committer and dates are fixed, so the same content always gives the same revision: a
    replayed diagnosis binds to the same baseline."""
    current = head(worktree)
    if not status_entries(worktree):
        return current, False
    with tempfile.TemporaryDirectory(prefix="bc-idx-") as tmp:
        env = {**os.environ, **_GIT_ENV, "GIT_INDEX_FILE": str(Path(tmp) / "index"),
               "GIT_AUTHOR_DATE": "2000-01-01T00:00:00Z", "GIT_COMMITTER_DATE": "2000-01-01T00:00:00Z"}

        def run(*args: str) -> str:
            proc = subprocess.run(["git", *args], cwd=worktree, capture_output=True, env=env)
            if proc.returncode != 0:
                raise BuildctlError(f"git {args[0]} failed in {worktree}: {proc.stderr.decode(errors='replace')[:500]}")
            return proc.stdout.decode().strip()

        run("read-tree", current)
        run("add", "-A", ".")
        tree = run("write-tree")
        return run("commit-tree", tree, "-p", current, "-m", "buildctl diagnosis baseline (uncommitted worktree)"), True


def restore_worktree(worktree: Path, current_head: str, revision: str) -> None:
    """Put a worker's worktree back to a diagnosis baseline: HEAD plus, for an uncommitted baseline, exactly its
    content as unstaged changes."""
    reset_worktree(worktree, current_head)
    if revision != current_head:
        git(["checkout", revision, "--", "."], worktree)
        git(["reset", "-q"], worktree)


def reset_worktree(worktree: Path, commit: str) -> None:
    """Reconcile a controller-owned worktree to a known snapshot (crash recovery only)."""
    git(["reset", "--hard", "-q", commit], worktree)
    git(["clean", "-fdq"], worktree)


def save_partial_diff(worktree: Path, dest: Path) -> None:
    git(["add", "-A", "--intent-to-add", "."], worktree, check=False)
    atomic_write_bytes(dest, git(["diff", "--binary", "HEAD"], worktree, check=False))
    git(["reset", "-q"], worktree, check=False)


@dataclass
class Snapshot:
    status: str  # committed | unclassified
    commit: str | None
    included: list[dict[str, str]] = field(default_factory=list)
    excluded: list[dict[str, str]] = field(default_factory=list)
    unclassified: list[str] = field(default_factory=list)


def _listed(path: str, listed: set[str]) -> bool:
    return path in listed or any(entry.endswith("/") and path.startswith(entry) for entry in listed)


def snapshot_candidate(worktree: Path, branch: str, listed_files: list[str], exclude_globs: list[str],
                       unlisted_policy: str, message: str) -> Snapshot:
    """Capture intended source changes as a candidate commit, classifying every untracked file."""
    if current_branch(worktree) != branch:
        raise IntegrityError(f"worktree is not on task branch {branch}")
    listed = set(listed_files)
    snapshot = Snapshot(status="committed", commit=None)
    pathspecs: list[str] = []
    for entry in status_entries(worktree, ignored=True):
        if entry.code == "!!":
            snapshot.excluded.append({"path": entry.path, "reason": "gitignored"})
        elif entry.code == "??":
            if any_glob(entry.path.rstrip("/"), exclude_globs):
                snapshot.excluded.append({"path": entry.path, "reason": "policy_exclude_glob"})
            elif _listed(entry.path, listed):
                snapshot.included.append({"path": entry.path, "reason": "new_file_listed_by_builder"})
                pathspecs.append(entry.path)
            elif unlisted_policy == "include":
                snapshot.included.append({"path": entry.path, "reason": "new_file_unlisted_policy_include"})
                pathspecs.append(entry.path)
            else:
                snapshot.unclassified.append(entry.path)
        else:
            reason = "tracked_change"
            if any_glob(entry.path, exclude_globs):
                reason = "tracked_change_matching_exclude_glob"
            snapshot.included.append({"path": entry.path, "reason": reason})
            pathspecs.append(entry.path)
            if entry.orig_path:
                pathspecs.append(entry.orig_path)
    if snapshot.unclassified:
        snapshot.status = "unclassified"
        return snapshot
    if pathspecs:
        payload = b"\0".join(f":(literal){p}".encode("utf-8", errors="surrogateescape") for p in pathspecs)
        git(["add", "-A", "--pathspec-from-file=-", "--pathspec-file-nul"], worktree, stdin=payload)
        staged = subprocess.run(["git", "diff", "--cached", "--quiet"], cwd=worktree).returncode
        if staged == 1:
            git(["commit", "--no-verify", "-q", "-m", message], worktree)
    snapshot.commit = head(worktree)
    return snapshot


def worktree_matches(worktree: Path, commit: str, exclude_globs: list[str]) -> tuple[bool, str]:
    """True when the task worktree still holds exactly the candidate commit."""
    current = head(worktree)
    if current != commit:
        return False, f"worktree HEAD {current} differs from candidate {commit}"
    for entry in status_entries(worktree):
        if entry.code == "??" and any_glob(entry.path, exclude_globs):
            continue
        return False, f"worktree has uncommitted change {entry.code} {entry.path}"
    return True, ""


def export_commit(repo: Path, commit: str, dest: Path) -> None:
    """Fresh checkout of exactly `commit` (no .git, no untracked leftovers)."""
    if dest.exists():
        raise BuildctlError(f"export destination already exists: {dest}")
    dest.mkdir(parents=True)
    proc = subprocess.Popen(["git", "archive", "--format=tar", commit], cwd=repo, stdout=subprocess.PIPE,
                            stderr=subprocess.PIPE)
    assert proc.stdout is not None
    with tarfile.open(fileobj=proc.stdout, mode="r|") as archive:
        archive.extractall(dest, filter="data")
    stderr = proc.stderr.read() if proc.stderr else b""
    if proc.wait() != 0:
        raise BuildctlError(f"git archive {commit} failed: {stderr.decode(errors='replace')[:500]}")


def attach_history(repo: Path, checkout: Path, commits: list[str], head: str | None = None) -> dict[str, Any]:
    """Let a check read the repository's history from inside a `git archive` checkout.

    An export has no `.git`, so an oracle that asks for a known commit's version
    of a file — a red-green regression restoring the base source, say — gets
    `git show` exit 128 and cannot tell that from a real failure.

    The checkout gets its OWN git directory whose object database is an
    alternate of the repository's. Objects are read through the alternate and
    never written to it; anything the checkout writes stays in the checkout. The
    working tree is left exactly as exported — nothing is checked out over it.

    `head` is the commit the checkout was exported from. HEAD and the index are
    set to it (the index only — no file is written), so `git diff <base>`,
    `git status` and `git ls-files --others` see what a clean checkout of the
    candidate would; with an empty index every file reads as untracked.

    Commits are given refs so they resolve by name as well as by hash. A commit
    that is not in the repository is reported rather than raised: history is a
    convenience for checks that want it, and its absence must not fail a
    verification run that does not.
    """
    result: dict[str, Any] = {"attached": [], "unavailable": []}
    git_dir = checkout / ".git"
    if git_dir.exists():
        result["unavailable"].append(".git already present; left untouched")
        return result
    try:
        # Ask git where the objects are: in a linked worktree `.git` is a file and the
        # objects live in the main repository, so `<repo>/.git/objects` does not exist.
        objects = subprocess.run(["git", "rev-parse", "--path-format=absolute", "--git-path", "objects"],
                                 cwd=repo, check=True, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                                 text=True).stdout.strip()
        subprocess.run(["git", "init", "-q"], cwd=checkout, check=True,
                       stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        alternates = git_dir / "objects" / "info" / "alternates"
        alternates.parent.mkdir(parents=True, exist_ok=True)
        alternates.write_text(f"{Path(objects).resolve()}\n", encoding="utf-8")
    except (subprocess.CalledProcessError, OSError) as exc:
        result["unavailable"].append(f"could not attach history: {exc}")
        return result
    for commit in commits:
        if not commit:
            continue
        proc = subprocess.run(["git", "update-ref", f"refs/buildctl/{commit[:12]}", commit],
                              cwd=checkout, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
        if proc.returncode == 0:
            result["attached"].append(commit)
        else:
            result["unavailable"].append(f"{commit}: {proc.stderr.strip()[:200]}")
    if head:
        for args in (["update-ref", "HEAD", head], ["read-tree", head], ["update-index", "-q", "--refresh"]):
            proc = subprocess.run(["git", *args], cwd=checkout, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                                  text=True)
            # --refresh exits 1 when a file differs from the commit; that is information, not a failure.
            if proc.returncode != 0 and args[0] != "update-index":
                result["unavailable"].append(f"HEAD {head}: git {args[0]}: {proc.stderr.strip()[:200]}")
                break
    return result


def untracked_paths(checkout: Path) -> set[str] | None:
    """What a scope check sees as untracked in a verification checkout, or None when it has no git history.

    Directories collapse to one `dir/` entry, as `git ls-files --others --directory` reports them.
    """
    if not (checkout / ".git").exists():
        return None
    proc = subprocess.run(["git", "ls-files", "--others", "--exclude-standard", "--directory", "-z"],
                          cwd=checkout, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    if proc.returncode != 0:
        return None
    return {p for p in proc.stdout.decode("utf-8", "surrogateescape").split("\0") if p}


def hide_prepared_paths(checkout: Path, before: set[str] | None) -> list[str]:
    """Keep the dependency trees the controller prepared out of the checkout's untracked files.

    Preparation links or installs trees (a `.venv` symlink, `node_modules`) that the repository does not always
    ignore, so an oracle checking scope with `git ls-files --others` would charge them to the candidate. Only what
    appeared during preparation is hidden, through the checkout's own info/exclude (never the candidate's
    .gitignore); anything untracked before preparation stays visible.
    """
    after = untracked_paths(checkout)
    if before is None or after is None:
        return []
    added = sorted(after - before)
    if not added:
        return []
    # Ask git where info/exclude lives rather than building a path into .git by hand.
    exclude = subprocess.run(["git", "rev-parse", "--path-format=absolute", "--git-path", "info/exclude"],
                             cwd=checkout, check=True, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                             text=True).stdout.strip()
    path = Path(exclude)
    path.parent.mkdir(parents=True, exist_ok=True)
    lines = ["# buildctl: dependency trees prepared for verification"]
    for rel in added:
        escaped = "".join("\\" + ch if ch in "*?[\\" else ch for ch in rel)
        if escaped[:1] in ("#", "!"):
            escaped = "\\" + escaped
        lines.append("/" + escaped)
    with path.open("a", encoding="utf-8", errors="surrogateescape") as handle:
        handle.write("\n".join(lines) + "\n")
    return added


def materialize_dependencies(repo: Path, checkout: Path, paths: list[str],
                             dependency_globs: list[str]) -> dict[str, Any]:
    """Link the repo's installed dependency trees into a fresh checkout, when the lockfiles still match.

    A verification checkout is a `git archive`, so node_modules and virtualenvs are absent and any check needing
    them fails before it reaches the candidate's code. Linking is refused loudly when the candidate's dependency
    files differ from the repo's: stale dependencies would verify something other than the candidate.
    """
    result: dict[str, Any] = {"linked": [], "skipped": [], "mismatched": []}
    for rel in paths:
        source, target = repo / rel, checkout / rel
        if not source.is_dir():
            result["skipped"].append(f"{rel}: not installed in {repo}")
            continue
        if target.exists() or target.is_symlink():
            result["skipped"].append(f"{rel}: the candidate ships its own")
            continue
        mismatch = _dependency_mismatch(repo, checkout, dependency_globs)
        if mismatch:
            result["mismatched"].append(f"{rel}: {mismatch}")
            continue
        target.parent.mkdir(parents=True, exist_ok=True)
        target.symlink_to(source)
        result["linked"].append(rel)
    return result


def link_external_file_dependencies(repo: Path, checkout: Path) -> dict[str, Any]:
    """Give the checkout the `file:` dependencies that live outside the repository.

    A checkout sits somewhere else on disk, so a dependency declared as `file:../../other/package` resolves to
    nothing and an install refuses the lockfile as out of sync. Each such path is linked at the same relative
    position beside the checkout, pointing at what it means next to the repository itself.
    """
    result: dict[str, Any] = {"linked": [], "missing": []}
    manifest = checkout / "package.json"
    if not manifest.is_file():
        return result
    try:
        data = json.loads(manifest.read_text(encoding="utf-8"))
    except ValueError:
        return result
    specs: dict[str, str] = {}
    for section in ("dependencies", "devDependencies", "optionalDependencies"):
        for name, spec in (data.get(section) or {}).items():
            if isinstance(spec, str) and spec.startswith("file:"):
                specs[name] = spec[len("file:"):]
    for name, rel in sorted(specs.items()):
        target = (checkout / rel)
        if ".." not in Path(rel).parts or target.exists() or target.is_symlink():
            continue  # inside the checkout already, or the candidate ships it
        source = (repo / rel).resolve()
        if not source.is_dir():
            result["missing"].append(f"{name}: {rel} does not exist next to {repo}")
            continue
        target.parent.mkdir(parents=True, exist_ok=True)
        target.symlink_to(source)
        result["linked"].append(f"{name} -> {source}")
    return result


def _dependency_mismatch(repo: Path, checkout: Path, dependency_globs: list[str]) -> str | None:
    for path in sorted(checkout.rglob("*")):
        rel = path.relative_to(checkout).as_posix()
        if not path.is_file() or not any_glob(rel, dependency_globs):
            continue
        twin = repo / rel
        if not twin.is_file():
            return f"{rel} exists in the candidate but not in {repo}; install dependencies there first"
        if sha256_file(twin) != sha256_file(path):
            return (f"{rel} differs from the one the installed dependencies were built from; "
                    f"install the candidate's dependencies in {repo} (for example npm ci) and resume")
    return None


def land(ctrl: Any, task_id: str, *, manual_exception: bool = False) -> dict[str, Any]:
    """Merge an accepted build into the repository's current branch, so its work is not stranded on a branch.

    Refuses only when the user's own uncommitted edits touch the same files the build changed: git would overwrite
    them, and deciding between two versions of a file is the user's call, not the controller's.
    """
    from .store import add_event

    task = ctrl.task(task_id)
    if task["state"] != "ACCEPTED":
        raise BuildctlError(f"task {task_id} is {task['state']}; only an accepted build can be landed "
                            f"(to accept it on your own authority: `buildctl land {task_id} --by-user`)")
    repo, branch = Path(task["repo_path"]), task["branch"]
    if not branch:
        raise BuildctlError(f"task {task_id} has no branch to land")
    accepted = task["candidate_commit"]
    if not accepted:
        raise BuildctlError(f"task {task_id} was accepted with no candidate commit recorded: there is nothing to merge")
    # Enrolled delivery owns checks, exact integration, and CAS application.  Keep the old direct merge only as an
    # explicitly requested user exception for installations still migrating to the queue.
    if not manual_exception:
        from . import delivery
        queued = delivery.delivery_for_task(ctrl, task_id)
        if queued is None:
            raise BuildctlError("land requires an enrolled delivery; enroll a destination and queue this candidate first")
        result = delivery.status(ctrl, task_id) if queued["state"] == "INTEGRATED" else delivery.tick(ctrl, task_id=task_id)
        if not result or result.get("state") != "INTEGRATED":
            raise BuildctlError(f"enrolled delivery did not complete: {result}")
        return result
    built = {str(f.get("path")) for f in changed_files(repo, task["base_commit"], accepted)}
    # Every uncommitted file counts here, running records included: a merge can overwrite an edited lessons file.
    clash = sorted(built & {entry.path for entry in status_entries(repo)})
    if clash:
        raise BuildctlError(
            f"your uncommitted edits touch {len(clash)} file(s) this build also changed: {clash[:10]}. Commit or set "
            f"those aside, then run `buildctl land {task_id}` again. Nothing has been merged.")
    target, before = current_branch(repo), head(repo)
    # The accepted commit, not the branch: a worker that was still running when the build was accepted may have moved
    # the branch on afterwards, and that later commit was never accepted.
    git(["merge", "--no-ff", "-m", f"buildctl: land {task_id} ({branch} @ {accepted[:12]})", accepted], repo)
    after = head(repo)
    with ctrl.store.tx() as conn:
        add_event(conn, task_id, "landed", {"branch": branch, "commit": accepted, "into": target, "from": before,
                                            "to": after, "delivery_path": "legacy_manual_exception",
                                            "manual_exception": "legacy land bypassed enrolled delivery queue"})
    return {"task_id": task_id, "branch": branch, "commit": accepted, "into": target, "merge_commit": after,
            "files": sorted(built)[:50], "manual_exception": "legacy land bypassed enrolled delivery queue"}


def reconcile_land(ctrl: Any, task_id: str, commit: str, into: str, reason: str = "") -> dict[str, Any]:
    """Record that the user merged this build themselves (by hand, a squash or a cherry-pick) at `commit` on `into`.

    A build that is not accepted yet is accepted on the user's authority first. Git can prove inclusion only when the
    accepted candidate is an ancestor of `commit`; otherwise the user's word is the record, never a veto. Nothing is
    merged again and no check runs. Recording the same commit twice changes nothing."""
    from .decisions import accept_by_user
    from .store import add_event

    task = ctrl.task(task_id)
    repo = Path(task["repo_path"])
    try:
        sha = git_text(["rev-parse", "--verify", f"{commit}^{{commit}}"], repo)
    except BuildctlError as exc:
        raise BuildctlError(f"{commit!r} is not a commit in {repo}: {exc}") from exc
    if git(["rev-parse", "--verify", "--quiet", f"refs/heads/{into}"], repo, check=False).strip() == b"":
        raise BuildctlError(f"{into!r} is not a branch in {repo}")
    on_branch = subprocess.run(["git", "merge-base", "--is-ancestor", sha, f"refs/heads/{into}"], cwd=repo,
                               capture_output=True).returncode == 0
    if not on_branch:
        raise BuildctlError(f"{sha[:12]} is not on {into}: name the commit on {into} that holds the merged build")
    for event in ctrl.store.events(task_id):
        if event["type"] == "landed_external" and event["payload"].get("commit") == sha:
            return {**event["payload"], "task_id": task_id, "already_recorded": True}
    accepted = None
    if not task.get("candidate_commit"):
        raise BuildctlError("cannot reconcile delivery for a task with no candidate commit")
    if task["state"] != "ACCEPTED":
        accepted = accept_by_user(ctrl, task_id, reason or f"merged by the user at {sha[:12]} on {into}")
        task = ctrl.task(task_id)
    candidate = task["candidate_commit"]
    included = bool(candidate) and subprocess.run(["git", "merge-base", "--is-ancestor", candidate, sha], cwd=repo,
                                                  capture_output=True).returncode == 0
    record = {"commit": sha, "into": into, "candidate_commit": candidate,
              "evidence": "candidate is an ancestor of the commit" if included else "the user's word (squash, "
              "cherry-pick or hand merge: git cannot prove inclusion)", "reason": reason.strip()[:2000]}
    with ctrl.store.tx() as conn:
        add_event(conn, task_id, "landed_external", record)
    ctrl.write_report(task_id)
    return {**record, "task_id": task_id, "accepted_now": accepted is not None, "already_recorded": False}


def set_read_only(root: Path) -> None:
    for dirpath, dirnames, filenames in os.walk(root, topdown=False):
        for name in filenames:
            path = Path(dirpath) / name
            if not path.is_symlink():
                os.chmod(path, 0o444)
        os.chmod(dirpath, 0o555)


def remove_tree(root: Path) -> None:
    if not root.exists():
        return
    for dirpath, _dirnames, _filenames in os.walk(root):
        os.chmod(dirpath, 0o755)
    shutil.rmtree(root)


def manifest_record(snapshot: Snapshot, base_commit: str, parent: str | None,
                    files: list[dict[str, Any]]) -> dict[str, Any]:
    return {
        "commit": snapshot.commit, "base_commit": base_commit, "parent_candidate": parent,
        "included": snapshot.included, "excluded": snapshot.excluded,
        "changed_files_vs_base": files, "created_at": utc_now(),
    }
