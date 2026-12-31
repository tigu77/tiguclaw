# Hooks

Shell commands the assistant runs at defined moments. It uses **Claude Code's `settings.json` `hooks` format as-is**, so hooks you already wrote carry over unchanged.

Hooks are shell commands the assistant runs at defined moments — to observe what it's doing, or to block an action before it happens. They use the **same `hooks` format as Claude Code's `settings.json`**, so if you already write Claude Code hooks, they carry straight over.

Five events are wired up:

| Event | When it fires | Typical use |
|---|---|---|
| `UserPromptSubmit` | before a turn starts | log or gate incoming prompts |
| `PreToolUse` | before a tool runs | **block** a tool call (e.g. deny writes to a path) |
| `PostToolUse` | after a tool returns | observe / audit tool results |
| `SubagentStop` | after a delegated sub-agent finishes | review or record delegated work |
| `Stop` | after a turn finishes **successfully** | post-turn notifications or logging |
| `StopFailure` | when a turn ends with an **error** | failure alerts, incident logging |

> ★**`Stop` and `StopFailure` are mutually exclusive.** Exactly one fires per turn — `Stop` on
> a clean finish, `StopFailure` on an error. To do something *every* time a turn ends, register
> **both**. `StopFailure` receives, as `error`, the same (secret-redacted) message the user sees.
>
> ★**Neither fires when the user cancels with `/stop`.** A cancellation is not a failure.

Each hook receives a small JSON payload on stdin (`tool_name`, `tool_input`, `cwd`, and so on). For `PreToolUse`, exit code `2` blocks the tool — the assistant sees your reason (on stderr) in place of the tool result and moves on. Any other non-zero exit is isolated and logged, so a broken hook never takes the daemon down.

Add a block to `<home>/settings.json`. The optional `matcher` is a regexp against the tool name (empty = every tool):

```jsonc
{
  "hooks": {
    "PreToolUse": [
      {
        "matcher": "Write|Edit",
        "hooks": [
          { "type": "command", "command": "~/.tiguclaw/hooks/guard-writes.sh" }
        ]
      }
    ],
    "PostToolUse": [
      {
        "matcher": "",
        "hooks": [
          { "type": "command", "command": "~/.tiguclaw/hooks/audit.sh" }
        ]
      }
    ]
  }
}
```

A guard script might exit `2` to refuse any write outside a directory you allow:

```bash
#!/usr/bin/env bash
read -r payload
path=$(printf '%s' "$payload" | jq -r '.tool_input.file_path // empty')
case "$path" in
  "$HOME"/projects/*) exit 0 ;;              # allow
  *) echo "writes are only allowed under ~/projects" >&2; exit 2 ;;  # block
esac
```

A few things worth knowing:

- **The same config runs on every LLM.** One `settings.json` `hooks` block behaves identically whether the turn runs on `anthropic`, `codex`, or `openai` — a single hook engine drives all three, so there's nothing provider-specific to learn or maintain.
- **Per-project hooks.** Put the same block in `<project>/.tiguclaw/settings.json` and it fires only while the assistant works in that folder. The global and project layers **stack; they don't override** — a safety hook set globally can't be silently switched off by a project's settings. In a folder you haven't registered as a project, its hooks stay off and the assistant asks before turning them on.
- **Claude Code hooks are separate.** Hooks in `.claude/settings.json` aren't tiguclaw hooks. They run only when Claude is answering, not on other models, and they run without asking even in folders you haven't registered. If a hook must hold on every model, copy it to `<project>/.tiguclaw/settings.json`. If you keep it in both places, it runs twice on Claude.
- **Plugin hooks.** `hooks/hooks.json` in an enabled plugin's folder (the same format as Claude Code plugins) is read too. Those hooks run **after** your home and project hooks, so they don't run if your own hook blocks first, and their output is labeled with the plugin it came from. See the [plugin guide](plugins.en.md), §6-2.
- **You can watch them.** Hook runs show up in the dashboard's activity monitor (a blocked call is tinted red), and every registered hook is listed under the **🪝 Hooks** category in the dashboard inventory.

Hooks **observe and block** tool calls. Whatever a `UserPromptSubmit` hook writes to stdout becomes **context the assistant reads** before deciding. A `PreToolUse` hook **blocks with exit code 2** and its stdout is not used. Not supported yet: **rewriting a tool's input**, and Claude Code's **JSON decision output** (`permissionDecision` and friends) — blocking goes by exit code only, so a Claude Code hook that blocks via JSON needs to exit with code 2 instead.

---

[← README](../README.md) · [한국어](hooks.ko.md)
