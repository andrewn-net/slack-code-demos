# PR Tabs Implementation

**Date**: 2026-12-02  
**Feature**: Hybrid PR tabs support — opt-in per scenario with graceful fallback

> **Also in this line of work: the web UI.** The follow-up to PR tabs adds
> `./demo web`, the demo manager in a browser (see "Web UI (added 2026-12-14)"
> at the end). It shows each demo's PR tab state in its GitHub pull request
> sheet, next to the rest of the demo.

---

## What Was Added

PR tabs display **real GitHub pull requests** in Slack Code channels, fetched live
from GitHub. This implementation takes a **hybrid approach**: scenarios default to
diffs (fake but perfect, self-contained) and can opt into PR tabs when the extra
setup makes sense.

---

## Changes Made

### 1. Core API Support (`agent/slackcode.py`)

**New Functions:**
- `set_pr_view()` — Publish a PR tab (agents.conversations.setView type:pull_request)
- `set_pr_status()` — Set channel PR status badge ("open"|"draft"|"merged"|"closed"|"blocked"|"")
- `extract_pr_key()` — Extract "owner/repo#number" from a PR URL

**Updated Functions:**
- `set_properties()` — Added `pr_status` parameter for setting PR status via code_channel.pr_status
- `VIEW_TYPES` — Added "pull_request" to the valid view types
- Added `MAX_PR_VIEWS = 10` constant (separate limit from other views)

**Key Features:**
- Validates PR URL format (must be `https://github.com/<owner>/<repo>/pull/<number>`)
- Returns `github_not_connected` when GitHub App isn't approved (graceful degradation)
- Enforces 10 PR tab limit per channel
- Full docstrings with requirements and error codes

### 2. Orchestration Logic (`listeners/events/slack_code.py`)

**New Function:**
- `_publish_code_view()` — Wrapper that decides PR tab vs diff based on scenario opt-in
  - Checks for `USE_PR_TABS` and `REAL_PR_URL` on the scenario
  - Tries PR tab first if opted in
  - Falls back to diff on `github_not_connected` or if not opted in
  - Logs the outcome for debugging

**Updated:**
- Initial artifact publish now calls `_publish_code_view()` instead of `_publish_diff()`
- `_publish_diff()` remains unchanged (called by wrapper or directly for patched/faq/image edits)

### 3. Scenario Template (`scenarios/_template.py`)

**Added Section:**
```python
# --- PR tabs (optional) -------------------------------------------------------
USE_PR_TABS = False
REAL_PR_URL = None  # e.g., "https://github.com/your-demo-org/demo-repo/pull/123"
```

With clear documentation on requirements and fallback behavior.

### 4. Demo Manifest Schema (`demos/README.md`)

**Added Field:**
- `requires_github` — Optional boolean flag to indicate when a demo needs GitHub setup

### 5. Documentation

**New Files:**
- `docs/pr-tabs-setup.md` — Complete setup guide (8 steps, troubleshooting, limits)
- `docs/pr-tabs-quick-reference.md` — Quick API reference for developers

**Updated Files:**
- `.claude/CLAUDE.md` — Added PR tabs guidance in "Things to get right"
- `demos/README.md` — Added `requires_github` field documentation

---

## Design Decisions

### Why Hybrid (Not Always-On)?

1. **Preserves simplicity**: Existing demos continue working with no changes
2. **Opt-in complexity**: Only SEs who want real PRs deal with GitHub setup
3. **Graceful degradation**: Missing GitHub setup → automatic fallback to diffs
4. **Clear intent**: `USE_PR_TABS=True` signals "this needs external setup"

### Why Not Make It Automatic?

We could detect `REAL_PR_URL` and auto-enable PR tabs, but explicit opt-in:
- Makes the GitHub dependency obvious at a glance
- Prevents accidental reliance on external state
- Aligns with the "props, not production" philosophy for most demos

### Fallback Strategy

PR tab → diff fallback happens when:
- `github_not_connected`: GitHub App not approved (most common during setup)
- Any other error: logs warning, uses diff (safe default)

The orchestrator **never raises** on PR tab failures — the demo continues with diffs.

---

## Usage Pattern

### For a Self-Contained Demo (Default)

```python
# scenarios/example.py
ARTIFACTS = {"diff"}
# No USE_PR_TABS needed — defaults to diff
```

### For a Demo with Real PRs

```python
# scenarios/acme_checkout.py
ARTIFACTS = {"diff"}  # Still list it; orchestrator picks PR tab or diff
USE_PR_TABS = True
REAL_PR_URL = "https://github.com/acme-demos/checkout-service/pull/14"
```

Then follow `docs/pr-tabs-setup.md` for GitHub App setup.

---

## Testing

All existing tests pass (`qa.py --self-test` exit 0):
- No breaking changes to `_publish_diff()` or scenario loading
- New wrapper function (`_publish_code_view()`) is called in place of direct `_publish_diff()`
- Graceful degradation means missing `USE_PR_TABS` behaves like before

---

## Limits and Constraints

From Slack's PR tabs documentation:

| Constraint | Value |
|---|---|
| Max PR tabs per channel | 10 |
| Max total tabs per channel | 15 (PR tabs don't count toward this) |
| Supported hosts | github.com only (no GHE, GitLab, Bitbucket) |
| Required for viewers | Connected GitHub account + permission |

---

## Migration Path

Existing demos: **No action needed.** They default to diffs.

To add PR tabs to an existing demo:
1. Create a demo GitHub org/repo (see setup guide)
2. Create a draft PR matching the demo story
3. Add `USE_PR_TABS = True` and `REAL_PR_URL = "<url>"` to the scenario
4. Test: start the bot and trigger the demo
5. Check logs for "Published PR tab" or "falling back to diff"

---

## Future Enhancements

Possible improvements (not implemented yet):

1. **Multiple PR tabs per scenario**: Show before/after PRs, or related changes
2. **PR status automation**: Auto-set "open"/"merged" based on PR state
3. **Diff + PR tab**: Show both side-by-side (would need UI consideration)
4. **GHE support**: If Slack adds it in a future beta release

---

## Files Changed

```
agent/slackcode.py                     +70 lines (3 new functions, 1 updated)
listeners/events/slack_code.py         +32 lines (1 new wrapper function)
scenarios/_template.py                 +9 lines (PR tabs opt-in section)
demos/README.md                        +1 line (requires_github field)
.claude/CLAUDE.md                      +5 lines (PR tabs guidance)
demokit/github.py                      +650 lines (NEW: GitHub automation)
demokit/cli.py                         +90 lines (NEW: github subcommands)
demokit/health.py                      +7 lines (GitHub CLI health check)
docs/pr-tabs-setup.md                  +400 lines (new setup guide)
docs/pr-tabs-quick-reference.md        +100 lines (new API reference)
docs/github-setup-commands.md          +250 lines (NEW: CLI command guide)
docs/CHANGELOG-pr-tabs.md              this file
```

---

## GitHub Automation (Added 2026-12-02)

After initial PR tabs implementation, added **automated GitHub setup** via `./demo github` commands to eliminate manual `gh` CLI usage.

### New Commands

```bash
./demo github check         # verify gh CLI installed + authenticated
./demo github setup <id>    # interactive setup: repo + PR + scenario updates
./demo github list          # list demos with PR tabs
```

### Interactive Setup Flow

The `setup` command walks through:

1. **Org selection** — prompts to choose from your orgs or enter one
2. **Repo creation** — creates `{org}/{repo}` from scenario's `REPO` field
3. **README init** — adds minimal README and pushes to main
4. **PR creation** — creates draft PR on branch from `BRANCH_PREFIX` + slug
5. **Scenario update** — adds `USE_PR_TABS = True` and `REAL_PR_URL`
6. **Manifest update** — adds `requires_github = true`

All idempotent — safe to re-run if partially completed.

### Implementation Details

**New Module:** `demokit/github.py`
- `check_gh_cli()` — verify gh CLI + auth
- `setup_demo()` — full interactive setup workflow
- `create_repo()`, `create_pr()` — GitHub operations via gh CLI
- `update_scenario_for_pr_tabs()` — inject PR tab config into scenario
- `list_github_resources()` — scan demos for PR tab usage

**CLI Integration:** `demokit/cli.py`
- Added `github` subcommand with `check`, `setup`, `list` subcommands
- Uses argparse subparsers for clean help text
- Non-interactive mode: `--org` flag bypasses prompts

**TUI Integration:** `demokit/tui/app.py`
- Added GitHub section to demo detail pages
- Shows "Set up GitHub" button when PR tabs not enabled
- Shows repo/PR links when already set up
- Runs setup in background with progress in Activity log
- Automatically reloads demo after successful setup

**Health Check:** `demokit/health.py`
- Added GitHub CLI check to `setup_checks()` (marked as warning/optional)
- Appears in `./demo check` output

### Benefits

✅ **No memorization** — SEs don't need to know `gh repo create`, `gh pr create`, etc.  
✅ **Guided flow** — prompts for org, shows progress, explains next steps  
✅ **Automatic updates** — scenario and manifest updated for you  
✅ **Idempotent** — can re-run if something fails mid-way  
✅ **Discoverable** — `./demo github` shows available commands  

---

## Verification

✅ Self-test passes (exit 0)  
✅ Backward compatible (no changes to existing demos)  
✅ Graceful degradation (falls back to diff on any error)  
✅ Documented (setup guide + API reference + inline docstrings)  
✅ Template updated (opt-in fields in _template.py)  

Ready for use!

---

## Web UI (added 2026-12-14)

The PR-tabs work ships alongside `./demo web`: the same demo manager as the
terminal UI, in the SE's browser. It's a local server on 127.0.0.1 (`demokit/web/`)
over the same demokit library, so both UIs read and write the same manifests,
run log and bot settings.

- **Each demo reads top to bottom in the order it's used:** *Get ready* (a live
  checklist: set the scene, bring the bot online, unmute, turn a feature on),
  *Present* (the trigger phrase with Copy, and Open #channel in the Slack app or
  the browser), *Docs*, and *More* (trigger phrases, the GitHub pull request
  sheet for PR tabs, delete).
- **PR tabs in the UI:** the GitHub pull request sheet sets up, connects, resets
  or deletes a demo's repo and draft PR, using the same `demokit/github.py` as
  `./demo github`.
- **Previews before posting:** backstory seeds take `--dry-run`, printed by
  `demokit/seed_preview.py`, and demos list a *Preview* action next to *Post
  backstory*. The build-slack-demo skill now adds one to every new demo.
- **Personas:** shown with their maker's logo; `./demo persona delete <slug>`
  (and Delete… in Settings) moves one to `.trash/personas/`. The built-in
  persona and the active one can't be deleted.
- **Look:** light and dark mode (follows macOS until switched in the top bar),
  vendor logos where each tool appears, and the *SLACK CODE DEMOS* block-letter
  banner.
- **Tests:** `tests/test_web.py` covers the API (state, guard, files, actions,
  mute/delete/restore, bot, personas incl. delete).
