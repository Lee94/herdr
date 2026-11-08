export const workspaceBackend = String.raw`
import hashlib
import json
import os
import re
import subprocess
import sys
import uuid
from pathlib import Path

META = ".herdr-workspace.json"
LOCK = ".herdr-workspace-lock"
RULES = ("AGENTS.md", "CLAUDE.md")


def git(folder, *args):
    result = subprocess.run(["git", "-C", str(folder), *args], capture_output=True, text=True)
    if result.returncode:
        raise ValueError((result.stderr or result.stdout).strip() or "Git command failed")
    return result.stdout.strip()


def absolute(value):
    expanded = os.path.expanduser(value)
    if not Path(expanded).is_absolute():
        raise ValueError("Use an absolute path or ~/path: " + value)
    return Path(os.path.abspath(expanded))


def alias_valid(value):
    return bool(value) and value not in (".", "..") and not re.search(r'[\\/<>:"|?*\x00-\x1f]', value) and not value.endswith((".", " ")) and value.casefold() not in {s.casefold() for s in (*RULES, META, LOCK)} and not re.match(r"^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)", value, re.I)


def save(ws):
    root = Path(ws["rootPath"])
    tmp = root / (META + ".tmp-" + uuid.uuid4().hex)
    try:
        with tmp.open("x", encoding="utf-8") as stream:
            json.dump(ws, stream, ensure_ascii=False, indent=2)
            stream.write("\n")
        os.replace(tmp, root / META)
    finally:
        if tmp.exists():
            tmp.unlink()


def load(request):
    root = absolute(request["rootPath"])
    if root.is_symlink() or not root.is_dir():
        raise ValueError("Workspace root is missing or is a symlink")
    root = root.resolve(strict=True)
    meta = root / META
    if meta.is_symlink():
        raise ValueError("Workspace metadata must not be a symlink")
    ws = json.loads(meta.read_text(encoding="utf-8"))
    if ws.get("kind") != "multi" or not ws.get("id") or (request["action"] != "import" and ws["id"] != request["id"]) or Path(ws["rootPath"]) != root:
        raise ValueError("Workspace identity does not match its directory")
    aliases = set()
    for project in ws["projects"]:
        alias = project["alias"]
        if not alias_valid(alias) or alias.casefold() in aliases or Path(project["path"]) != root / alias:
            raise ValueError("Invalid project path in workspace metadata")
        aliases.add(alias.casefold())
        if project.get("type") != ("symlink" if ws["mode"] == "link" else "worktree"):
            raise ValueError("Invalid project type in workspace metadata")
    ws["machine"] = request.get("machine")
    return ws


def digest(text):
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def instructions(ws):
    lines = ["# Workspace: " + ws["name"], "", "This file is managed by Herdr. Edit descriptions in the workspace dialog.", ""]
    if ws.get("description"):
        lines.extend([ws["description"], ""])
    lines.append("Projects:")
    for project in ws["projects"]:
        if project["status"] != "ready":
            lines.append("- " + project["alias"] + ": NOT AVAILABLE. Do not modify until workspace setup succeeds.")
            continue
        detail = "- " + project["alias"] + ": ./" + project["alias"] + "; actual path: " + project["realPath"]
        if project.get("description"):
            detail += "; purpose: " + project["description"]
        if project.get("branch"):
            detail += "; branch: " + project["branch"]
        lines.append(detail)
    lines.extend(["", "Before modifying a project, read and follow its own applicable instruction files, including when entering through a symlink.", "Run Git commands inside each Git project separately. Non-Git folders have no Git operations."])
    if ws["mode"] == "link":
        lines.append("Project entries are symlinks. Changes through them directly modify the original projects; they are not isolated copies.")
    else:
        lines.append("Modify the worktrees inside this workspace, not their original source checkouts.")
    return "\n".join(lines) + "\n"


def write_rules(ws, strict=True):
    root = Path(ws["rootPath"])
    text = instructions(ws)
    for name in RULES:
        dest = root / name
        if os.path.lexists(dest):
            if dest.is_symlink() or not dest.is_file() or digest(dest.read_text(encoding="utf-8")) != ws.get("ruleHashes", {}).get(name):
                message = name + " was changed outside Herdr; preserve your edits before regenerating it"
                if strict:
                    raise ValueError(message)
                ws["warning"] = message + ". Instruction files were kept; review their project list before using the workspace."
                save(ws)
                return
    ws.pop("warning", None)
    for name in RULES:
        dest = root / name
        mode = "w" if os.path.lexists(dest) else "x"
        with dest.open(mode, encoding="utf-8", newline="\n") as stream:
            stream.write(text)
        ws.setdefault("ruleHashes", {})[name] = digest(text)
        save(ws)


def common_dir(folder):
    return str(Path(git(folder, "rev-parse", "--path-format=absolute", "--git-common-dir")).resolve())


def verify(project):
    dest = Path(project["path"])
    if project["type"] == "symlink":
        if not dest.is_symlink() or os.readlink(dest) != project["realPath"]:
            raise ValueError("Project entry is no longer the expected symlink")
        if not dest.is_dir() or str(dest.resolve()) != project["realPath"]:
            raise ValueError("Symlink target is missing or has moved")
    else:
        if dest.is_symlink() or not dest.is_dir():
            raise ValueError("Worktree directory is missing or has been replaced")
        if str(Path(git(dest, "rev-parse", "--show-toplevel")).resolve()) != str(dest.resolve()) or common_dir(dest) != project["commonDir"]:
            raise ValueError("Project entry is not the expected repository worktree")
        registered = git(dest, "worktree", "list", "--porcelain", "-z").split("\0")
        if "worktree " + str(dest.resolve()) not in registered:
            raise ValueError("Directory is not a registered worktree")


def prepare(request):
    name = str(request.get("name", "")).strip()
    if not name:
        raise ValueError("Workspace name is required")
    mode = request.get("mode")
    if mode not in ("link", "worktree"):
        raise ValueError("Choose symlinks or worktrees")
    if not request.get("projects"):
        raise ValueError("Add at least one project")
    ws_id = uuid.uuid4().hex
    slug = re.sub(r"[^a-zA-Z0-9_-]+", "-", name).strip("-")[:48] or "workspace"
    storage = absolute(request.get("storagePath") or "~/.local/share/herdr/workspaces").resolve()
    root = storage / (slug + "-" + ws_id[:12])
    projects = []
    aliases = set()
    sources = set()
    for item in request["projects"]:
        alias = str(item.get("alias", "")).strip()
        if not alias_valid(alias) or alias.casefold() in aliases:
            raise ValueError("Invalid, reserved or duplicate project alias: " + alias)
        aliases.add(alias.casefold())
        source_text = str(item.get("sourcePath", "")).strip()
        if not source_text:
            raise ValueError("Source folder is required for " + alias)
        source = absolute(source_text).resolve(strict=True)
        if not source.is_dir():
            raise ValueError("Source is not a directory: " + str(source))
        if root == source or source in root.parents:
            raise ValueError("Workspace storage cannot be inside a linked project")
        project = {"alias": alias, "description": str(item.get("description", "")).strip(), "sourcePath": str(source), "realPath": str(source) if mode == "link" else str(root / alias), "path": str(root / alias), "type": "symlink" if mode == "link" else "worktree", "status": "pending", "error": "", "owned": False}
        source_key = str(source)
        if mode == "worktree":
            top = Path(git(source, "rev-parse", "--show-toplevel")).resolve()
            project["sourcePath"] = str(top)
            project["commonDir"] = common_dir(top)
            source_key = project["commonDir"]
            branch = str(item.get("branch") or request.get("branch", "")).strip()
            git(top, "check-ref-format", "--branch", branch)
            if branch.startswith("-"):
                raise ValueError("Branch name cannot start with '-'")
            existing = bool(item.get("existingBranch"))
            base = str(item.get("base") or "HEAD").strip()
            git(top, "rev-parse", "--verify", "--end-of-options", ("refs/heads/" + branch if existing else base) + "^{commit}")
            if not existing:
                refs = git(top, "for-each-ref", "--format=%(refname)", "refs/heads/" + branch).splitlines()
                if "refs/heads/" + branch in refs:
                    raise ValueError("Branch already exists; select 'Use existing branch': " + branch)
            checked_out = git(top, "worktree", "list", "--porcelain", "-z").split("\0")
            if "branch refs/heads/" + branch in checked_out:
                raise ValueError("Branch is already checked out in another worktree: " + branch)
            project.update({"branch": branch, "base": base, "existingBranch": existing})
        if source_key in sources:
            raise ValueError("Project repository or directory was added twice: " + str(source))
        sources.add(source_key)
        projects.append(project)
    storage.mkdir(parents=True, exist_ok=True)
    root.mkdir(mode=0o700)
    ws = {"id": ws_id, "kind": "multi", "key": "multi:" + ws_id, "name": name, "description": str(request.get("description", "")).strip(), "machine": request.get("machine"), "mode": mode, "rootPath": str(root), "path": str(root), "projects": projects, "status": "incomplete", "ruleHashes": {}}
    save(ws)
    return ws


def apply(ws):
    if ws.get("status") == "cleaning":
        raise ValueError("Workspace cleanup has started; finish cleanup before opening it")
    for project in ws["projects"]:
        try:
            dest = Path(project["path"])
            if project["status"] == "ready" or project.get("owned"):
                verify(project)
            elif os.path.lexists(dest):
                if project["status"] != "creating":
                    raise ValueError("Project path already exists; it will not be overwritten")
                verify(project)
                if project["type"] == "worktree" and git(dest, "symbolic-ref", "--short", "HEAD") != project["branch"]:
                    raise ValueError("Interrupted worktree creation has a different branch")
                project["owned"] = True
            else:
                project["status"] = "creating"
                save(ws)
                if project["type"] == "symlink":
                    source = Path(project["realPath"])
                    if not source.is_dir() or str(source.resolve()) != project["realPath"]:
                        raise ValueError("Source directory is missing or has moved")
                    os.symlink(project["realPath"], dest, target_is_directory=True)
                elif project["existingBranch"]:
                    git(project["sourcePath"], "worktree", "add", "--", str(dest), project["branch"])
                else:
                    git(project["sourcePath"], "worktree", "add", "-b", project["branch"], "--", str(dest), project["base"])
                project["owned"] = True
                verify(project)
            project.update({"status": "ready", "error": ""})
        except Exception as error:
            status = "creating" if project["status"] == "creating" and not project.get("owned") else "failed"
            project.update({"status": status, "error": str(error)})
        save(ws)
    ws["status"] = "ready" if all(p["status"] == "ready" for p in ws["projects"]) else "incomplete"
    save(ws)
    write_rules(ws, strict=False)
    return ws


def inspect(ws):
    if ws.get("status") == "cleaning":
        return ws
    for project in ws["projects"]:
        if project.get("owned"):
            try:
                verify(project)
                project.update({"status": "ready", "error": ""})
            except Exception as error:
                project.update({"status": "failed", "error": str(error)})
    ws["status"] = "ready" if all(p["status"] == "ready" for p in ws["projects"]) else "incomplete"
    save(ws)
    write_rules(ws, strict=False)
    return ws


def repair_link(ws, request):
    if ws["mode"] != "link" or ws.get("status") == "cleaning":
        raise ValueError("Only an active symlink workspace can repair project links")
    project = next((p for p in ws["projects"] if p["alias"] == request.get("alias")), None)
    if not project:
        raise ValueError("Project not found")
    source_text = str(request.get("sourcePath", "")).strip()
    if not source_text:
        raise ValueError("Source folder is required")
    source = absolute(source_text).resolve(strict=True)
    if not source.is_dir():
        raise ValueError("Source is not a directory")
    root = Path(ws["rootPath"])
    if source == root or source in root.parents or root in source.parents:
        raise ValueError("A linked project and the workspace root cannot contain each other")
    if any(p is not project and p["realPath"] == str(source) for p in ws["projects"]):
        raise ValueError("Project directory was added twice")
    dest = Path(project["path"])
    if os.path.lexists(dest):
        if not project.get("owned") or not dest.is_symlink() or os.readlink(dest) not in (project["realPath"], str(source)):
            raise ValueError("Project entry was replaced; it will not be overwritten")
    tmp = root / (META + ".link-" + uuid.uuid4().hex)
    try:
        os.symlink(str(source), tmp, target_is_directory=True)
        os.replace(tmp, dest)
    finally:
        if tmp.is_symlink():
            tmp.unlink()
    project.update({"sourcePath": str(source), "realPath": str(source), "status": "ready", "error": "", "owned": True})
    ws["status"] = "ready" if all(p["status"] == "ready" for p in ws["projects"]) else "incomplete"
    save(ws)
    write_rules(ws, strict=False)
    return ws


def cleanup(ws):
    root = Path(ws["rootPath"])
    allowed = {META, LOCK, *RULES, *(p["alias"] for p in ws["projects"])}
    extra = [p.name for p in root.iterdir() if p.name not in allowed]
    if extra:
        raise ValueError("Workspace contains additional files; preserve them before cleanup: " + ", ".join(extra))
    for name in RULES:
        rule = root / name
        if os.path.lexists(rule) and (rule.is_symlink() or not rule.is_file() or digest(rule.read_text(encoding="utf-8")) != ws.get("ruleHashes", {}).get(name)):
            raise ValueError("Preserve externally edited " + name + " before cleanup")
    for project in ws["projects"]:
        dest = Path(project["path"])
        if not os.path.lexists(dest):
            continue
        if not project.get("owned"):
            raise ValueError("Project path was not recorded as created by this workspace: " + project["alias"] + ". If creation was interrupted, run Retry setup first.")
        if project["type"] == "symlink":
            if not dest.is_symlink() or os.readlink(dest) != project["realPath"]:
                raise ValueError("Project symlink has been replaced: " + project["alias"])
        else:
            verify(project)
            if git(dest, "status", "--porcelain", "--untracked-files=all"):
                raise ValueError("Worktree has uncommitted or untracked files: " + project["alias"])
    ws["status"] = "cleaning"
    save(ws)
    for project in ws["projects"]:
        dest = Path(project["path"])
        if os.path.lexists(dest):
            if project["type"] == "symlink":
                dest.unlink()
            else:
                git(project["sourcePath"], "worktree", "remove", "--", str(dest))
        project.update({"status": "removed", "owned": False, "error": ""})
        save(ws)
    for name in RULES:
        rule = root / name
        if rule.exists():
            rule.unlink()
    return {"deleted": True, "id": ws["id"], "rootPath": str(root)}


def main(request):
    if request["action"] == "prepare":
        return prepare(request)
    ws = load(request)
    root = Path(ws["rootPath"])
    lock = root / LOCK
    if lock.is_symlink() or (lock.exists() and not lock.is_file()):
        raise ValueError("Workspace lock was replaced: " + str(lock))
    handle = lock.open("a+b")
    try:
        if os.name == "nt":
            import msvcrt
            if lock.stat().st_size == 0:
                handle.write(b"0")
                handle.flush()
            handle.seek(0)
            msvcrt.locking(handle.fileno(), msvcrt.LK_NBLCK, 1)
        else:
            import fcntl
            fcntl.flock(handle.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
    except OSError:
        handle.close()
        raise ValueError("Another operation is using this workspace; retry after it finishes")
    try:
        ws = load(request)
        if request["action"] == "apply":
            return apply(ws)
        if request["action"] in ("inspect", "import"):
            return inspect(ws)
        if request["action"] == "repair-link":
            return repair_link(ws, request)
        if request["action"] == "update":
            if ws.get("status") == "cleaning":
                raise ValueError("Finish workspace cleanup before editing")
            name = str(request.get("name", "")).strip()
            if not name:
                raise ValueError("Workspace name is required")
            ws["name"] = name
            ws["description"] = str(request.get("description", "")).strip()
            purposes = request.get("purposes", {})
            for project in ws["projects"]:
                project["description"] = str(purposes.get(project["alias"], project["description"])).strip()
            write_rules(ws)
            save(ws)
            return ws
        if request["action"] == "cleanup":
            result = cleanup(ws)
            try:
                (root / META).unlink()
                if os.name == "nt":
                    handle.close()
                lock.unlink()
                root.rmdir()
            except OSError:
                save(ws)
                raise ValueError("The workspace directory could not be removed. Its metadata was preserved; check for additional files and retry cleanup.")
            return result
        raise ValueError("Unknown workspace action")
    finally:
        handle.close()


try:
    print(json.dumps({"workspace": main(json.loads(sys.argv[1]))}, ensure_ascii=False))
except Exception as error:
    print(json.dumps({"error": str(error)}, ensure_ascii=False))
    sys.exit(1)
`;
