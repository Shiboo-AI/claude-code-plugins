# Shiboo.ai Claude Code Plugins

Marketplace for Claude Code plugins published by Shiboo.ai.

## Install

Add the marketplace:

```bash
claude plugin marketplace add Shiboo-AI/claude-code-plugins
```

Install the Shiboo Agent Companion plugin:

```bash
claude plugin install shiboo-agent-companion@shiboo
```

Reload plugins in an existing Claude Code session:

```text
/reload-plugins
```

## Plugin

`shiboo-agent-companion` bridges Claude Code idle and permission events to the
Shiboo Voice macOS app through local request and response files plus Shiboo
deep links.

The plugin registers `Stop`, `StopFailure`, `Notification`, and
`PermissionRequest` hooks. It is **macOS only** (it relies on the `open` command,
the `shiboo://` URL scheme, and `pgrep`); on other platforms the hooks fail
closed and exit without affecting Claude Code.

## Managed Deployment

Corporate Claude Code deployments that restrict marketplaces must allow this
marketplace in managed settings.

```json
{
  "extraKnownMarketplaces": {
    "shiboo": {
      "source": {
        "source": "github",
        "repo": "Shiboo-AI/claude-code-plugins"
      },
      "autoUpdate": true
    }
  },
  "enabledPlugins": {
    "shiboo-agent-companion@shiboo": true
  }
}
```
