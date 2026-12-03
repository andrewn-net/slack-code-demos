# PR Tabs Setup Guide

**PR tabs** display real GitHub pull requests in Slack Code channels, fetched live
from GitHub using each viewer's connected account. This guide covers how to set
them up for your demos.

> **Quick start:** Use `./demo github setup <demo-id>` for automated setup. See
> [GitHub Setup Commands](github-setup-commands.md) for the interactive flow.
> This guide covers manual setup and troubleshooting.

## Why Use PR Tabs?

- **Show the real thing**: Viewers see actual PR state, checks, reviews, and diffs
- **Live updates**: Changes to the PR on GitHub reflect immediately in Slack
- **No maintenance**: No need to maintain fake diffs that go stale
- **Viewer permissions**: Each person sees what their GitHub account allows

## When to Use Diffs Instead

Stick with the default diff view when:
- You want completely self-contained demos (no external dependencies)
- The story needs scripted, deterministic content (fake but perfect diffs)
- You're demoing on a customer's Slack without GitHub App access
- Setup complexity outweighs the benefit

> **Default posture**: The demo generator uses diffs by default. PR tabs are
> opt-in, requiring real GitHub setup.

---

## Prerequisites

All of these must be true for PR tabs to work:

1. **Slack Code GitHub App** installed on your GitHub organization
   - Personal GitHub accounts are **not supported** (org only)
2. **Installation approved** in your Slack admin dashboard under Feature Access > Slack Code
3. **Viewers have connected** their GitHub accounts in Slack
4. **Viewers have permission** to use GitHub in Slack Code (admin-configured)

Until the GitHub App is approved, PR tabs degrade gracefully to diff views.

---

## Step 1: Create a Demo GitHub Organization

The GitHub App installs on an organization, so demo repos need to live in one.
If you don't already have one:

1. Go to https://github.com/organizations/plan
2. Create a new organization (free tier works for demos)
3. Use a name like `{company}-demos` or `{your-name}-slack-demos`

---

## Step 2: Create Demo Repositories

For each demo scenario that will use PR tabs:

1. Create a repository under your account or org:
   ```bash
   gh repo create your-demo-org/acme-checkout-service --public --description "Demo repo for Acme checkout redesign"
   ```

2. Add realistic-looking code that matches your scenario's context:
   - Use the actual tech stack from your demo (Node, Python, React, etc.)
   - Add a README, package files, and a few source files
   - Commit with a realistic history (not just one "initial commit")

---

## Step 3: Create Draft Pull Requests

For each scenario:

1. Create a branch with changes matching your demo story:
   ```bash
   cd acme-checkout-service
   git checkout -b feat/checkout-redesign
   # Make your changes (matching the scenario's story)
   git add .
   git commit -m "Prototype new checkout flow"
   git push -u origin feat/checkout-redesign
   ```

2. Open a **draft** pull request:
   ```bash
   gh pr create --title "Prototype new checkout flow" \
                --body "Early prototype for stakeholder feedback..." \
                --draft
   ```

3. Note the PR URL (e.g., `https://github.com/your-demo-org/acme-checkout-service/pull/1`)

> **Tip**: Use draft PRs for demos — they clearly signal "work in progress" and
> won't trigger CI checks unless you explicitly configure them to.

---

## Step 4: Install the Slack Code GitHub App

1. In Slack, go to **Menu > Administration > Manage apps**
2. Search for **"Slack Code"** (or the GitHub integration for Slack Code)
3. Click **Add to Slack** and follow the OAuth flow
4. When prompted, select your **demo GitHub organization**
5. Grant the requested permissions

> **Note**: The GitHub App must be installed on the **organization**, not on
> individual repos or your personal account.

---

## Step 5: Approve the Installation in Slack

1. In your Slack workspace settings, go to **Admin Dashboard**
2. Navigate to **Feature Access > Slack Code**
3. Find the GitHub App installation and **approve** it
4. Configure which members/groups can use GitHub in Slack Code

Until this approval step is complete, `setView` will return `github_not_connected`
and the demo will fall back to diffs.

---

## Step 6: Connect Your GitHub Account

Each viewer needs to connect their GitHub account to Slack:

1. In Slack, type `/github signin`
2. Authorize Slack to access your GitHub account
3. Verify the connection by typing `/github`

Repeat for each demo participant.

---

## Step 7: Enable PR Tabs in Your Scenario

Update your scenario file (e.g., `scenarios/acme_checkout_redesign.py`):

```python
# --- PR tabs (optional) -------------------------------------------------------
USE_PR_TABS = True
REAL_PR_URL = "https://github.com/your-demo-org/acme-checkout-service/pull/1"
```

That's it! The orchestrator will:
- Try to publish a PR tab when the channel opens
- Fall back to diff if `github_not_connected` is returned
- Log the outcome so you can verify which view was used

---

## Step 8: Test the Setup

1. Start the bot: `./run.sh`
2. Post your scenario's trigger phrase in Slack
3. Verify the PR tab appears (look for the PR icon in the channel tabs)
4. Click the tab to confirm it loads the real GitHub PR

If you see a diff instead of a PR tab:
- Check the bot logs for `github_not_connected` or other errors
- Verify all prerequisites are met (org install, approval, connected accounts)
- Confirm the PR URL is correct and accessible

---

## Setting PR Status

When you have PR tabs, you can also set the channel's PR status to reflect state:

```python
# In your scenario's check pass/fail logic, optionally set pr_status:
# Valid values: "open", "draft", "merged", "closed", "blocked", ""

# Example: mark as open (ready for review)
await slackcode.set_pr_status(client, channel_id, "open")

# Example: mark as blocked (needs user action)
await slackcode.set_pr_status(client, channel_id, "blocked")
```

Recommended priority order when rolling up multiple PRs:
`blocked > open > draft > merged > closed`

---

## Managing Multiple Scenarios

Each scenario can have its own repo and PR, or they can share a repo with
different branches/PRs:

**Option A: One repo per scenario** (cleaner separation)
```
your-demo-org/acme-checkout-service  → PR #1 for checkout redesign
your-demo-org/acme-billing-webhook   → PR #1 for billing webhook
```

**Option B: One repo, multiple PRs** (easier to maintain)
```
your-demo-org/acme-services
  ├─ PR #1: feat/checkout-redesign
  ├─ PR #2: fix/billing-webhook
  └─ PR #3: feat/sql-migration
```

Choose based on what makes sense for your demo stories.

---

## Limits

- **10 PR tabs maximum** per channel (separate from other view limits)
- Only **github.com** supported (no GitHub Enterprise Server, GitLab, Bitbucket)
- PR tabs don't count against the 15-tab channel limit

---

## Troubleshooting

### "github_not_connected" in logs

**Cause**: The GitHub App installation hasn't been approved in Slack admin dashboard.

**Fix**: Complete Step 5 (approve the installation).

### PR tab shows but is empty

**Cause**: Viewer hasn't connected their GitHub account, or lacks permission.

**Fix**:
- Viewer runs `/github signin` in Slack
- Admin grants permission in Feature Access > Slack Code

### "invalid_pr_url" error

**Cause**: The URL isn't a valid github.com pull request.

**Fix**: Ensure `REAL_PR_URL` matches this exact format:
```
https://github.com/<owner>/<repo>/pull/<number>
```

### "too_many_pull_request_views" error

**Cause**: Channel already has 10 PR tabs (the limit).

**Fix**: Remove an old PR tab before adding a new one:
```python
await slackcode.remove_view(client, channel_id, view_key="old-pr-key")
```

### Still seeing diffs despite USE_PR_TABS=True

**Cause**: Likely one of the prerequisites isn't met, so it's falling back gracefully.

**Fix**: Check the bot logs for the specific error. The orchestrator logs:
- `"Published PR tab for <url>"` on success
- `"GitHub not connected, falling back to diff view"` when not approved
- `"PR tab publish failed (<error>), falling back to diff"` for other errors

---

## Hybrid Approach

You can mix PR tabs and diffs across your demo set:
- **High-value demos** (customer-facing, big deals): use PR tabs to show the real thing
- **Internal demos** (training, quick walkthroughs): use diffs for simplicity
- **Demo-ware scenarios** (feature showcases, conference talks): use diffs for reliability

The generator supports both, and the choice is per-scenario.

---

## Keeping It Up to Date

Since PR tabs show **live** GitHub state:
- Keep your demo repos/PRs clean (don't use them for other work)
- If you need to reset a PR, force-push the branch to restore it
- Archive old demo repos/PRs when they're no longer used

**Benefit**: Unlike static diffs, you can update the PR once and all future demos
see the new content immediately.
