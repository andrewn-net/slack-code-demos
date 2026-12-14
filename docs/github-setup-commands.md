# GitHub Setup Commands

Quick reference for GitHub setup — set up GitHub repos/PRs for PR tabs without memorizing `gh` CLI syntax.

## Two Ways to Set Up

### 1. Via TUI (Recommended)

Open `./demo` and select a demo. If GitHub isn't set up yet, you'll see:

```
─── GITHUB (PR TABS) ───────────────────────────
Show real GitHub pull requests instead of fake diffs.
[ Set up GitHub ]
Creates repo + PR, enables PR tabs in scenario.
```

Click **Set up GitHub** and it will:
- Let you pick one of your GitHub organizations (PR tabs need an org)
- Create the repo and PR
- Update the scenario and manifest
- Show progress as it runs

### 2. Via CLI

For automation or when you want to specify the org:

## Prerequisites

Install and authenticate the GitHub CLI:

```bash
# Install gh CLI (if needed)
brew install gh  # macOS
# or visit https://cli.github.com/

# Authenticate
gh auth login
```

## Commands

### Check Status

Verify `gh` CLI is installed and authenticated:

```bash
./demo github check
```

**Output:**
```
[github] ✓ gh CLI installed (gh version 2.91.0 (2026-04-22))
[github] ✓ Authenticated as your-username
```

This check also runs as part of `./demo check` (marked as optional/warning).

---

### Setup a Demo

Interactive setup for a demo — creates repo, PR, and enables PR tabs:

```bash
./demo github setup <demo-id>
```

**Example:**
```bash
./demo github setup flaky-test
```

**What it does:**

1. **Prompts for GitHub account/org** (or uses `--org` flag):
   ```
   [github] Your GitHub accounts:
     1. yourusername (your account)
     2. acme-demos (organization)
     3. demo-org (organization)
     0. Enter a different org
   Select org (1-2):
   ```

2. **Creates or uses existing repo**:
   - Reads `REPO` from the scenario (e.g., "acme/web-app")
   - Creates `web-app` in your selected org
   - Initializes with README if new

3. **Creates draft PR**:
   - Branch name from `BRANCH_PREFIX` + scenario slug
   - Realistic title and description from demo metadata
   - Opens as draft (not ready for review)

4. **Updates scenario file**:
   ```python
   # Automatically adds:
   USE_PR_TABS = True
   REAL_PR_URL = "https://github.com/your-org/web-app/pull/1"
   ```

5. **Updates demo manifest**:
   ```toml
   requires_github = true
   ```

**Non-interactive mode** (for scripts):
```bash
./demo github setup flaky-test --org acme-demos
```

---

### List GitHub Resources

See which demos have PR tabs configured:

```bash
./demo github list
```

**Output:**
```
Demos with GitHub PR tabs:

  flaky-test
    Demo:  Fix the flaky login test
    Repo:  https://github.com/acme-demos/web-app
    PR:    https://github.com/acme-demos/web-app/pull/1

  checkout-incident
    Demo:  Acme · Checkout incident
    Repo:  https://github.com/acme-demos/checkout-service
    PR:    https://github.com/acme-demos/checkout-service/pull/2
```

---

## Workflow Example

**Goal:** Enable PR tabs for the "flaky test" demo.

```bash
# 1. Check prerequisites
./demo github check
# [github] ✓ gh CLI installed
# [github] ✓ Authenticated as your-username

# 2. Run setup
./demo github setup flaky-test
# [github] Setting up GitHub for: Fix the flaky login test
# [github] This will:
#          1. Create a GitHub repo (or use existing)
#          2. Create a draft pull request
#          3. Enable PR tabs in the scenario
#          4. Update the demo manifest
#
# [github] Your GitHub organizations:
#   1. acme-demos
# Select org (1): 1
#
# [github] Creating repo acme-demos/web-app...
# [github] Initializing repo with README...
# [github] Creating draft PR on branch fix/flaky_test...
#
# [github] ✓ Setup complete!
#          • Using GitHub org: acme-demos
#          • Created repo acme-demos/web-app
#          • Initialized repo with README
#          • Created draft PR: https://github.com/acme-demos/web-app/pull/1
#          • Updated flaky_test.py
#          • Updated flaky-test.toml
#
# [github] PR tab ready: https://github.com/acme-demos/web-app/pull/1
# [github] Start the bot and trigger the demo to see it in action.

# 3. Verify
./demo github list
# Demos with GitHub PR tabs:
#   flaky-test
#     Repo:  https://github.com/acme-demos/web-app
#     PR:    https://github.com/acme-demos/web-app/pull/1

# 4. Test the demo
./demo run flaky-test post-backstory
./run.sh
# Then trigger in Slack → PR tab appears!
```

---

## Troubleshooting

### "gh CLI not installed"

Install from https://cli.github.com/:

```bash
# macOS
brew install gh

# Linux
# See https://github.com/cli/cli/blob/trunk/docs/install_linux.md

# Windows
# See https://github.com/cli/cli#windows
```

### "Not authenticated"

Run `gh auth login` and follow the prompts.

### "No GitHub orgs found"

Create an org at https://github.com/organizations/plan (free tier works for demos).

### "Failed to create repo"

- **Repo already exists?** The setup will use the existing repo.
- **No permission?** Make sure you're an owner/admin of the org.
- **API rate limit?** Wait a bit and try again.

### Setup partially completed

The `steps` output shows what succeeded before failure. You can:
- Fix the issue and re-run setup (it's idempotent)
- Manually complete the remaining steps

---

## Behind the Scenes

The `./demo github setup` command:

1. **Clones the repo to `/tmp/demo-repo-<org>-<repo>`**
2. **Makes minimal changes** (adds comment to README)
3. **Pushes branch + creates PR** via `gh pr create`
4. **Cleans up temp directory**
5. **Updates scenario file** (inserts after `ARTIFACTS =`)
6. **Updates manifest** (inserts after `name =`)

All GitHub operations use the `gh` CLI under the hood, so your auth/permissions work as expected.

---

## Tips

- **One org for all demos**: Create `{your-name}-demos` or `{company}-demos` org and reuse it
- **Existing repos okay**: Setup detects existing repos and creates a new PR
- **Draft PRs recommended**: They clearly signal "work in progress"
- **Keep repos clean**: Don't use demo repos for real work

---

## See Also

- [PR Tabs Setup Guide](pr-tabs-setup.md) — Full background and manual setup
- [PR Tabs Quick Reference](pr-tabs-quick-reference.md) — API reference
- [CLAUDE.md](../.claude/CLAUDE.md) — Overall tool guidance
