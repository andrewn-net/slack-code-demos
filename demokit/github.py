"""A real GitHub repo + draft PR behind a demo's PR tab, driven through the `gh` CLI.

The scenario's REPO is story identity (often a made-up owner like ``slack/…``), so
the real repo lives under the SE's own account (or an org they pick) with the
same name. Everything here captures gh's output — nothing prints — so it's safe
to call from the TUI's worker threads.
"""
from __future__ import annotations

import json
import re
import shutil
import subprocess
import tempfile
from dataclasses import dataclass, field
from pathlib import Path
from typing import Callable

from demokit.health import Check
from demokit.manifest import ROOT, Demo

PR_URL_RE = re.compile(r"https://github\.com/([^/]+)/([^/]+)/pull/(\d+)")
SIGN_IN = "Not signed in to GitHub. In Terminal, run: gh auth login"
INSTALL = "The gh CLI isn't installed. Get it from https://cli.github.com/ (or: brew install gh)"

_login: str | None = None


@dataclass
class GitHubStatus:
    gh_installed: bool
    authenticated: bool
    username: str | None
    error: str | None


@dataclass
class Target:
    """What the scenario says, read from its file (no network)."""
    scenario_path: Path
    repo: str          # repo name, from the scenario's REPO
    branch: str        # BRANCH_PREFIX + slug
    pr_url: str | None  # REAL_PR_URL, when USE_PR_TABS is on


@dataclass
class RepoState:
    """Where a demo stands on GitHub."""
    error: str | None = None   # gh missing / not signed in / lookup failed
    owner: str | None = None
    repo: str | None = None
    exists: bool = False
    pr_url: str | None = None  # the open PR on the demo's branch (or the connected one)
    connected: bool = False    # the scenario shows this PR as a tab

    @property
    def repo_url(self) -> str | None:
        return f"https://github.com/{self.owner}/{self.repo}" if self.owner and self.repo else None

    @property
    def pr_number(self) -> int | None:
        m = PR_URL_RE.match(self.pr_url or "")
        return int(m.group(3)) if m else None


@dataclass
class SetupResult:
    ok: bool
    pr_url: str | None = None
    error: str | None = None
    steps: list[str] = field(default_factory=list)


def _gh(*args: str, timeout: int = 30) -> tuple[int, str, str]:
    """Run `gh` and capture it: (exit code, stdout, stderr). Never raises, never prompts."""
    try:
        r = subprocess.run(["gh", *args], capture_output=True, text=True, timeout=timeout, stdin=subprocess.DEVNULL)
        return r.returncode, r.stdout, r.stderr.strip()
    except subprocess.TimeoutExpired:
        return 1, "", "gh timed out"
    except OSError as e:
        return 1, "", str(e)


# ---- account ------------------------------------------------------------------

def check_gh_cli() -> GitHubStatus:
    """Installed and signed in? Local only (``gh auth token`` doesn't hit the network)."""
    if not shutil.which("gh"):
        return GitHubStatus(False, False, None, INSTALL)
    code, _, _ = _gh("auth", "token", timeout=5)
    if code != 0:
        return GitHubStatus(True, False, None, SIGN_IN)
    return GitHubStatus(True, True, _login, None)


def check_gh_cli_check() -> Check:
    """check_gh_cli() as a setup-check row for ./demo check and the TUI's health list."""
    s = check_gh_cli()
    if not s.gh_installed:
        return Check("gh CLI installed", False, INSTALL)
    if not s.authenticated:
        return Check("gh CLI signed in", False, "gh auth login")
    return Check("gh CLI signed in", True)


def login() -> str | None:
    """The signed-in GitHub username (one API call, then remembered)."""
    global _login
    if _login is None:
        code, out, _ = _gh("api", "user", "--jq", ".login", timeout=15)
        _login = (out.strip() or None) if code == 0 else None
    return _login


def list_orgs() -> list[str]:
    """GitHub orgs the signed-in account belongs to (where the Slack Code GitHub App can be installed)."""
    code, out, _ = _gh("org", "list", timeout=15)
    return [line.strip() for line in out.splitlines() if line.strip()] if code == 0 else []


# ---- the scenario ---------------------------------------------------------------

def _scenario_path(demo: Demo, root: Path = ROOT) -> Path | None:
    """The demo's (first) Slack Code scenario file, shared or private, if it has one."""
    if not demo.scenarios:
        return None
    slug = demo.scenarios[0]
    for p in (root / "scenarios" / f"{slug}.py", root / "demos" / "custom" / demo.id / "scenarios" / f"{slug}.py"):
        if p.is_file():
            return p
    return None


def _const(src: str, name: str) -> str | None:
    """A top-level ``NAME = "string"`` from scenario source. Read as text, not imported,
    so looking a demo up never runs its code."""
    m = re.search(rf'^{name}\s*=\s*["\']([^"\']*)["\']', src, re.M)
    return m.group(1) if m else None


def target(demo: Demo, root: Path = ROOT) -> Target | None:
    """What the demo's scenario says about its repo, or None if it names no REPO."""
    path = _scenario_path(demo, root)
    if path is None:
        return None
    src = path.read_text()
    repo = (_const(src, "REPO") or "").split("/")[-1]
    if not repo:
        return None
    slug = _const(src, "SLUG") or demo.scenarios[0]
    on = re.search(r"^USE_PR_TABS\s*=\s*True", src, re.M) is not None
    return Target(path, repo, f"{_const(src, 'BRANCH_PREFIX') or 'feat/'}{slug}",
                  _const(src, "REAL_PR_URL") if on else None)


def _set_pr_tabs(path: Path, pr_url: str | None, title: str | None = None) -> None:
    """Turn the scenario's PR tab on (pointing at pr_url) or off. With a title, also
    label the tab with it (PR_TAB_NAME), unless the scenario already sets its own label."""
    src = path.read_text()
    lines = {"USE_PR_TABS": "True" if pr_url else "False", "REAL_PR_URL": f'"{pr_url}"' if pr_url else "None"}
    for name, value in lines.items():
        src, n = re.subn(rf"^{name}\s*=.*$", f"{name} = {value}", src, count=1, flags=re.M)
        if not n:
            src = src.rstrip("\n") + f"\n{name} = {value}\n"
    if pr_url and title and not re.search(r"^PR_TAB_NAME\s*=", src, re.M):
        src = src.rstrip("\n") + f"\nPR_TAB_NAME = {json.dumps(title)}  # the PR tab's label\n"
    path.write_text(src)


def pr_title(pr_url: str) -> str | None:
    """The PR's title on GitHub, or None if gh can't read it."""
    code, out, _ = _gh("pr", "view", pr_url, "--json", "title", "--jq", ".title", timeout=15)
    return (out.strip() or None) if code == 0 else None


# ---- looking it up --------------------------------------------------------------

_LOOKUP = """query($o: String!, $r: String!, $b: String!) {
  repository(owner: $o, name: $r) {
    pullRequests(headRefName: $b, states: OPEN, first: 1) { nodes { url } }
  }
}"""


def lookup(demo: Demo, owner: str | None = None, root: Path = ROOT) -> RepoState:
    """One GraphQL call: does the repo exist, and is there an open PR on the demo's branch?"""
    t = target(demo, root)
    if t is None:
        return RepoState(error="This demo's scenario has no REPO to name a GitHub repo after.")
    s = check_gh_cli()
    if s.error:
        return RepoState(error=s.error, repo=t.repo)
    connected = PR_URL_RE.match(t.pr_url or "")
    if connected and not owner:
        owner, repo = connected.group(1), connected.group(2)
    else:
        owner, repo = owner or login(), t.repo
    if not owner:
        return RepoState(error="Couldn't reach GitHub to look up your account. Check your connection.", repo=t.repo)
    code, out, err = _gh("api", "graphql", "-f", f"query={_LOOKUP}", "-f", f"o={owner}", "-f", f"r={repo}",
                         "-f", f"b={t.branch}", timeout=20)
    try:
        node = (json.loads(out or "{}").get("data") or {}).get("repository")
    except json.JSONDecodeError:
        node = None
    if node is None and code != 0 and "Could not resolve" not in (out + err):
        return RepoState(error=f"GitHub lookup failed: {err or 'no response'}", owner=owner, repo=repo)
    state = RepoState(owner=owner, repo=repo, exists=node is not None)
    prs = (node or {}).get("pullRequests", {}).get("nodes") or []
    state.pr_url = prs[0]["url"] if prs else None
    if connected and state.exists and (owner, repo) == (connected.group(1), connected.group(2)):
        state.pr_url, state.connected = t.pr_url, True
    return state


# ---- making it --------------------------------------------------------------------

def create(demo: Demo, owner: str, log: Callable[[str], None] = lambda _: None, root: Path = ROOT) -> SetupResult:
    """Put the demo's code in owner's repo (creating it if needed) on a draft PR, then point the
    scenario's PR tab at it. Reuses an existing repo and PR, so running it again just refreshes the code."""
    steps: list[str] = []

    def step(msg: str) -> None:
        steps.append(msg)
        log(msg)

    def fail(msg: str) -> SetupResult:
        return SetupResult(False, error=msg, steps=steps)

    t = target(demo, root)
    if t is None:
        return fail("This demo's scenario has no REPO to name a GitHub repo after.")
    state = lookup(demo, owner, root)
    if state.error:
        return fail(state.error)
    full = f"{owner}/{t.repo}"

    if state.exists:
        step(f"Found {full}, reusing it")
    else:
        code, _, err = _gh("repo", "create", full, "--public",
                           "--description", f"Demo repo for {demo.name} (Slack Code demo)")
        if code != 0:
            return fail(f"Couldn't create {full}: {err}")
        step(f"Created {full}")

    code, base, err = _gh("api", f"repos/{full}", "--jq", ".default_branch")
    if code != 0:
        return fail(f"Couldn't read {full}: {err}")
    default = base.strip()
    # A repo whose only branch is the PR's (an earlier run pushed it before main existed)
    # has it as its default; the PR needs a base of its own.
    base = "main" if default in ("", t.branch) else default
    with tempfile.TemporaryDirectory(prefix="demo-repo-") as tmp:
        try:
            build_code(demo, Path(tmp), base, t.branch, remote=f"https://github.com/{full}.git", say=step)
        except GitError as e:
            return fail(str(e))
    if default != base:
        code, _, err = _gh("repo", "edit", full, "--default-branch", base)
        if code != 0:
            return fail(f"Couldn't make {base} the default branch of {full}: {err}")
        step(f"Made {base} the default branch")

    pr_url = state.pr_url
    if pr_url:
        step(f"Reset the code in PR #{state.pr_number} to the demo's original commits")
    else:
        code, out, err = _gh("pr", "create", "--repo", full, "--head", t.branch, "--base", base, "--draft",
                             "--title", f"{demo.name}",
                             "--body", f"{demo.summary or ''}\n\nThe code behind a Slack Code demo's PR tab.")
        m = PR_URL_RE.search(out)
        if code != 0 or not m:
            return fail(f"Couldn't open the PR: {err or out.strip()}")
        pr_url = m.group(0)
        step(f"Opened draft PR #{m.group(3)}")

    _set_pr_tabs(t.scenario_path, pr_url, pr_title(pr_url) or demo.name)
    step(f"Turned on the PR tab in {t.scenario_path.name}")
    return SetupResult(True, pr_url=pr_url, steps=steps)


# ---- the code in the repo ------------------------------------------------------

class GitError(Exception):
    pass


def has_code(demo: Demo) -> bool:
    """Does the scenario script a diff (so there's code to put in a repo)?"""
    from scenarios import load_scenario
    slug = demo.scenarios[0] if demo.scenarios else ""
    sc = load_scenario(slug) if slug else None
    return bool(sc) and getattr(sc, "SLUG", None) == slug and hasattr(sc, "base_diff")


def commits(demo: Demo) -> list[tuple[str, str]]:
    """(subject, unified diff) for the scenario's Code tab: the first version, then the fix."""
    from scenarios import load_scenario
    slug = demo.scenarios[0] if demo.scenarios else ""
    sc = load_scenario(slug)
    if getattr(sc, "SLUG", None) != slug or not hasattr(sc, "base_diff"):
        return []
    check = getattr(sc, "CHECK_LABEL", "")
    out = [(f"{demo.name}: first version", _normalize(sc.base_diff()))]
    if hasattr(sc, "patch_diff"):
        out.append((f"Fix what the {check} check caught" if check else "Apply the fix", _normalize(sc.patch_diff())))
    return out


def _normalize(diff: str) -> str:
    """Hand-written diffs mark new files loosely; spell them the way git apply wants."""
    out = []
    for block in re.split(r"^(?=diff --git )", diff, flags=re.M):
        hunks = re.findall(r"^@@ -(\d+)(?:,(\d+))? ", block, re.M)
        new = re.search(r"^--- /dev/null$", block, re.M) or (hunks and all(h == ("0", "0") for h in hunks))
        if new and block.startswith("diff --git"):
            block = re.sub(r"^--- .*$", "--- /dev/null", block, count=1, flags=re.M)
            if not re.search(r"^new file mode", block, re.M):
                block = block.replace("\n", "\nnew file mode 100644\n", 1)
        out.append(block)
    return "".join(out)


def _paths(diff: str) -> set[str]:
    return set(re.findall(r"^\+\+\+ b/(\S+)", diff, re.M))


def _blocks(diff: str) -> list[str]:
    return [b for b in re.split(r"^(?=diff --git )", diff, flags=re.M) if b.startswith("diff --git")]


def _side(block: str, keep: str) -> str:
    """One side of a file's hunks: context plus the removed ("-") or added ("+") lines."""
    lines, in_hunk = [], False
    for line in block.splitlines():
        if line.startswith("@@"):
            if lines:
                lines.append("")
            in_hunk = True
        elif in_hunk and (line == "" or line[0] in " " + keep):
            lines.append(line[1:])
    return "\n".join(lines) + "\n"


def _before_files(diff: str) -> dict[str, str]:
    """The files a diff edits (not creates), as they were before: each hunk's context and
    removed lines. (git apply finds hunks by content, so gaps between hunks don't matter.)"""
    files = {}
    for b in _blocks(diff):
        m = re.search(r"^--- a/(\S+)", b, re.M)
        if m:
            files[m.group(1)] = _side(b, "-")
    return files


def _git(cwd: Path, *args: str, input: str | None = None) -> str:
    helper = ["-c", "credential.helper=", "-c", "credential.helper=!gh auth git-credential"]
    r = subprocess.run(["git", *helper, *args], cwd=cwd, input=input, capture_output=True, text=True,
                       timeout=120, stdin=None if input is not None else subprocess.DEVNULL)
    if r.returncode != 0:
        raise GitError(f"git {args[0]} failed: {(r.stderr or r.stdout).strip().splitlines()[-1:] or ['']}")
    return r.stdout


def _apply(cwd: Path, diff: str) -> None:
    """Apply each file's part of the diff; a part that doesn't fit (hand-written diffs drift)
    is written out as the diff shows it afterwards."""
    for b in _blocks(diff):
        try:
            _git(cwd, "apply", "--recount", "--whitespace=nowarn", "-", input=b)
        except GitError:
            m = re.search(r"^\+\+\+ b/(\S+)", b, re.M)
            if m:
                f = cwd / m.group(1)
                f.parent.mkdir(parents=True, exist_ok=True)
                f.write_text(_side(b, "+"))


def build_code(demo: Demo, cwd: Path, base: str, branch: str, remote: str | None = None,
               say: Callable[[str], None] = lambda _: None) -> None:
    """Lay the scenario's diffs down as real commits in the git repo at ``cwd``:
    ``base`` holds the files as they were before, ``branch`` adds one commit per diff.
    With ``remote``, starts from (and pushes to) that repo."""
    steps = commits(demo)
    if not steps:
        raise GitError("This demo's scenario has no scripted diff to put in the repo.")
    if not (cwd / ".git").exists():
        _git(cwd, "init", "-q", "-b", base)
    if not _has_config(cwd):
        who = login() or "demo"
        _git(cwd, "config", "user.name", who)
        _git(cwd, "config", "user.email", f"{who}@users.noreply.github.com")
    fresh = True
    if remote:
        _git(cwd, "remote", "add", "origin", remote)
        if _git(cwd, "ls-remote", "--heads", "origin", base).strip():
            _git(cwd, "fetch", "-q", "--depth=1", "origin", base)
            _git(cwd, "checkout", "-q", "-B", base, "FETCH_HEAD")
            fresh = False
    if fresh:
        (cwd / "README.md").write_text(f"# {demo.name}\n\n"
                                       f"Example code for the Slack Code demo “{demo.name}”. "
                                       "It's illustrative, not a working app.\n")

    # The starting point: every file the diffs edit (not create), as it was before.
    before = _before_files(steps[0][1])
    for _, diff in steps[1:]:  # a fix written from the start may edit files the first diff never touched
        before.update({p: t for p, t in _before_files(diff).items() if p not in _paths(steps[0][1])})
    for path, text in before.items():
        f = cwd / path
        if not f.exists():
            f.parent.mkdir(parents=True, exist_ok=True)
            f.write_text(text)
    _git(cwd, "add", "-A")
    if fresh or _git(cwd, "status", "--porcelain").strip():
        _git(cwd, "commit", "-q", "-m", "Starting point for the demo")
        say(f"Put the starting code on {base}")
        if remote:
            _git(cwd, "push", "-q", "origin", f"HEAD:refs/heads/{base}")

    _git(cwd, "checkout", "-q", "-B", branch)
    for subject, diff in steps:
        _apply(cwd, diff)
        _git(cwd, "add", "-A")
        _git(cwd, "commit", "-q", "--allow-empty", "-m", subject)
        say(f"Committed “{subject}”")
    if remote:
        _git(cwd, "push", "-q", "--force", "origin", f"HEAD:refs/heads/{branch}")
        say(f"Pushed {branch}")


def _has_config(cwd: Path) -> bool:
    """Whether git has a commit identity here (a fresh machine may not)."""
    return subprocess.run(["git", "config", "--get", "user.email"], cwd=cwd, capture_output=True).returncode == 0


def connect(demo: Demo, pr_url: str, root: Path = ROOT) -> None:
    """Point the scenario's PR tab at an existing PR (USE_PR_TABS on, REAL_PR_URL set)."""
    t = target(demo, root)
    if t:
        _set_pr_tabs(t.scenario_path, pr_url, pr_title(pr_url))


def disconnect(demo: Demo, root: Path = ROOT) -> None:
    """Back to the scripted diff. The repo stays on GitHub."""
    t = target(demo, root)
    if t:
        _set_pr_tabs(t.scenario_path, None)


def delete_repo(owner: str, repo: str) -> str | None:
    """Delete the repo on GitHub. Returns an error message, or None."""
    code, _, err = _gh("repo", "delete", f"{owner}/{repo}", "--yes")
    if code == 0:
        return None
    if "delete_repo" in err:
        return "gh needs permission to delete repos. In Terminal, run: gh auth refresh -h github.com -s delete_repo"
    return err or "gh couldn't delete it"


def setup_demo(demo: Demo, org: str | None = None) -> SetupResult:
    """CLI entry (./demo github setup): create under --org, or the signed-in account,
    printing each step as it happens. The TUI calls create() directly instead."""
    owner = org or login()
    if not owner:
        return SetupResult(False, error=check_gh_cli().error or "Couldn't look up your GitHub account.")
    return create(demo, owner, log=lambda m: print(f"[github] • {m}"))


def list_github_resources(demos: list[Demo]) -> list[tuple[Demo, str | None, str | None]]:
    """Demos whose PR tab is on: (demo, repo_url, pr_url). Reads files only."""
    out = []
    for d in demos:
        t = target(d)
        m = PR_URL_RE.match(t.pr_url or "") if t else None
        if m:
            out.append((d, f"https://github.com/{m.group(1)}/{m.group(2)}", t.pr_url))
    return out
