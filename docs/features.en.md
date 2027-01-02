# Full feature list

The README carries only **eight** — the ones that answer "why not use something else."
Everything else lives here. Nothing was dropped.

[← README](../README.md) · [한국어](features.ko.md)

## What it does

- **Claude Code's tools, as they are** — read/write/edit files, run shell, web search, skills, sub-agents, hooks, slash commands, persistent memory.
- **Many LLMs, one assistant** — `anthropic`, `openai`, `codex` (ChatGPT), and `google` (Gemini) ship built in, and **any OpenAI-compatible endpoint** (a local server like Ollama, OpenRouter, Groq, vLLM, your own) drops in with a few lines of config. Gemini on a Google Antigravity subscription also works, [connected from the dashboard](setup.en.md#gemini-google-antigravity-subscription). Mix them with a single `provider:model` line. Switch freely and the abilities come along — shell, search, files, delegation all run on **the same tools whatever the model is**, so swapping models doesn't change the answer you get.
- **Always on** — runs as a background service and restarts itself if it ever dies.
- **Updates itself on request** — just ask it to update (or send `/update`). It pulls the latest, restarts, and pings you when it's back — no manual `git pull`. Your memory and sessions carry over, and if the new code won't install or build, it tries to roll back to the previous version — if the rollback doesn't complete, it tells you which step failed and how to recover. When there's something to pull, the **dashboard tells you** in the top right, so you never have to go looking — click it and the page refreshes itself once the daemon is back.
- **Asks with buttons, not just text** — when it needs you to choose, it offers tappable options (Telegram and dashboard buttons, numbered in the CLI) — the same on every channel.
- **Talk, don't type** — send a voice note on Telegram or press-and-hold the mic in the dashboard; it transcribes and gets to work. Transcription is config-driven like everything else — a local model or a cloud one, your call.
- **Say something mid-task** — send a message while it's already working and it folds it into the turn in progress, instead of making you wait for the end or start over.
- **One personality, many channels** — Telegram, CLI, HTTP, and the web dashboard all reach the same assistant and share one conversation memory. Start on your phone, finish at your desk.
- **Delegates the heavy & the trivial** — hands a whole goal to a **manager** (which staffs it out as needed) so the chat stays free, and lighter work to a cheaper model — set a tier profile such as `low` and it goes there (with none set, one default model does everything).
- **Several at once, and nothing forgotten** — it can start a handful of sub-agents and keep talking to you meanwhile. Whoever handed out the work **can't finish until the results are back**, so nothing gets dropped on the floor. Steer them mid-flight, or stop them.
- **Learns from your reactions** — corrections and approval of how it answered become one-line rules it follows from the next conversation on. When the meaning is clear it records the rule and tells you; it asks only when unsure. When it spots a workflow worth reusing — even the first time it sees one — it offers to save it as a skill in the right place (project-local or shared). Any rule it recorded comes off whenever you say so.
- **Notices its own trouble** — it sweeps its own recent history for things that went wrong quietly (a scheduled message that never arrived, a job that died) and tells you first. Where the fix is safe and reversible — resending that one message, say — it just does it and says so; anything else it brings to you.
- **When it stalls, it says so** — if a tool hangs with no response, it tells you on screen, and pings your Telegram if that's where you were talking. If nothing comes back it cuts the turn. No more wondering whether it's working or stuck.
- **Rename a conversation by asking** — "call this one 'billing refactor'" is enough. Handy once several conversations are running at once.
- **Pass a message to another conversation** — ask something like "tell the 'billing refactor' conversation to run the tests first", and the assistant there handles it when its turn comes. Both conversations keep a record. Replies continue in the receiving conversation, and approvals from the first one don't carry over.
- **Your data stays home** — sessions, memory, and the database all live locally under `~/.tiguclaw`.
- **Ask from the dashboard, get pinged on Telegram** — flip 📤 in the composer to mirror replies to another channel, so long jobs that finish while you're away still reach your phone. **Reply to that message and it lands back in the conversation that produced it** — even when several conversations share one chat.
- **It suggests your next message** — after a turn, a grey draft sits in the composer; Tab (or tap the input on mobile) fills it in. Sending is still yours. It costs a few tokens per turn, so you can turn it off in **Settings**.
- **Outbound calls are logged too** — HTTP endpoints you opened and LLM gateway calls share one view. Not the content: just which model handled how many messages, with tokens, duration, and success.
- **Pick your language** — change it in settings and the dashboard, notices and command replies follow (English and Korean ship in the box). If you haven't picked one, the dashboard follows your browser's language and notices follow this computer's language, falling back to English. To add a language, drop a single `<language>.json` into `locales/` under your home — no code changes — and the same file can reword any existing message by key. **A half-finished translation won't break anything**: missing lines fall back to English, so you can translate a few at a time.
- **Refresh without losing your place** — the view you were on, your session tabs, and the background panel all come back.

## What's different

Where it diverges from similar tools.

- **A web dashboard.** Watch the work happen step by step — reasoning and tool calls in the order they occur, edits with diffs and real file line numbers. Session tabs hold parallel conversations; a side panel tracks background jobs. Scrollback survives restarts, and the composer has shell-style ↑/↓ history and `#tags` for context.

<p align="center">
  <img src="../assets/dashboard.png" alt="tiguclaw dashboard — chat, tool steps, background jobs panel" width="900">
  <br><sub>The web dashboard — every step as it happens, with managers and sub-agents running live in the side panel.</sub>
</p>

- **Works on a phone.** The dashboard has its own mobile layout rather than a shrunken desktop one — drawer navigation, master-detail panels, a chat input built for a phone keyboard. Check a long-running job or kick off a task from the couch, then finish it at your desk in the same conversation.
- **Branch a conversation.** «Branch this conversation» on a session tab (or `/fork` on Telegram) starts a new conversation that inherits everything so far; «Branch up to here» on an assistant reply inherits everything up to that reply. The original stays untouched while you try another direction. When the branch settles something, «Send conclusion to …» (`/fork back` on Telegram) hands it back: the branch's assistant summarizes what was decided — including what its managers did — and sending again only carries what's new since the last time. Replies that are already in the summarized part of a long conversation can't be branched from yet.
- **Click a file in the conversation to open it.** File links in replies and attachment cards open Markdown, text, PDFs, images, video, and audio in a new tab. Documents such as PowerPoint are downloaded, except that a link in a reply opens the document in its default app when you're on the computer running tiguclaw and the file is in a registered project or the `workspace` folder. Right-click or long-press for the file menu, which you can extend with skills. See [Opening files and the file menu](#opening-files-and-the-file-menu).
- **Projects.** Point at a folder and say "register this as a project", or skip the folder entirely — "let's start a project for X" and it creates the working folder for you. Either way it writes the `PROJECT.md` (description, status) and registers it; an existing one is used as-is. After that, `#name` is enough to mean that project, and its own skills, sub-agents, and MCP tools come along. **Link** it to a conversation (`＋ Project` above the input, `/project` on Telegram, or just ask) and the whole conversation stays in that project's context without tags, with its commands one click away on the 📁 chip. Give a command a `run:` line and it becomes a button that runs right in that folder, without the assistant (deploy, build, test). The same menu can open the project's folder, and a command written once in your home or a plugin (`scope: projects`) shows up in every project's menu.
- **Connect any MCP server, on the fly.** Ask it to add an MCP server and it wires up those external tools — globally or scoped to a single project — without touching the core. That covers servers that run on your machine and remote servers you reach by URL; for servers that need a browser sign-in (OAuth), sign in through the link the assistant gives you.
- **Model tiers you actually control.** Name model profiles — `default`, `high`, `mid`, `low` — as cross-provider pools with automatic fallback. The main turn runs one tier while sub-agents and managers run another; edit them just by asking, or list them with `/models`.
- **Watch the work happen.** Sub-agents and long-running managers run as tracked jobs you follow in the dashboard — status, steps, results.
- **A widget panel.** Keep cards in a panel on the right that opens from any screen; on desktop it sits next to the background panel.
  **Place them by talking** — *"put what's running at the top of the widget panel"* — or drag a handle to reorder.
  Widgets come from plugins, so you install only the ones you want.
  If you use a Claude, Codex, or Gemini subscription, turn on the limits widget on that subscription plugin's detail page to see usage and reset times together.
- **It can see the screen and use it.** The assistant looks at that machine's screen, then clicks, types, presses shortcuts, drags and scrolls — on macOS and Windows, with nothing to install. ★**These actions cannot be undone.** The feature **ships enabled**: on macOS it can do nothing until you grant Screen Recording and Accessibility, which the system asks for separately. **Windows does not ask** — turn `computer-use` off in settings if you don't want it. It stays out of the way while you are typing or moving the mouse.
- **Extend it by asking.** New slash commands, HTTP endpoints, scheduled jobs, reusable skills — it adds them as *data* under your home, never by patching the core (so updates stay clean). Slash commands can be grouped in subfolders that open as groups in the menu, and you can ask the assistant to "put the deploy commands in one group".
- **Use it as your apps' LLM backend.** Point any OpenAI-compatible client at the built-in gateway (`POST /v1/chat/completions`, `GET /v1/models`) and your own app inherits the whole pool — cross-provider fallback, images in, tool calls passed straight through, streaming if you ask for it. One endpoint instead of one SDK per provider. Off until you set a gateway token, and it answers as *your app*, never as the assistant.
- **See what a turn costs — and what actually answered.** Every turn shows tokens in / out and the cache-hit rate right in the chat, so waste is visible instead of theoretical. Each reply, tool run, and background job is labelled with the model that *actually* produced it — which is not always the tier you asked for, once a rate limit sends work to a fallback. `/status` names any model that's cooling down. You can rename and recolor the adapter badges on conversation cards in the `theme.css` in your home: for example, put `--badge-codex-name: "GPT";` and `--badge-codex-color: #7c3aed;` inside `:root`. Remove the lines to go back to the defaults.
- **Hooks that run on every model.** Drop a Claude Code-style `hooks` block in `settings.json` to observe or block tool calls (and gate turns), and the *same* config behaves identically whether the turn runs on `anthropic`, `codex`, or `openai`. See [Hooks](hooks.en.md).


## Things you can ask it

Talk to it like a capable teammate — from Telegram, the CLI, or HTTP. A few examples:

**Code & your machine**
- "Fix the failing test in `~/projects/api` and open a branch."
- "What's eating my disk space? Clean up the obvious junk." *(it asks before deleting anything)*
- "Read these files and explain how auth works."

**Research & writing**
- "Research today's AI news and send me a short digest."
- "Draft a reply to this message: …"
- "Compare two libraries for my use case and recommend one."

**Long jobs, without the wait**
- "Scrape these 40 pages and build a table." → it hands the heavy work to a background manager and keeps chatting, then pings you when it's done.
- Routine, bulk, or simple tasks can go to a free local model — connect Ollama and point a lower tier in your model profiles at it, and that's where they land.

**Remember & schedule**
- "Remember that I prefer TypeScript and 2-space indents." → it persists across every chat.
- "Every weekday at 9am, send me a summary of X."
- "Check in 30 minutes whether the build finished." → a one-shot timer; it follows up in the conversation where you asked.
- "Carry on once I've installed this." → if a new file or folder shows that you're done, it picks up on its own. If nothing appears by the time limit, it tells you once. For steps it can't detect that way, such as signing in, you press a "Done" button.
- "What did we decide about the database last week?"

**Make it yours — just by asking**
- "Add a `/standup` command that asks me three questions." → it registers the command (your Telegram menu updates live).
- "Expose an HTTP endpoint my other app can call to do X." → it wires it up, no changes to the core.
- "Turn this workflow into a reusable skill."

**Reach it anywhere** — your phone (Telegram), your terminal (CLI), or your own apps (HTTP). Same assistant, same memory.

> It has shell & file access to your machine, and **asks for your OK before anything destructive or irreversible** (see [`docs/security.en.md`](security.en.md)).

## Opening files and the file menu

This applies to file links and attachment cards in dashboard conversations.

**Click a file to open it.**

| File | On the computer running tiguclaw | On another device |
|---|---|---|
| Text, code, Markdown | New tab | New tab |
| PDF, images, video, audio | New tab | New tab |
| Documents such as PowerPoint or Excel | Default app | Download |
| Archives, executables, unknown types | Download | Download |

- Markdown shows formatted, and you can switch to the raw text. Relative links inside a document (`../notes/plan.md`) open from that document's folder, so you can move from one document to the next. Relative links in attached documents don't open because the original location is unknown. Long documents are formatted too. If a document has headings, pick one under **Contents** to jump to it. Parts that are too long or complex to format show as raw text, with a note saying so. **Wrap lines** fits source and text files to the screen width, or turns that off. HTML opens as the original file in a browser. There's no size limit, and scripts and outside connections work, so open only files you trust. If you click an original file inside a registered project or the `workspace` folder from the default browser or Safari on the Mac running tiguclaw, it's handed to that Mac's default web browser (a blank tab appears briefly and closes). If you click from another device or browser, open an attachment, or tiguclaw can't be sure the click came from that Mac, it opens in a new tab in your current browser. On Windows and Linux it's always a new tab. A page in a new tab can't read your dashboard sign-in or conversations. Files it loads by relative path (CSS or images in the same folder), relative links to other HTML files, and browser storage (`localStorage`, cookies) don't work there either. Use "Preview" to see the source. SVG is shown as text. Text and Markdown over 2MB show in parts of up to 2MB (Markdown stays formatted, and Contents covers the part you're viewing); use "Previous part" and "Next part" to go through the whole file. If the file changes while you're viewing it, you'll see a notice and a "Start over" button. Very large HTML files with many tags can slow the browser down while they open. If a file isn't text, the tab says why it can't be shown and offers a download button.
- Only files inside a registered project folder or the `workspace` folder in your tiguclaw home (where the assistant works) open in the default app. Other documents, and documents you attached, download instead.
- Clicking a folder link on the computer running tiguclaw opens the folder in Finder or File Explorer. Packages that are really folders, such as apps, are only shown in place, not run. Other devices tell you it's a folder.
- You count as being on the computer running tiguclaw when you connect through that computer's own address, such as `localhost`. If you go through a Tailscale name or a proxy, you're treated as another device even on the same computer. A remote connection through an SSH tunnel, on the other hand, can look like the same computer.

**The menu depends on what you right-click.** On a phone, long-press file links and attachment cards, and tap ⋯ on a card for the message menu.

| Where | Menu |
|---|---|
| Text in a card | Message menu |
| File link or attachment card | File menu (⋯ on an attachment card opens it too) |
| Web link | Your browser's own menu |

The built-in file menu items are Preview (text files, in a dashboard window), Open, Show in Finder (Show in File Explorer on Windows), Download, Copy contents (text files), and Copy path. You only see the ones that suit that file and device. The ⋯ menu in a preview window or tab that's already showing the file leaves out Preview and Open. Copy contents copies the full original text, not the formatted view, and tells you why if the file is over 2 MB or can't be read. For a file link in a reply, Open uses the default app on the computer running tiguclaw and a new tab on other devices. Executables, and files outside your registered projects and the `workspace` folder, aren't opened in an app; you'll see the reason instead. The same goes for `.py` files, because opening them can run them, and on Windows for other scripts such as `.js` and `.sh`. Show in Finder only shows where a file is and doesn't run it, so it works for files in other folders too. Neither works for secret files such as `.env`, and neither does Copy contents. An attachment card is the copy sent to the conversation, so Open always uses a new tab, and Show in Finder and Copy path aren't there.

### Add your own item to the file menu

**Just ask the assistant.**

- Add: "Add an item to the file menu that sums up Markdown files in three lines"
- Change: "Show 'Three-line summary' in the file menu for txt files too"
- Remove: "Take 'Three-line summary' off the file menu"

**Or write it yourself.** Save this as `skills/quick-summary/SKILL.md` in your tiguclaw home (`~/.tiguclaw` by default), then refresh the dashboard.

```markdown
---
name: quick-summary
description: Sum up one file in three lines.
context-menu:
  - on: file
    label: "Three-line summary"
    icon: "📝"
    ext: md, txt
---
Read the one file named in the message and reply in the conversation with a three-line summary.
Do not change the file.
```

"📝 Three-line summary" now appears at the bottom of the file menu for `.md` and `.txt` files. Clicking it sends the conversation a message asking to run this skill on that file, and the assistant follows the skill's instructions.

| Field | Meaning |
|---|---|
| `on` | Which menu it goes in. Use `file` for the file menu. Required. |
| `label` | The name shown in the menu. Required. |
| `icon` | One emoji shown before the name. |
| `ext` | The extensions it appears for, separated by commas on one line. Leave it out to show the item for every file. |
| `danger` | Set to `true` to ask for confirmation before it runs. |

**If your item doesn't show up**, check these first.

- Did you refresh the dashboard? Adding, changing, and removing items all take effect after a refresh.
- Is `ext` on one line, like `ext: md, txt`? An empty value or a multi-line list drops the item.
- Is the skill under `skills/` in your home? Menu items in project-only skills aren't read.

You can't remove or change the built-in items this way.

## How it's built

- **Core** — one LLM runtime (adapter pool: claude / codex / openai — OpenAI-compatible connections such as google or a local server go through the openai adapter) + router + SQLite store (sessions, memory, transcripts).
- **Channels** — Telegram / CLI / HTTP adapters render one abstract intent per channel.
- **Plugins** — extend without touching the core. Beyond tools, triggers and channels, a plugin can add **screen and settings** too: draw its own card in a reply or in the widget panel, add its own rows to the settings page, and bring its own translations. Like a Claude Code plugin, it can also ship hooks (`hooks/hooks.json`). To see what's installed, open **Dashboard → Plugins** (listing names here would go stale every time one is added).
- **Capabilities are data** — agents, skills, memory, and hooks under `<home>/` extend the assistant endlessly (a microkernel + plugin ecosystem).

---

Related — [Hooks](hooks.en.md) · [LLM gateway](gateway.en.md) · [Setup & operations](setup.en.md) · [Security](security.en.md)
