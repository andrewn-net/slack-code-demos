# PR Tabs Quick Reference

Quick guide for using PR tabs in your demos.

## In Your Scenario File

Add these two lines to opt into PR tabs:

```python
USE_PR_TABS = True
REAL_PR_URL = "https://github.com/your-demo-org/demo-repo/pull/123"
```

The orchestrator will:
1. Try to publish a PR tab when the channel opens
2. Fall back to diff if GitHub isn't connected
3. Log which view was used

## API Functions (agent/slackcode.py)

### Publishing a PR tab

```python
result = await slackcode.set_pr_view(
    client, channel_id,
    pr_url="https://github.com/owner/repo/pull/123",
    view_key="owner/repo#123",  # optional but recommended
    name="Pull Request"  # optional tab label
)
```

### Setting PR status

```python
# Set the channel's PR status badge
await slackcode.set_pr_status(client, channel_id, "open")
# Valid: "open", "draft", "merged", "closed", "blocked", ""
```

### Extracting PR key from URL

```python
view_key = slackcode.extract_pr_key(pr_url)
# "https://github.com/acme/web-app/pull/123" → "acme/web-app#123"
```

### Removing a PR tab

```python
await slackcode.remove_view(
    client, channel_id,
    view_key="owner/repo#123"
)
```

## Graceful Degradation

The publish logic automatically falls back:

```python
# In listeners/events/slack_code.py
result = await _publish_code_view(
    client, code_channel_id, scenario,
    branch=branch, patched=False
)
# → Tries PR tab if USE_PR_TABS=True
# → Falls back to diff if github_not_connected
# → Logs the outcome
```

You don't need to handle fallback logic in your scenario — it's automatic.

## Common Errors

| Error | Meaning | Action |
|---|---|---|
| `github_not_connected` | GitHub App not approved in Slack | Complete setup (see `pr-tabs-setup.md`) |
| `invalid_pr_url` | URL format wrong | Must be `https://github.com/<owner>/<repo>/pull/<number>` |
| `too_many_pull_request_views` | 10 PR tabs limit hit | Remove an old one first |
| `unsupported_pr_host` | Not github.com | Only github.com is supported |

## Limits

- **10 PR tabs** maximum per channel
- **Only github.com** (no GHE, GitLab, Bitbucket)
- PR tabs don't count against the 15-tab channel limit

## Full Setup

See [`pr-tabs-setup.md`](pr-tabs-setup.md) for complete prerequisites and step-by-step setup.
