# Shiboo Agent Companion

Claude Code plugin that bridges agent lifecycle and permission events to
Shiboo Agent Reply.

## Install

```bash
claude plugin marketplace add Shiboo-AI/claude-code-plugins
claude plugin install shiboo-agent-companion@shiboo
```

## Platform support

This plugin is **macOS only**. It opens the Shiboo Agent Reply window with the
`open` command and the `shiboo://` URL scheme, and detects the running app with
`pgrep -f "Shiboo Voice"`. On Linux and Windows the hooks fail closed (the
running check returns `false`) and exit without affecting Claude Code. Windows
and Linux support is not implemented.

## Hooks

The plugin registers:

- `Stop`
- `StopFailure`
- `Notification`
- `PermissionRequest`

`Stop` and `PermissionRequest` create local request/response files under
`/tmp/shiboo-agent-companion` by default and open a `shiboo://` deep link for
the Shiboo Voice app. The `Notification` hook surfaces `idle_prompt`
notifications as a non-blocking idle card; because Claude `Notification` hooks
cannot block, permission prompts are handled by the `PermissionRequest` hook.
