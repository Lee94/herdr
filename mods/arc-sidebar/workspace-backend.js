export const workspaceBackend = String.raw`
import hashlib
import json
import os
import re
import subprocess
import sys
import uuid
from pathlib import Path

sys.stdout.reconfigure(encoding="utf-8")
sys.stderr.reconfigure(encoding="utf-8")

META = ".herdr-workspace.json"
LOCK = ".herdr-workspace-lock"
RULES = ("CLAUDE.md", "AGENTS.md")
# The text is in CLAUDE.md and AGENTS.md is a link to it, so the two never
# hold two copies. Where no link can be made (Windows without that right),
# AGENTS.md is a file that imports CLAUDE.md instead. Workspaces made before
# 2026-12-04 have it the other way round; write_rules turns them over.
AGENTS_IMPORT = "@CLAUDE.md\n"


def git(folder, *args):
    result = subprocess.run(["git", "-C", str(folder), *args], capture_output=True, text=True)
    if result.returncode:
        raise ValueError((result.stderr or result.stdout).strip() or "Git 命令失败")
    return result.stdout.strip()


def absolute(value):
    expanded = os.path.expanduser(value)
    if not Path(expanded).is_absolute():
        raise ValueError("请使用绝对路径或 ~/path：" + value)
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
        raise ValueError("工作区根目录不存在，或它本身是软链接")
    root = root.resolve(strict=True)
    meta = root / META
    if meta.is_symlink():
        raise ValueError("工作区元数据不能是软链接")
    ws = json.loads(meta.read_text(encoding="utf-8"))
    if ws.get("kind") != "multi" or not ws.get("id") or (request["action"] != "import" and ws["id"] != request["id"]) or Path(ws["rootPath"]) != root:
        raise ValueError("工作区身份与目录不匹配")
    aliases = set()
    for project in ws["projects"]:
        alias = project["alias"]
        if not alias_valid(alias) or alias.casefold() in aliases or Path(project["path"]) != root / alias:
            raise ValueError("工作区元数据中的项目路径无效")
        aliases.add(alias.casefold())
        if project.get("type") != ("symlink" if ws["mode"] == "link" else "worktree"):
            raise ValueError("工作区元数据中的项目类型无效")
    ws["machine"] = request.get("machine")
    # Workspaces made before descriptions were dropped still carry them.
    ws.pop("description", None)
    for project in ws["projects"]:
        project.pop("description", None)
    return ws


def digest(text):
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def instructions(ws):
    lines = ["# 工作区：" + ws["name"], "", "本文件由 Herdr 管理，会被重新生成。", "", "项目："]
    for project in ws["projects"]:
        if project["status"] != "ready":
            lines.append("- " + project["alias"] + "：尚未就绪。工作区创建成功之前不要修改。")
            continue
        detail = "- " + project["alias"] + "：./" + project["alias"] + "；实际路径：" + project["realPath"]
        if project.get("branch"):
            detail += "；分支：" + project["branch"]
        lines.append(detail)
    lines.extend(["", "修改某个项目之前，请先读取并遵循该项目自身适用的指令文件；通过软链接进入时也同样如此。", "Git 命令应在各个 Git 项目目录内分别执行。非 Git 文件夹没有 Git 操作。"])
    if ws["mode"] == "link":
        lines.append("项目条目是软链接。通过它们修改会直接修改原项目，它们不是隔离副本。")
        stay = "项目条目指向原始检出目录，切换分支会同时改变原项目，以及其他正在使用它的终端。"
    else:
        lines.append("请修改本工作区中的工作树，不要修改它们的原始检出目录。")
        stay = "各项目须保持在上面列出的分支上。"
    # Herdr owns the folders and the branch each one is on: an agent that moves
    # them leaves the workspace's record and the sidebar pointing elsewhere.
    lines.extend([
        "",
        "## 禁止的操作",
        "",
        "本工作区的目录结构和各项目所在的分支由 Herdr 管理。在本工作区中不要执行以下操作：",
        "",
        "- 切换分支或检出其他提交，例如 git switch、git checkout <分支或提交>、git checkout -b。" + stay,
        "- 新建、移动或删除工作树，例如 git worktree add、git worktree move、git worktree remove；也不要使用 Agent 工具自带的新建工作树功能。",
        "- 重命名或删除各项目当前所在的分支。",
        "- 在工作区根目录中新建、删除或替换项目条目，或修改 " + META + "。",
        "",
        "用 git restore 或 git checkout -- <文件> 恢复文件不受此限制。",
        "这些限制优先于各项目自身指令文件中的相应要求（例如要求开始工作前先新建分支或工作树）。",
        "任务确实需要上述操作时，先停下来向用户说明；需要新的工作树或其他文件夹时，请用户通过 Herdr 侧边栏或 herdr-workspace 命令操作。",
    ])
    return "\n".join(lines) + "\n"


# A rule file as Herdr last left it, or missing.
def rule_intact(ws, name):
    dest = Path(ws["rootPath"]) / name
    if not os.path.lexists(dest):
        return True
    if dest.is_symlink():
        # The second pair is the link older workspaces have, CLAUDE.md to AGENTS.md.
        return (name, os.readlink(dest)) in (("AGENTS.md", "CLAUDE.md"), ("CLAUDE.md", "AGENTS.md"))
    return dest.is_file() and digest(dest.read_text(encoding="utf-8")) == ws.get("ruleHashes", {}).get(name)


# Puts a file in place of whatever is at dest, a link included: opening a
# link to write would write into the file it points to.
def replace_file(dest, text):
    tmp = dest.parent / (META + ".rule-" + uuid.uuid4().hex)
    try:
        with tmp.open("x", encoding="utf-8", newline="\n") as stream:
            stream.write(text)
        os.replace(tmp, dest)
    finally:
        if tmp.exists():
            tmp.unlink()


def write_rules(ws, strict=True):
    root = Path(ws["rootPath"])
    for name in RULES:
        if not rule_intact(ws, name):
            message = name + " 在 Herdr 之外被修改；重新生成前请先处理这些编辑"
            if strict:
                raise ValueError(message)
            ws["warning"] = message + "。指令文件已保留，使用前请核对其中的项目列表。"
            save(ws)
            return
    ws.pop("warning", None)
    hashes = ws.setdefault("ruleHashes", {})
    text = instructions(ws)
    # In an older workspace CLAUDE.md is a link to AGENTS.md, or a file that
    # imports it, and AGENTS.md still holds its text (and its hash) until the
    # link below replaces it.
    replace_file(root / "CLAUDE.md", text)
    hashes["CLAUDE.md"] = digest(text)
    save(ws)
    agents = root / "AGENTS.md"
    if agents.is_symlink():
        return
    tmp = root / (META + ".rule-" + uuid.uuid4().hex)
    try:
        os.symlink("CLAUDE.md", tmp)
        os.replace(tmp, agents)
        hashes.pop("AGENTS.md", None)
    except OSError:
        replace_file(agents, AGENTS_IMPORT)
        hashes["AGENTS.md"] = digest(AGENTS_IMPORT)
    finally:
        if tmp.is_symlink():
            tmp.unlink()
    save(ws)


def common_dir(folder):
    return str(Path(git(folder, "rev-parse", "--path-format=absolute", "--git-common-dir")).resolve())


def verify(project):
    dest = Path(project["path"])
    if project["type"] == "symlink":
        if not dest.is_symlink() or os.readlink(dest) != project["realPath"]:
            raise ValueError("项目条目已不再是预期的软链接")
        if not dest.is_dir() or str(dest.resolve()) != project["realPath"]:
            raise ValueError("软链接目标不存在或已移动")
    else:
        if dest.is_symlink() or not dest.is_dir():
            raise ValueError("工作树目录不存在或已被替换")
        if str(Path(git(dest, "rev-parse", "--show-toplevel")).resolve()) != str(dest.resolve()) or common_dir(dest) != project["commonDir"]:
            raise ValueError("项目条目不是预期仓库的工作树")
        registered = git(dest, "worktree", "list", "--porcelain", "-z").split("\0")
        if "worktree " + str(dest.resolve()) not in registered:
            raise ValueError("目录不是已注册的工作树")


def default_base(top):
    # The current branch's upstream, else the remote's default branch, as the
    # "新建工作区" window does for one folder (workspaces.js inspectRepo).
    for args in (("rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{upstream}"), ("symbolic-ref", "--short", "refs/remotes/origin/HEAD")):
        try:
            value = git(top, *args)
        except ValueError:
            continue
        if value:
            return value
    return "HEAD"


# One folder of a workspace, checked but not made yet. aliases and sources
# hold those taken already (casefolded aliases; real paths or Git common dirs).
def new_project(item, root, mode, branch, aliases, sources):
    alias = str(item.get("alias", "")).strip()
    if not alias_valid(alias) or alias.casefold() in aliases:
        raise ValueError("项目别名无效、保留或重复：" + alias)
    source_text = str(item.get("sourcePath", "")).strip()
    if not source_text:
        raise ValueError("需要源目录：" + alias)
    source = absolute(source_text).resolve(strict=True)
    if not source.is_dir():
        raise ValueError("源路径不是目录：" + str(source))
    if root == source or source in root.parents:
        raise ValueError("工作区存放目录不能位于被链接的项目内")
    if root in source.parents:
        raise ValueError("不能把工作区里的文件夹再加入工作区：" + str(source))
    project = {"alias": alias, "sourcePath": str(source), "realPath": str(source) if mode == "link" else str(root / alias), "path": str(root / alias), "type": "symlink" if mode == "link" else "worktree", "status": "pending", "error": "", "owned": False}
    # Who asked for this folder: "agent" for one added through herdr-workspace
    # or MCP. The sidebar shows it with a mark; a workspace made by hand has none.
    if item.get("origin"):
        project["origin"] = str(item["origin"])
    source_key = str(source)
    if mode == "worktree":
        try:
            top = Path(git(source, "rev-parse", "--show-toplevel")).resolve()
        except ValueError:
            raise ValueError(alias + " 不是 Git 仓库，无法新建 worktree：" + str(source))
        project["sourcePath"] = str(top)
        project["commonDir"] = common_dir(top)
        source_key = project["commonDir"]
        branch = str(item.get("branch") or branch or "").strip()
        git(top, "check-ref-format", "--branch", branch)
        if branch.startswith("-"):
            raise ValueError("分支名不能以 - 开头")
        refs = git(top, "for-each-ref", "--format=%(refname)", "refs/heads/" + branch).splitlines()
        # Not said either way: a branch that exists already is checked out.
        existing = ("refs/heads/" + branch) in refs if item.get("existingBranch") is None else bool(item.get("existingBranch"))
        # A project's own base (the "多个目录" side sends one per folder) comes before one said for the whole request.
        base = str(item.get("base") or default_base(top)).strip()
        try:
            git(top, "rev-parse", "--verify", "--end-of-options", ("refs/heads/" + branch if existing else base) + "^{commit}")
        except ValueError:
            raise ValueError(alias + " 没有分支 " + (branch if existing else base))
        if not existing and "refs/heads/" + branch in refs:
            raise ValueError("分支已存在：" + branch)
        checked_out = git(top, "worktree", "list", "--porcelain", "-z").split("\0")
        if "branch refs/heads/" + branch in checked_out:
            raise ValueError("分支已被其他工作树检出：" + branch)
        project.update({"branch": branch, "base": base, "existingBranch": existing})
    if source_key in sources:
        raise ValueError("项目仓库或目录被重复添加：" + str(source))
    aliases.add(alias.casefold())
    sources.add(source_key)
    return project


def source_key(project):
    return project.get("commonDir") if project["type"] == "worktree" else project["realPath"]


def prepare(request):
    name = str(request.get("name", "")).strip()
    if not name:
        raise ValueError("需要工作区名称")
    mode = request.get("mode")
    if mode not in ("link", "worktree"):
        raise ValueError("请选择链接目录或工作树")
    if not request.get("projects"):
        raise ValueError("请至少添加一个项目")
    ws_id = uuid.uuid4().hex
    slug = re.sub(r"[^a-zA-Z0-9_-]+", "-", name).strip("-")[:48] or "workspace"
    storage = absolute(request.get("storagePath") or "~/.local/share/herdr/workspaces").resolve()
    root = storage / (slug + "-" + ws_id[:12])
    branch = str(request.get("branch", "")).strip()
    aliases = set()
    sources = set()
    projects = [new_project({**item, "base": item.get("base") or request.get("base")}, root, mode, branch, aliases, sources) for item in request["projects"]]
    storage.mkdir(parents=True, exist_ok=True)
    root.mkdir(mode=0o700)
    ws = {"id": ws_id, "kind": "multi", "key": "multi:" + ws_id, "name": name, "machine": request.get("machine"), "mode": mode, "rootPath": str(root), "path": str(root), "projects": projects, "status": "incomplete", "ruleHashes": {}}
    if request.get("origin"):
        ws["origin"] = str(request["origin"])
    if mode == "worktree":
        ws["branch"] = branch
    save(ws)
    return ws


def apply(ws):
    if ws.get("status") == "cleaning":
        raise ValueError("工作区清理已开始；请先完成清理再打开")
    for project in ws["projects"]:
        try:
            dest = Path(project["path"])
            if project["status"] == "ready" or project.get("owned"):
                verify(project)
            elif os.path.lexists(dest):
                if project["status"] != "creating":
                    raise ValueError("项目路径已存在，不会覆盖")
                verify(project)
                if project["type"] == "worktree" and git(dest, "symbolic-ref", "--short", "HEAD") != project["branch"]:
                    raise ValueError("中断的工作树创建使用了不同的分支")
                project["owned"] = True
            else:
                project["status"] = "creating"
                save(ws)
                if project["type"] == "symlink":
                    source = Path(project["realPath"])
                    if not source.is_dir() or str(source.resolve()) != project["realPath"]:
                        raise ValueError("源目录不存在或已移动")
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
        raise ValueError("只有正在使用的链接工作区可以修复项目链接")
    project = next((p for p in ws["projects"] if p["alias"] == request.get("alias")), None)
    if not project:
        raise ValueError("找不到项目")
    source_text = str(request.get("sourcePath", "")).strip()
    if not source_text:
        raise ValueError("需要源目录")
    source = absolute(source_text).resolve(strict=True)
    if not source.is_dir():
        raise ValueError("源路径不是目录")
    root = Path(ws["rootPath"])
    if source == root or source in root.parents or root in source.parents:
        raise ValueError("链接的项目和工作区根目录不能互相包含")
    if any(p is not project and p["realPath"] == str(source) for p in ws["projects"]):
        raise ValueError("项目目录被重复添加")
    dest = Path(project["path"])
    if os.path.lexists(dest):
        if not project.get("owned") or not dest.is_symlink() or os.readlink(dest) not in (project["realPath"], str(source)):
            raise ValueError("项目条目已被替换，不会覆盖")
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


# Folders added to a workspace that exists: links, or worktrees on the
# workspace's branch (each from its repository's default base unless one is said).
def add_projects(ws, request):
    if ws.get("status") == "cleaning":
        raise ValueError("请先完成工作区清理再编辑")
    if not request.get("projects"):
        raise ValueError("请至少勾选一个文件夹")
    root = Path(ws["rootPath"])
    branch = str(request.get("branch") or ws.get("branch") or next((p.get("branch") for p in ws["projects"] if p.get("branch")), "")).strip()
    if ws["mode"] == "worktree" and not branch:
        raise ValueError("这个工作区没有记录分支名，无法新建 worktree")
    aliases = {p["alias"].casefold() for p in ws["projects"]}
    sources = {source_key(p) for p in ws["projects"]}
    added = [new_project(item, root, ws["mode"], branch, aliases, sources) for item in request["projects"]]
    for project in added:
        if os.path.lexists(project["path"]):
            raise ValueError("工作区里已有 " + project["alias"] + "，不会覆盖")
    if ws["mode"] == "worktree":
        ws["branch"] = branch
    ws["projects"].extend(added)
    save(ws)
    return apply(ws)


# Takes a folder out of a workspace: its link, or its worktree (the branch
# stays). A worktree with changes or files Git does not track is kept.
def remove_project(ws, request):
    if ws.get("status") == "cleaning":
        raise ValueError("请先完成工作区清理再编辑")
    project = next((p for p in ws["projects"] if p["alias"] == request.get("alias")), None)
    if not project:
        raise ValueError("找不到文件夹：" + str(request.get("alias", "")))
    alias = project["alias"]
    dest = Path(project["path"])
    if os.path.lexists(dest):
        if not project.get("owned"):
            raise ValueError(alias + " 的目录没有记录为由本工作区创建，不会删除。如果创建被中断，请先重试。")
        if project["type"] == "symlink":
            if not dest.is_symlink() or os.readlink(dest) != project["realPath"]:
                raise ValueError(alias + " 的软链接已被替换，不会删除")
            dest.unlink()
        else:
            verify(project)
            if git(dest, "status", "--porcelain", "--untracked-files=all"):
                raise ValueError(alias + " 的工作树有未提交或未跟踪的文件，请先处理")
            git(project["sourcePath"], "worktree", "remove", "--", str(dest))
    ws["projects"].remove(project)
    ws["status"] = "ready" if all(p["status"] == "ready" for p in ws["projects"]) else "incomplete"
    save(ws)
    write_rules(ws, strict=False)
    return ws


def cleanup(ws):
    root = Path(ws["rootPath"])
    allowed = {META, LOCK, *RULES, *(p["alias"] for p in ws["projects"])}
    extra = [p.name for p in root.iterdir() if p.name not in allowed]
    if extra:
        raise ValueError("清理前请先处理工作区中的额外文件：" + ", ".join(extra))
    for name in RULES:
        if not rule_intact(ws, name):
            raise ValueError("清理前请先处理外部编辑的 " + name)
    for project in ws["projects"]:
        dest = Path(project["path"])
        if not os.path.lexists(dest):
            continue
        if not project.get("owned"):
            raise ValueError("项目路径没有记录为由本工作区创建：" + project["alias"] + "。如果创建被中断，请先重试。")
        if project["type"] == "symlink":
            if not dest.is_symlink() or os.readlink(dest) != project["realPath"]:
                raise ValueError("项目软链接已被替换：" + project["alias"])
        else:
            verify(project)
            if git(dest, "status", "--porcelain", "--untracked-files=all"):
                raise ValueError("工作树有未提交或未跟踪的文件：" + project["alias"])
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
    # lexists: once CLAUDE.md is gone, the AGENTS.md link to it no longer "exists".
    for name in RULES:
        rule = root / name
        if os.path.lexists(rule):
            rule.unlink()
    return {"deleted": True, "id": ws["id"], "rootPath": str(root)}


def antigravity_launcher(ssh=False):
    # A URI selects a local project. The SSH window requires a separate app launch.
    if sys.platform == "darwin":
        lookup = 'ObjC.import("AppKit"); $.NSWorkspace.sharedWorkspace.URLForApplicationWithBundleIdentifier("com.google.antigravity").path.js'
        result = subprocess.run(["/usr/bin/osascript", "-l", "JavaScript", "-e", lookup], capture_output=True, text=True)
        if result.returncode == 0 and result.stdout.strip() and Path(result.stdout.strip()).is_dir():
            return ["/usr/bin/open", "-n", "-b", "com.google.antigravity", "--args"] if ssh else ["/usr/bin/open", "-b", "com.google.antigravity"]
        return None
    if os.name == "nt":
        import winreg
        try:
            with winreg.OpenKey(winreg.HKEY_CLASSES_ROOT, r"antigravity\shell\open\command") as key:
                command = winreg.QueryValueEx(key, "")[0]
            executable = re.match(r'^"([^"]+)"|^(.+?\.exe)(?:\s|$)', os.path.expandvars(command), re.I)
            if executable:
                path = Path(executable.group(1) or executable.group(2))
                if path.name.lower() == "antigravity.exe" and path.is_file():
                    return [str(path)]
        except OSError:
            pass
        return None
    import shutil
    if not shutil.which("xdg-mime") or not shutil.which("xdg-open"):
        return False
    handler = subprocess.run(["xdg-mime", "query", "default", "x-scheme-handler/antigravity"], capture_output=True, text=True)
    desktop = handler.stdout.strip()
    if handler.returncode or "antigravity" not in desktop.lower() or "/" in desktop:
        return None
    if not ssh:
        return ["xdg-open"]
    # Read the desktop entry registered for the same URI scheme.
    import configparser
    import shlex
    data_home = os.environ.get("XDG_DATA_HOME") or str(Path.home() / ".local/share")
    data_dirs = os.environ.get("XDG_DATA_DIRS") or "/usr/local/share:/usr/share"
    for base in [data_home, *data_dirs.split(":")]:
        entry = Path(base) / "applications" / desktop
        if entry.is_file():
            config = configparser.ConfigParser(interpolation=None, strict=False)
            config.read(entry, encoding="utf-8")
            argv = shlex.split(config.get("Desktop Entry", "Exec", fallback=""))
            if argv and shutil.which(argv[0]):
                return [arg for arg in argv if arg not in ("%u", "%U", "%f", "%F")]
            break
    return None


def antigravity_project(folder, registry):
    from urllib.parse import urlsplit
    from urllib.request import url2pathname
    import tempfile

    folder = folder.resolve(strict=True)
    if not folder.is_dir():
        raise ValueError("项目目录不存在：" + str(folder))

    def matches(resource):
        uri = resource.get("folderUri") or resource.get("gitFolder", {}).get("folderUri")
        if not uri:
            return False
        url = urlsplit(uri)
        return url.scheme == "file" and url.netloc in ("", "localhost") and Path(url2pathname(url.path)).resolve() == folder

    registry.mkdir(parents=True, exist_ok=True)
    candidates = []
    for entry in registry.glob("*.json"):
        try:
            project = json.loads(entry.read_text(encoding="utf-8"))
            resources = project["projectResources"]["resources"]
            if any(matches(resource) for resource in resources):
                candidates.append((len(resources), project["id"], project.get("name") or folder.name))
        except (ValueError, KeyError, TypeError, AttributeError, FileNotFoundError):
            continue
    if candidates:
        _, project_id, name = min(candidates)
        return {"id": project_id, "name": name}

    # Publish a complete single-folder project, including for simultaneous first opens.
    uri = folder.as_uri()
    project_id = str(uuid.uuid5(uuid.NAMESPACE_URL, "herdr:antigravity:" + uri))
    project = {"id": project_id, "name": folder.name or str(folder), "projectResources": {"resources": [{"folderUri": uri}]}}
    dest = registry / (project_id + ".json")
    with tempfile.NamedTemporaryFile(mode="w", encoding="utf-8", dir=registry, delete=False) as stream:
        tmp = Path(stream.name)
    try:
        tmp.write_text(json.dumps(project, ensure_ascii=False), encoding="utf-8")
        try:
            os.link(tmp, dest)
        except FileExistsError:
            existing = json.loads(dest.read_text(encoding="utf-8"))
            if existing.get("id") != project_id or not any(matches(r) for r in existing["projectResources"]["resources"]):
                raise ValueError("同一标识的 Antigravity 项目已关联其他目录。")
    finally:
        tmp.unlink()
    return {"id": project_id, "name": project["name"]}


def open_antigravity(request):
    from urllib.parse import quote
    ssh = request["action"] == "open-antigravity-ssh"
    launcher = antigravity_launcher(ssh)
    if not launcher:
        raise ValueError("找不到 Antigravity 桌面端。")
    if ssh:
        target = request["target"]
        if not target or target.startswith("-") or re.search(r"\s", target):
            raise ValueError("SSH 连接地址无效。")
        argument = "--ssh-host=" + target
    else:
        project = antigravity_project(absolute(request["path"]), Path.home() / ".gemini/config/projects")
        argument = "antigravity://open?project=" + quote(project["id"], safe="")
    if sys.platform == "darwin" or (not ssh and os.name != "nt"):
        subprocess.run([*launcher, argument], check=True)
    elif not ssh:
        os.startfile(argument)
    else:
        subprocess.Popen([*launcher, argument], stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                         stderr=subprocess.DEVNULL, start_new_session=os.name != "nt")
    return None if ssh else project


def main(request):
    if request["action"] == "prepare-antigravity-project":
        if not request.get("machine") or not sys.platform.startswith("linux"):
            raise ValueError("Antigravity 的 SSH 窗口需要远端 Linux 主机。")
        return antigravity_project(absolute(request["path"]), Path.home() / ".gemini/config/projects")
    if request["action"] in ("antigravity-installed", "open-antigravity", "open-antigravity-ssh"):
        if request.get("machine"):
            raise ValueError("请在本机启动 Antigravity 桌面端。")
        if request["action"] == "antigravity-installed":
            return bool(antigravity_launcher(request.get("ssh", False)))
        return open_antigravity(request)
    if request["action"] == "prepare":
        return prepare(request)
    ws = load(request)
    root = Path(ws["rootPath"])
    lock = root / LOCK
    if lock.is_symlink() or (lock.exists() and not lock.is_file()):
        raise ValueError("工作区锁已被替换：" + str(lock))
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
        raise ValueError("另一个操作正在使用这个工作区；请结束后重试")
    try:
        ws = load(request)
        if request["action"] == "apply":
            return apply(ws)
        if request["action"] in ("inspect", "import"):
            return inspect(ws)
        if request["action"] == "repair-link":
            return repair_link(ws, request)
        if request["action"] == "add-projects":
            return add_projects(ws, request)
        if request["action"] == "remove-project":
            return remove_project(ws, request)
        if request["action"] == "update":
            if ws.get("status") == "cleaning":
                raise ValueError("请先完成工作区清理再编辑")
            name = str(request.get("name", "")).strip()
            if not name:
                raise ValueError("需要工作区名称")
            ws["name"] = name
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
                raise ValueError("工作区目录无法删除。元数据已保留；请检查额外文件后重试清理。")
            return result
        raise ValueError("未知的工作区操作")
    finally:
        handle.close()


try:
    print(json.dumps({"workspace": main(json.loads(sys.argv[1]))}, ensure_ascii=False))
except Exception as error:
    print(json.dumps({"error": str(error)}, ensure_ascii=False))
    sys.exit(1)
`;
