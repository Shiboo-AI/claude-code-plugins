# Shiboo Agent Companion

Claude Code plugin that bridges agent lifecycle and permission events to
Shiboo Agent Reply.

## Install

```bash
claude plugin marketplace add Shiboo-AI/claude-code-plugins
claude plugin install shiboo-agent-companion@shiboo
```

## Hooks

The plugin registers:

- `Stop`
- `StopFailure`
- `Notification`
- `PermissionRequest`

`Stop` and `PermissionRequest` create local request/response files under
`/tmp/shiboo-agent-companion` by default and open a `shiboo://` deep link for
the Shiboo Voice app.
