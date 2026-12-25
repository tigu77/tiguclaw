# antigravity

[한국어](README.ko.md)

Runs the assistant on Gemini through your own Google Antigravity subscription. It starts the unmodified
Antigravity CLI (`agy`) once per turn and talks to it over ACP.

Connect it from Plugins → antigravity in the dashboard: it installs `agy`, signs you in and adds the model. Terms, data and limits: [setup guide](../../docs/setup.en.md#gemini-google-antigravity-subscription).

**Setting:** `agyPath` — absolute path to `agy`. Leave it empty to look in `PATH`, `~/.local/bin`,
`/opt/homebrew/bin`, `/usr/local/bin` (Windows: `%LOCALAPPDATA%\agy\bin`). The working folder is never searched.

**It refuses to start** (before your request is sent, so another model in the pool can take over) when:

- `agy` is missing or older than 1.6.2, or its settings or sign-in can't be read
- `agy` is set to an API key or Google Cloud (not a subscription)
- `agy` didn't open with tiguclaw's own agent, or the hook that makes it ask before using tools isn't loaded
- the working folder isn't trusted and contains `.agents`, `.agent`, `_agents` or `_agent`
- on a Mac, the login keychain file doesn't exist (`agy` is not run at all; the keychain is never read)

**During a turn** `agy` handles only file reads and edits and web search itself; the core supplies the rest over
MCP. Your hooks apply to everything except web search.

What makes `agy` ask first is the `force_ask` hook in `agent-root/.agents/hooks.json`. It is loaded with `--add-dir` only into the `agy` that
tiguclaw starts; your own `agy` settings (approval mode, credits) are neither changed nor required. Because `agy` lets a call through when a hook
fails to run, the turn is stopped as soon as a tool finishes without having asked. What it already did can't be undone.

Not verified yet: the real `agy` on Windows and Linux (on Windows, only a stand-in for `agy` was tested), completing a Google sign-in from another device by pasting the code, a locked keychain, and whether extra charges are really blocked after the quota runs out.
