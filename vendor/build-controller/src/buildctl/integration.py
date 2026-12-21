"""Git operations for delivery.  Preparation produces the exact commit later applied."""
from __future__ import annotations
import fcntl, os, shutil, subprocess
from contextlib import contextmanager
from pathlib import Path
from typing import Iterator
from .util import BuildctlError
from .workspace import git, git_text

def git_common_dir(repo: Path) -> Path:
    return Path(git_text(["rev-parse", "--path-format=absolute", "--git-common-dir"], repo))

def linked_worktrees(repo: Path) -> list[dict[str, str]]:
    p = subprocess.run(["git", "worktree", "list", "--porcelain"], cwd=repo, text=True, capture_output=True)
    out=[]; cur={}
    for line in p.stdout.splitlines():
        if line.startswith("worktree "):
            if cur: out.append(cur)
            cur={"path":line[9:]}
        elif line.startswith("HEAD "): cur["HEAD"]=line[5:]
        elif line.startswith("branch "): cur["branch"]=line[7:]
    if cur: out.append(cur)
    return out

def ref_checked_out_anywhere(repo: Path, ref: str) -> str | None:
    return next((x.get("path") for x in linked_worktrees(repo) if x.get("branch")==ref), None)

def pin_candidate(repo: Path, sha: str, task_id: str) -> str:
    ref=f"refs/buildctl/candidates/{task_id}/{sha}"
    git(["update-ref", ref, sha], repo); return ref

def create_integration_worktree(repo: Path, target_ref: str, work_dir: Path) -> Path:
    wt=work_dir/"integration"; wt.parent.mkdir(parents=True, exist_ok=True)
    if wt.exists(): shutil.rmtree(wt)
    git(["worktree","add","--detach",str(wt),target_ref], repo); return wt

def merge_candidate(worktree: Path, candidate: str, task_id: str) -> dict:
    p=subprocess.run(["git","merge","--no-ff","-m",f"buildctl: integrate {task_id} ({candidate[:12]})",candidate], cwd=worktree, text=True, capture_output=True, env={**os.environ,"GIT_AUTHOR_NAME":"buildctl","GIT_AUTHOR_EMAIL":"buildctl@localhost","GIT_COMMITTER_NAME":"buildctl","GIT_COMMITTER_EMAIL":"buildctl@localhost"})
    if p.returncode: return {"success":False,"conflict":"CONFLICT" in p.stdout+p.stderr,"detail":(p.stdout+p.stderr)[:2000]}
    return {"success":True,"integration_commit":git_text(["rev-parse","HEAD"],worktree)}

def cleanup_integration_worktree(repo: Path, worktree: Path) -> None:
    if worktree.exists(): subprocess.run(["git","worktree","remove","--force",str(worktree)],cwd=repo,capture_output=True)

@contextmanager
def apply_lock(repo: Path) -> Iterator[None]:
    path=git_common_dir(repo)/"buildctl-apply.lock"; fd=os.open(path,os.O_CREAT|os.O_RDWR,0o644)
    try: fcntl.flock(fd,fcntl.LOCK_EX); yield
    finally: fcntl.flock(fd,fcntl.LOCK_UN); os.close(fd)

def apply_ref_update(repo: Path, target_ref: str, expected_old: str, new_sha: str) -> dict:
    if subprocess.run(["git","merge-base","--is-ancestor",expected_old,new_sha],cwd=repo).returncode: return {"success":False,"reason":"integration is not descended from target"}
    p=subprocess.run(["git","update-ref",target_ref,new_sha,expected_old],cwd=repo,text=True,capture_output=True)
    return {"success":p.returncode==0,"reason":p.stderr.strip() if p.returncode else "","old_sha":expected_old,"new_sha":new_sha}

def reconcile_destination(repo: Path, target_ref: str, expected_old: str, intended_sha: str) -> dict:
    try: actual=git_text(["rev-parse","--verify",target_ref],repo)
    except BuildctlError: return {"status":"unreadable","actual":""}
    if actual==intended_sha: return {"status":"success","actual":actual}
    return {"status":"unchanged" if actual==expected_old else "moved","actual":actual}
