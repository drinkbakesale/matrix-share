"""Reproducible dependency preparation for verification checkouts (PREPARE_ENVIRONMENT, policy `environment`).

A verification checkout is a bare `git archive`. Its dependencies come from the project's own committed recipe (npm,
pnpm or uv, resolved from the candidate's lockfile, or named per repository in `environment.project_recipes`), always,
whether or not the repository has anything installed. Nothing is linked from the live repository and no global recipe
is changed for one project.

Installs populate an immutable, content-addressed cache entry keyed by the recipe argv, toolchain versions, platform,
input file hashes and the content of every `file:` dependency. The install runs inside the entry at its final path
(virtualenvs record absolute paths, so an installed tree cannot be moved), under a per-key `flock`. `READY.json` is
written only after the tree is complete and write-protected; readers use nothing else, and a directory without it is a
crashed population that the next populator removes. External `file:` dependencies are frozen copies placed inside the
entry at the depth their relative path expects, so an install never reads or writes the live sibling project.
"""

from __future__ import annotations

import dataclasses
import fcntl
import json
import os
import platform
import posixpath
import re
import shutil
import stat
import subprocess
import time
from contextlib import contextmanager
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Iterator

from .envprep import Prepared
from .procutil import run_owned
from .util import BuildctlError, atomic_write_json, read_json, sha256_file, sha256_json, utc_now

CACHE_FORMAT = 1
READY = "READY.json"
DEFAULT_ENV = ["PATH", "HOME", "LANG", "LC_ALL", "TMPDIR", "USER"]
DEFAULT_MAX_INPUT_BYTES = 256 * 2**20
PROJECT_DIR, UP_DIR = ".buildctl-project", ".buildctl-up"
_NOT_COPIED = {"node_modules", ".git"}
_TARBALL = re.compile(r"\.(tgz|tar|tar\.gz)$")


class DepsError(BuildctlError):
    """A preparation problem. `cause` is stable (it names the incident); the message carries the specifics."""

    def __init__(self, cause: str, message: str, recipe: str = "", **facts: Any):
        super().__init__(message)
        self.cause, self.recipe, self.facts = cause, recipe, facts


@dataclass(frozen=True)
class Recipe:
    name: str
    argv: list[str]
    when_file: str
    tree: str
    link: str = "children"  # children: a writable directory of links into the entry; tree: one link to the whole tree
    inputs: list[str] = field(default_factory=list)
    toolchain: list[list[str]] = field(default_factory=list)
    env_passthrough: list[str] = field(default_factory=lambda: list(DEFAULT_ENV))
    timeout_seconds: float = 1800.0
    file_dependencies: bool = False  # package.json `file:`/`link:` targets are install inputs


BUILTIN = {
    "npm": Recipe("npm", ["npm", "ci"], "package-lock.json", "node_modules",
                  inputs=["package.json", "package-lock.json", "npm-shrinkwrap.json", ".npmrc"],
                  toolchain=[["node", "--version"], ["npm", "--version"]], file_dependencies=True),
    # Copy, never hard-link, from pnpm's global store: write-protecting a hard link would change the store's file.
    "pnpm": Recipe("pnpm", ["pnpm", "install", "--frozen-lockfile", "--package-import-method", "copy"],
                   "pnpm-lock.yaml", "node_modules",
                   inputs=["package.json", "pnpm-lock.yaml", "pnpm-workspace.yaml", ".npmrc"],
                   toolchain=[["node", "--version"], ["pnpm", "--version"]], file_dependencies=True),
    # --no-install-project: the project's own code must come from the candidate checkout, never from a cached copy.
    # --all-extras: test runners often live in an optional extra (e.g. `dev = ["pytest"]`); verification needs them.
    "uv": Recipe("uv", ["uv", "sync", "--frozen", "--no-install-project", "--all-extras", "--link-mode", "copy"],
                 "uv.lock", ".venv",
                 link="tree", inputs=["pyproject.toml", "uv.lock", ".python-version"],
                 toolchain=[["uv", "--version"], ["uv", "python", "find"]]),
}


def _safe_rel(value: str, what: str) -> str:
    norm = posixpath.normpath(value)
    if not value or norm.startswith("..") or posixpath.isabs(norm) or norm == ".":
        raise DepsError("invalid recipe", f"{what} {value!r} must be a relative path inside the project")
    return norm


def catalog(env_policy: dict[str, Any]) -> dict[str, Recipe]:
    recipes = dict(BUILTIN)
    for name, spec in (env_policy.get("recipes") or {}).items():
        recipe = Recipe(name=name, **spec)
        _safe_rel(recipe.when_file, f"recipe {name} when_file")
        _safe_rel(recipe.tree, f"recipe {name} tree")
        for rel in recipe.inputs:
            _safe_rel(rel, f"recipe {name} input")
        if recipe.link not in {"children", "tree"}:
            raise DepsError("invalid recipe", f"recipe {name} link must be children or tree, not {recipe.link!r}")
        recipes[name] = recipe
    return recipes


def _named_recipes(env_policy: dict[str, Any], repo: Path) -> list[str] | None:
    named = None
    for key, names in (env_policy.get("project_recipes") or {}).items():
        if Path(key).expanduser().resolve() == repo.resolve():
            named = [names] if isinstance(names, str) else list(names)
    return named


NESTED_MAX_DEPTH = 3


def nested_projects(checkout: Path) -> list[str]:
    """Subfolders (relative, sorted) holding a built-in lockfile of their own, e.g. a web app in dashboard/web.

    Installed trees, virtualenvs and hidden folders are never searched; neither is anything below a project already
    found, whose own tree belongs to that project.
    """
    locks = {r.when_file for r in BUILTIN.values()}
    skip = {r.tree for r in BUILTIN.values()} | _NOT_COPIED
    found: list[str] = []
    for dirpath, dirnames, filenames in os.walk(checkout):
        rel = Path(dirpath).relative_to(checkout).as_posix()
        depth = 0 if rel == "." else rel.count("/") + 1
        if rel != "." and locks & set(filenames):
            found.append(rel)
            dirnames[:] = []
            continue
        dirnames[:] = sorted(d for d in dirnames if d not in skip and not d.startswith(".")
                             and depth < NESTED_MAX_DEPTH and not os.path.islink(os.path.join(dirpath, d)))
    return sorted(found)


def resolve(env_policy: dict[str, Any], repo: Path, checkout: Path) -> list[tuple[Recipe, list[str]]]:
    """The recipes this candidate needs, specialized to it (never by editing the catalog), with the reasons."""
    recipes = catalog(env_policy)
    named = _named_recipes(env_policy, repo)
    if named is not None:
        chosen = []
        for name in named:
            if name not in recipes:
                raise DepsError("unknown recipe", f"environment.project_recipes names {name!r} for {repo}, which is "
                                                  f"not a recipe (known: {sorted(recipes)})")
            if not (checkout / recipes[name].when_file).is_file():
                raise DepsError("recipe input missing", f"the {name} recipe configured for {repo} needs "
                                f"{recipes[name].when_file}, which the candidate does not contain", name)
            chosen.append(recipes[name])
    else:
        # Only built-in names are detected; a custom recipe applies to the repositories that name it.
        chosen = [recipes[n] for n in BUILTIN if (checkout / recipes[n].when_file).is_file()]
        trees: dict[str, list[str]] = {}
        for recipe in chosen:
            trees.setdefault(recipe.tree, []).append(recipe.name)
        clash = {tree: names for tree, names in trees.items() if len(names) > 1}
        if clash:
            raise DepsError("ambiguous recipe", f"the candidate matches more than one recipe for the same tree {clash}; "
                            f"name the one this project uses in environment.project_recipes[{str(repo)!r}]")
        manifest = _package_json(checkout)
        if manifest.get("workspaces"):
            raise DepsError("unsupported manifest", "package.json declares workspaces; the dependency cache cannot "
                            "infer their inputs. Configure a recipe whose inputs list the workspace directories in "
                            f"environment.recipes and name it in environment.project_recipes[{str(repo)!r}]")
        declared = any(manifest.get(s) for s in ("dependencies", "devDependencies", "optionalDependencies"))
        if declared and not any("package.json" in r.inputs for r in chosen):
            raise DepsError("lockfile missing", "package.json declares dependencies but the candidate has no "
                            "package-lock.json or pnpm-lock.yaml; installing from a manifest alone is not reproducible. "
                            "Commit the lockfile, or name a recipe in environment.project_recipes")
    return [_specialize(recipe, checkout) for recipe in chosen]


def _specialize(recipe: Recipe, checkout: Path) -> tuple[Recipe, list[str]]:
    if recipe is not BUILTIN["npm"]:  # an operator-written recipe is used exactly as written
        return recipe, []
    reason = install_links_reason(checkout)
    if reason is None:
        return recipe, []
    return dataclasses.replace(recipe, argv=[*recipe.argv, "--install-links"]), [f"--install-links: {reason}"]


def install_links_reason(checkout: Path) -> str | None:
    """Why this project's lockfile needs `npm ci --install-links`, or None."""
    npmrc = checkout / ".npmrc"
    if npmrc.is_file() and re.search(r"^\s*install-links\s*=\s*true\s*$", npmrc.read_text(errors="replace"), re.M):
        return ".npmrc sets install-links=true"
    try:
        lock = json.loads((checkout / "package-lock.json").read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None  # npm ci reports an unreadable lockfile itself, with its own first error
    for key, entry in sorted((lock.get("packages") or {}).items()):
        resolved = str(entry.get("resolved") or "") if isinstance(entry, dict) else ""
        if (key.startswith("node_modules/") and resolved.startswith("file:") and not entry.get("link")
                and not _TARBALL.search(resolved)):
            return (f"package-lock.json installs {key.rsplit('node_modules/', 1)[-1]} from {resolved} as a copy "
                    "(the lockfile is in install-links form)")
    return None


PNPM_WORKSPACE = "pnpm-workspace.yaml"


def pnpm_workspace_members(checkout: Path) -> list[str]:
    """Member folders (relative, sorted) of a pnpm workspace: each folder matched by a `packages:` glob in
    pnpm-workspace.yaml that holds a package.json. Empty when the project is not a pnpm workspace.

    Only the `packages:` list is read, and only its simple forms (`- 'apps/*'`, `- "packages/**"`, `- tools/x`); a
    file this cannot read is refused rather than installed as if it listed no members, because an install that
    leaves the members out produces a tree in which every member's own dependencies are missing.
    """
    path = checkout / PNPM_WORKSPACE
    if not path.is_file():
        return []
    globs, in_packages = [], False
    for raw in path.read_text(encoding="utf-8", errors="replace").splitlines():
        line = raw.split("#", 1)[0].rstrip()
        if not line.strip():
            continue
        if not line.startswith((" ", "\t", "-")):
            key, _, value = line.partition(":")
            in_packages = key.strip() == "packages"
            if in_packages and value.strip():
                raise DepsError("unsupported workspace", f"{PNPM_WORKSPACE} lists packages in a form this cannot "
                                f"read ({raw.strip()!r}); write each on its own line as `- 'dir/*'`", "pnpm")
            continue
        if not in_packages:
            continue
        item = line.strip()
        if not item.startswith("- "):
            raise DepsError("unsupported workspace", f"{PNPM_WORKSPACE} lists packages in a form this cannot read "
                            f"({raw.strip()!r}); write each as `- 'dir/*'`", "pnpm")
        globs.append(item[2:].strip().strip("'\""))
    if not globs:
        raise DepsError("unsupported workspace", f"{PNPM_WORKSPACE} names no member folders this can read, so an "
                        "install would leave every member without its dependencies", "pnpm")
    members: set[str] = set()
    for pattern in globs:
        if pattern.startswith("!"):
            continue
        norm = posixpath.normpath(pattern)
        if norm.startswith("..") or posixpath.isabs(norm):
            raise DepsError("unsupported workspace", f"{PNPM_WORKSPACE} member {pattern!r} is outside the project",
                            "pnpm")
        for found in checkout.glob(norm):
            rel = found.relative_to(checkout).as_posix()
            if found.is_dir() and (found / "package.json").is_file() and not _NOT_COPIED & set(rel.split("/")):
                members.add(rel)
    excluded = {posixpath.normpath(p[1:]) for p in globs if p.startswith("!")}
    return sorted(m for m in members if not any(Path(m).match(e) for e in excluded))


def _package_json(checkout: Path) -> dict[str, Any]:
    path = checkout / "package.json"
    if not path.is_file():
        return {}
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except ValueError as exc:
        raise DepsError("invalid manifest", f"package.json is not valid JSON: {exc}") from exc
    return data if isinstance(data, dict) else {}


def file_dependencies(checkout: Path) -> list[str]:
    """Normalized relative paths of `file:`/`link:` dependencies (manifest and npm lockfile)."""
    specs: set[str] = set()
    manifest = _package_json(checkout)
    for section in ("dependencies", "devDependencies", "optionalDependencies"):
        for spec in (manifest.get(section) or {}).values():
            if isinstance(spec, str) and spec.startswith(("file:", "link:")):
                specs.add(spec.split(":", 1)[1])
    lock_path = checkout / "package-lock.json"
    if lock_path.is_file():
        try:
            lock = json.loads(lock_path.read_text(encoding="utf-8"))
        except ValueError:
            lock = {}
        for key, entry in (lock.get("packages") or {}).items():
            if key and not key.startswith("node_modules/") and "/node_modules/" not in key:
                specs.add(key)  # a linked package's own location
            resolved = str(entry.get("resolved") or "") if isinstance(entry, dict) else ""
            if resolved.startswith("file:"):
                specs.add(resolved[len("file:"):])
    out = []
    for spec in sorted(specs):
        if posixpath.isabs(spec):
            raise DepsError("absolute file dependency", f"the file dependency {spec} is an absolute path; it cannot be "
                            "frozen reproducibly. Make it relative to the project")
        out.append(posixpath.normpath(spec))
    return sorted(set(out))


def _content(path: Path, limit: int, what: str) -> tuple[dict[str, str], int]:
    """Per-file hashes (mode and symlink targets included) of a file or directory, skipping installed trees."""
    if path.is_file():
        return {".": f"{sha256_file(path)}:{oct(path.stat().st_mode & 0o111)}"}, path.stat().st_size
    files, total = {}, 0
    for dirpath, dirnames, filenames in os.walk(path):
        dirnames[:] = sorted(d for d in dirnames if d not in _NOT_COPIED)
        for name in [*sorted(filenames), *[d for d in dirnames if os.path.islink(os.path.join(dirpath, d))]]:
            full = Path(dirpath) / name
            rel = full.relative_to(path).as_posix()
            if full.is_symlink():
                files[rel] = "symlink:" + os.readlink(full)
                continue
            size = full.stat().st_size
            total += size
            if total > limit:
                raise DepsError("dependency input too large", f"{what} at {path} exceeds {limit} bytes "
                                "(environment.max_input_bytes)")
            files[rel] = f"{sha256_file(full)}:{oct(full.stat().st_mode & 0o111)}"
    return files, total


@dataclass
class Plan:
    recipe: Recipe
    adjustments: list[str]
    material: dict[str, Any]
    key: str
    project_rel: str
    sources: list[tuple[str, Path]]  # (path under the entry's tree root, source)

    @property
    def name(self) -> str:
        return f"{self.recipe.name}-{self.key[:40]}"


def install_env(recipe: Recipe) -> dict[str, str]:
    return {k: os.environ[k] for k in recipe.env_passthrough if k in os.environ}


def _toolchain(recipe: Recipe, checkout: Path, env: dict[str, str]) -> list[str]:
    versions = []
    for argv in recipe.toolchain:
        try:
            proc = subprocess.run(argv, cwd=checkout, env=env, capture_output=True, text=True, timeout=60)
        except FileNotFoundError as exc:
            raise DepsError("toolchain missing", f"{argv[0]} is not on the controller's PATH "
                            f"({env.get('PATH', '<unset>')}); the {recipe.name} recipe needs it", recipe.name) from exc
        except (OSError, subprocess.TimeoutExpired) as exc:
            raise DepsError("toolchain probe failed", f"`{' '.join(argv)}` could not run: {type(exc).__name__}: {exc}",
                            recipe.name) from exc
        if proc.returncode != 0:
            raise DepsError("toolchain probe failed", f"`{' '.join(argv)}` exited {proc.returncode}: "
                            f"{(proc.stderr or proc.stdout).strip()[-300:]}", recipe.name)
        versions.append(proc.stdout.strip())
    return versions


def plan(recipe: Recipe, adjustments: list[str], repo: Path, checkout: Path, max_bytes: int) -> Plan:
    env = install_env(recipe)
    inputs, sources, total = {}, [], 0
    specs = file_dependencies(checkout) if recipe.file_dependencies else []
    depth = max((len([p for p in s.split("/") if p == ".."]) for s in specs if s.startswith("..")), default=0)
    project_rel = posixpath.join(*([UP_DIR] * max(depth - 1, 0)), PROJECT_DIR)
    # A pnpm workspace installs every member from the one lockfile, so each member's manifest is an install input:
    # without it pnpm installs the root importer alone and no member gets its own dependencies.
    members = pnpm_workspace_members(checkout) if recipe.when_file == "pnpm-lock.yaml" else []
    member_inputs = [posixpath.join(m, "package.json") for m in members]
    for rel in [*recipe.inputs, *member_inputs, *[s for s in specs if not s.startswith("..")]]:
        rel = _safe_rel(rel, f"{recipe.name} input")
        source = checkout / rel
        if not source.exists():
            continue
        inputs[rel], size = _content(source, max_bytes - total, f"{recipe.name} input {rel}")
        total += size
        sources.append((posixpath.join(project_rel, rel), source))
    external = {}
    for spec in (s for s in specs if s.startswith("..")):
        dest = posixpath.normpath(posixpath.join(project_rel, spec))
        if dest.startswith("..") or dest == project_rel or dest.startswith(project_rel + "/") \
                or project_rel.startswith(dest + "/"):
            raise DepsError("file dependency layout", f"the file dependency {spec} cannot be placed beside the "
                            f"project inside the cache entry ({dest})", recipe.name)
        source = (repo / spec).resolve()
        if not source.exists():
            raise DepsError("external dependency missing", f"the file dependency {spec} does not exist next to "
                            f"{repo} ({source})", recipe.name)
        external[spec], size = _content(source, max_bytes - total, f"file dependency {spec}")
        total += size
        sources.append((dest, source))
    material = {"cache_format": CACHE_FORMAT, "recipe": recipe.name, "argv": recipe.argv, "tree": recipe.tree,
                "link": recipe.link, "env_passthrough": sorted(recipe.env_passthrough),
                "platform": platform.platform(), "machine": platform.machine(),
                "toolchain": _toolchain(recipe, checkout, env), "inputs": inputs, "external": external}
    if members:  # only a workspace's key changes; every other project's entry stays exactly as it was
        material["workspace_members"] = members
    return Plan(recipe, adjustments, material, sha256_json(material).split(":", 1)[1], project_rel, sources)


@contextmanager
def locked(path: Path, blocking: bool = True) -> Iterator[float]:
    """The per-entry population lock. Non-blocking raises BlockingIOError while another process holds it."""
    path.parent.mkdir(parents=True, exist_ok=True)
    with open(path, "a+") as handle:
        started = time.time()
        fcntl.flock(handle.fileno(), fcntl.LOCK_EX | (0 if blocking else fcntl.LOCK_NB))
        try:
            yield time.time() - started
        finally:
            fcntl.flock(handle.fileno(), fcntl.LOCK_UN)


def ready(entry: Path, key: str) -> dict[str, Any] | None:
    """The entry's READY record when it is complete for exactly this key; None for absent, partial or foreign."""
    marker = entry / READY
    if not marker.is_file():
        return None
    try:
        record = read_json(marker)
    except (OSError, ValueError):
        return None
    return record if record.get("key") == key and (entry / "tree").is_dir() else None


def _freeze(root: Path) -> int:
    """Remove write permission everywhere under root (keeping execute bits). Returns files left writable because
    they share an inode with something outside the entry."""
    shared = 0
    for dirpath, _dirnames, filenames in os.walk(root, topdown=False):
        for name in filenames:
            path = os.path.join(dirpath, name)
            info = os.lstat(path)
            if stat.S_ISLNK(info.st_mode):
                continue
            if info.st_nlink > 1:
                shared += 1
                continue
            os.chmod(path, stat.S_IMODE(info.st_mode) & ~0o222)
        os.chmod(dirpath, stat.S_IMODE(os.lstat(dirpath).st_mode) & ~0o222)
    return shared


def remove_entry(entry: Path, entries: Path) -> None:
    from .workspace import remove_tree

    if entry.resolve().parent != entries.resolve():
        raise BuildctlError(f"refusing to remove {entry}: not a dependency cache entry under {entries}")
    remove_tree(entry)


def _copy(source: Path, dest: Path) -> None:
    dest.parent.mkdir(parents=True, exist_ok=True)
    if source.is_dir():
        shutil.copytree(source, dest, symlinks=True, ignore=lambda _d, names: [n for n in names if n in _NOT_COPIED])
    else:
        shutil.copy2(source, dest)


def ensure(cache_root: Path, work: Plan, run_dir: Path) -> dict[str, Any]:
    """A READY entry for this plan: found, waited for, or populated here exactly once."""
    entries = cache_root / "entries"
    entry = entries / work.name
    record = {"entry": str(entry), "key": work.key}
    if ready(entry, work.key):
        return {**record, "cache": "hit", "waited_seconds": 0.0}
    with locked(cache_root / "locks" / f"{work.name}.lock") as waited:
        if ready(entry, work.key):
            return {**record, "cache": "hit", "waited_seconds": round(waited, 3)}
        if entry.exists() or entry.is_symlink():
            remove_entry(entry, entries)  # a population that died before READY, or a corrupt entry
            record["removed_partial"] = True
        try:
            return {**record, **_populate(entry, work, run_dir), "waited_seconds": round(waited, 3)}
        except OSError as exc:  # disk full, permissions: the partial entry must not survive to look like a cache
            remove_entry(entry, entries)
            raise DepsError("dependency cache write failed", f"populating {entry} failed: {type(exc).__name__}: "
                            f"{exc}", work.recipe.name) from exc
        except DepsError:
            remove_entry(entry, entries)
            raise


def _populate(entry: Path, work: Plan, run_dir: Path) -> dict[str, Any]:
    project = entry / "tree" / work.project_rel
    project.mkdir(parents=True)
    for dest, source in work.sources:
        _copy(source, entry / "tree" / dest)
    recipe = work.recipe
    out_log, err_log = run_dir / f"deps-{recipe.name}.out.log", run_dir / f"deps-{recipe.name}.err.log"
    started = time.time()
    outcome = run_owned(recipe.argv, cwd=project, stdout_path=out_log, stderr_path=err_log, env=install_env(recipe),
                        deadline_ts=started + recipe.timeout_seconds, on_start=lambda *_: None)
    ran = outcome.exit_code == 0 and not outcome.timed_out and not outcome.launch_error
    if not ran or not (project / recipe.tree).is_dir():
        from .verification import first_error

        tail = "".join(log.read_text(errors="replace") for log in (err_log, out_log) if log.is_file())[-1500:]
        why = (f"exited 0 but produced no {recipe.tree}" if ran else "timed out" if outcome.timed_out
               else f"could not start: {outcome.launch_error}" if outcome.launch_error
               else f"exited {outcome.exit_code}")
        error = first_error(err_log, out_log)
        raise DepsError("dependency install failed",
                        f"`{' '.join(recipe.argv)}` {why}" + (f"; first error: {error}" if error else "")
                        + f"; log: {err_log}; tail: {tail[-600:]}", recipe.name, first_error=error, tail=tail,
                        log=str(err_log), exit_code=outcome.exit_code, timed_out=outcome.timed_out)
    seconds = round(time.time() - started, 1)
    for log in (out_log, err_log):
        shutil.copy2(log, entry / log.name)
    atomic_write_json(entry / "material.json", work.material)
    shared = _freeze(entry / "tree")
    atomic_write_json(entry / READY, {"key": work.key, "recipe": recipe.name, "argv": recipe.argv,
                                      "populated_at": utc_now(), "install_seconds": seconds, "shared_inodes": shared})
    for name in (out_log.name, err_log.name, "material.json", READY):
        os.chmod(entry / name, 0o444)
    os.chmod(entry, 0o555)
    return {"cache": "populated", "install_seconds": seconds, "shared_inodes": shared, "log": str(err_log)}


def link(entry: Path, work: Plan, checkout: Path) -> str:
    """Give the checkout the entry's tree. `children` keeps the checkout's directory writable (tools put caches in
    node_modules/.cache) while every installed package stays a link into the write-protected entry.

    In a pnpm workspace each member's own tree is given too, and a link from any tree to a workspace member is
    pointed at that member in the checkout: the entry holds only the members' manifests, and the candidate's own
    code is what a check must import."""
    project = entry / "tree" / work.project_rel
    source = project / work.recipe.tree
    target = checkout / work.recipe.tree
    if target.exists() or target.is_symlink():
        return f"skipped: the candidate ships its own {work.recipe.tree}"
    target.parent.mkdir(parents=True, exist_ok=True)
    if work.recipe.link == "tree":
        target.symlink_to(source, target_is_directory=True)
        return "tree"
    members = work.material.get("workspace_members") or []
    _link_children(source, target, project, checkout, members)
    for member in members:
        member_tree = project / member / work.recipe.tree
        member_target = checkout / member / work.recipe.tree
        if not member_tree.is_dir() or member_target.exists() or member_target.is_symlink():
            continue
        _link_children(member_tree, member_target, project, checkout, members)
    return "children" if not members else f"children+{len(members)} workspace members"


def _link_children(source: Path, target: Path, project: Path, checkout: Path, members: list[str]) -> None:
    """One writable directory of links into `source`. A link that resolves to a workspace member inside the entry is
    re-pointed at that member in the checkout; scope folders (`@scope/`) are walked so their links are too."""
    real_project = os.path.realpath(project)
    target.mkdir(parents=True)
    for child in sorted(os.listdir(source)):
        path = source / child
        if child.startswith("@") and path.is_dir() and not path.is_symlink() and members:
            _link_children(path, target / child, project, checkout, members)
            continue
        if members and path.is_symlink():
            real = os.path.realpath(path)
            if real.startswith(real_project + os.sep):
                rel = Path(real).relative_to(real_project).as_posix()
                if rel in members:
                    (target / child).symlink_to(checkout / rel, target_is_directory=True)
                    continue
        (target / child).symlink_to(path)


def cache_root_for(config: Any, env_policy: dict[str, Any]) -> Path:
    value = env_policy.get("cache_root")
    root = Path(value).expanduser() if value else Path(config.state_root) / "dep-cache"
    if not root.is_absolute():
        raise DepsError("invalid cache root", f"environment.cache_root must be an absolute path, not {value!r}")
    return root


def prepare(ctrl: Any, task: dict[str, Any], policy: Any, contract: dict[str, Any], repo: Path, checkout: Path,
            run_dir: Path) -> Prepared:
    env_policy = policy.data["environment"]
    details: dict[str, Any] = {"recipes": []}  # stable: part of the environment fingerprint
    record: dict[str, Any] = {"started_at": utc_now(), "recipes": []}  # volatile: cache hits, timings, logs
    run_dir.mkdir(parents=True, exist_ok=True)
    try:
        cache_root = cache_root_for(ctrl.config, env_policy)
        resolved = [("", recipe, adjustments) for recipe, adjustments in resolve(env_policy, repo, checkout)]
        if not _named_recipes(env_policy, repo):
            for sub in nested_projects(checkout):
                resolved += [(sub, recipe, adjustments)
                             for recipe, adjustments in resolve(env_policy, repo / sub, checkout / sub)]
        if not resolved:
            details["note"] = "the candidate has no dependency lockfile or project recipe; nothing to install"
        for sub, recipe, adjustments in resolved:
            # A subproject is prepared exactly like a repository of its own, rooted at its folder.
            sub_repo, sub_checkout = (repo / sub, checkout / sub) if sub else (repo, checkout)
            sub_run = run_dir / ("deps-" + sub.replace("/", "_")) if sub else run_dir
            sub_run.mkdir(parents=True, exist_ok=True)
            work = plan(recipe, adjustments, sub_repo, sub_checkout,
                        int(env_policy.get("max_input_bytes", DEFAULT_MAX_INPUT_BYTES)))
            outcome = ensure(cache_root, work, sub_run)
            linked = link(Path(outcome["entry"]), work, sub_checkout)
            where = {"dir": sub} if sub else {}  # a root project's record (and fingerprint) is unchanged
            details["recipes"].append({"recipe": recipe.name, "argv": recipe.argv, "adjustments": adjustments,
                                       "key": work.key, "tree": recipe.tree, "linked": linked, **where})
            record["recipes"].append({**outcome, "recipe": recipe.name, "linked": linked, **where})
    except DepsError as exc:
        record["error"] = {"cause": exc.cause, "recipe": exc.recipe, "message": str(exc)}
        atomic_write_json(run_dir / "dependencies.json", record)
        profiles = [exc.recipe] if exc.recipe else ["dependencies"]
        return Prepared(details, f"preparing the candidate's dependencies failed ({exc.cause}): {exc}",
                        {"kind": "environment_setup", "profiles": profiles, "cause": exc.cause,
                         **{k: v for k, v in exc.facts.items() if k != "tail"}})
    atomic_write_json(run_dir / "dependencies.json", record)
    return Prepared(details)
