# Setup & operations

Back to [README](../README.md) · [한국어](setup.ko.md)

For people who just installed tiguclaw — or are about to. For *what it is*, see the [README](../README.md).

### Pick a provider

| Provider | How |
|---|---|
| **Ollama (local)** | No key, free, offline. Install Ollama and add its address to `settings.json` ([below](#ollama-local)). (Smaller models, lower quality.) |
| **Anthropic API key** | Grab one at console.anthropic.com — easiest, pay-as-you-go. |
| **Claude subscription** ⚠️ | Use your Claude Pro/Max plan — onboarding **mints the token for you** (`npm run claude-auth`; you just log in). No API key, no per-token billing. **Terms caveat — see [below](#before-you-use-a-subscription-token).** |
| **OpenAI API key** | platform.openai.com — pay-as-you-go. |
| **codex (ChatGPT subscription)** ⚠️ | After install, run `npm run codex-auth` to log in. **Terms caveat — see [below](#before-you-use-a-subscription-token).** |
| **Gemini (Google Antigravity subscription)** ⚠️ | Choose `later` in the wizard, then connect under **Plugins → antigravity** in the dashboard. It installs what it needs and adds the model; you only sign in to Google ([below](#gemini-google-antigravity-subscription)). |
| **Anything OpenAI-compatible** | OpenRouter, Groq, Together, vLLM, your own endpoint — add it in `settings.json`, no code. See below. |

#### Adding an OpenAI-compatible provider

Any endpoint that speaks the OpenAI API works as a first-class provider — you don't
write an adapter, you write three lines. Put this in `<home>/settings.json`:

```json
{
  "models": {
    "providers": {
      "openrouter": {
        "adapter": "openai",
        "baseURL": "https://openrouter.ai/api/v1",
        "apiKeyEnv": "OPENROUTER_API_KEY"
      }
    }
  }
}
```

Then set `OPENROUTER_API_KEY` in your `.env` and use it anywhere a model is named:
`openrouter:anthropic/claude-sonnet-5`, in a model profile pool, as a fallback target.
OpenRouter alone puts a few hundred models one line away.

For a server that needs no key (a local server such as Ollama or LM Studio), set `"apiKeyEnv": null`.

**You don't have to memorise names.** Once it's attached, `/models` queries that provider and
lists what it has — and where the vendor tells us, each model carries its context size and
whether it supports tools, like `[131K · tools✅]` (nothing is shown when the vendor doesn't
say — we don't pretend to know). One caveat: **being listed doesn't guarantee it works** —
vendors sometimes keep retired models in the list, so if the one you picked fails, we'll tell
you why.

Notes: the key lives in your environment, never in the file (`apiKeyEnv` is the variable
*name*). Built-in provider names can't be redefined — writing `anthropic` here is ignored,
so a stray config can't quietly reroute a trusted name somewhere else. An `adapter` other
than `openai`, `claude`, `codex-oauth`, or `plugin:<name>` is rejected rather than half-working.

### Getting your keys & tokens

Step-by-step — you only need the provider you picked (you chat in the web dashboard; add a Telegram bot if you also want Telegram). `onboard` prompts you for each and shows these hints inline.

**Telegram bot token** (optional — to chat from Telegram too)
1. In Telegram, open **[@BotFather](https://t.me/BotFather)** → send `/newbot`.
2. Give it a display name, then a username ending in `bot` (e.g. `my_assistant_bot`).
3. BotFather replies with a token like `123456:ABC-DEF…` — copy it.
4. *(Recommended — lock to 1:1)* send `/setjoingroups` → **Disable**, and `/setprivacy` → **Enable**.

**Your Telegram user ID** (the owner allowlist)
- Easiest: during `onboard`, just send your bot one message — it auto-detects your ID.
- Already installed? In the dashboard, open Plugins → **telegram-channel**, put in the token and restart, then message the
  bot once and pick yourself under «Find my ID» (no `.env` editing).
- Manual: message **[@userinfobot](https://t.me/userinfobot)** — it replies with your numeric `Id`.

**Anthropic API key** (`sk-ant-…`)
1. Sign in at **console.anthropic.com**.
2. **Settings → API Keys → Create Key** → name it → copy (shown only once).
3. Add credit under **Plans & Billing** (pay-as-you-go).

**Claude subscription** (use your Claude Pro/Max plan instead of an API key) — ⚠️ [terms caveat](#before-you-use-a-subscription-token)

Pick **claude-sub** in the wizard and you're done. We mint the token for you — a browser opens,
you log in, that's it. Nothing extra to install (the `claude` binary used to mint it ships as a
dependency and is installed by `npm ci`).

To re-mint it later or switch accounts, any time:

```bash
npm run claude-auth      # or: tiguclaw claude-auth
```

You can also mint it from the dashboard with the **Get subscription token** button: log in on the new tab, paste the code it shows, and the token is saved and picked up without a restart. On Windows the issuer opens in a new window and saves the token itself once you sign in. On macOS or Linux without `python3`, the dashboard points you to the command above.

**OpenAI API key** (`sk-…`)
1. Sign in at **platform.openai.com**.
2. **API keys → Create new secret key** → copy.
3. Add credit under **Billing**.

**Google Gemini key** (optional)
1. Go to **aistudio.google.com** → **Get API key → Create API key** → copy. (Generous free tier.)

**codex (ChatGPT subscription)** — *no key to paste* · ⚠️ [terms caveat](#before-you-use-a-subscription-token)
- After install, run `npm run codex-auth`: it opens a login URL → sign in to ChatGPT → approve. The token is saved and auto-refreshed. (Needs a ChatGPT Plus/Pro subscription.)

#### Ollama (local)

*No key*
1. Install from **ollama.com** (`brew install ollama` on macOS).
2. Pull a model: `ollama pull llama3.2` (or `ollama pull qwen2.5:7b` for better quality).
3. Add the connection to `<home>/settings.json` (use the other machine's address if Ollama runs elsewhere):
   ```json
   { "models": { "providers": { "ollama": { "adapter": "openai", "baseURL": "http://localhost:11434/v1", "apiKeyEnv": null } } } }
   ```
   Now you can use it as `ollama:qwen2.5:7b`.

#### Gemini (Google Antigravity subscription)

*No key to paste* · In the dashboard, open **Plugins → antigravity** and press **Install and connect** (or **Connect** if you already have it). The only thing left for you is signing in to Google.

1. If Google's official Antigravity CLI (`agy`, about 110 MB) isn't there, tiguclaw downloads it from Google and installs it. No administrator rights needed. If you already have it, yours is used; if it's older than 1.6.2, you're asked before it's updated.
2. Sign in with your Google account in the browser. `agy` keeps the sign-in, and tiguclaw never reads it. If you press the button on the computer that runs tiguclaw, a browser opens and the rest happens by itself once you sign in. On a phone or another computer, sign in on the new tab and paste the code Google shows you into the box on the screen. A code only works with the page opened for that attempt.
3. When it's done, `gemini` appears in your model list. Your default model stays as it was; Gemini becomes the default only if nothing else is connected. If you never made a profile, the models you were already using show up in the list as `auto`.

The same screen shows how much quota is left and lets you disconnect. Disconnecting leaves `agy` installed and signed in. In the setup wizard, choose **later** and it will point you to this screen.

<details><summary>Do it from a terminal instead</summary>

1. Install the [Antigravity CLI](https://antigravity.google/docs/cli/getting-started) and run `agy login`, **as the same computer user that runs tiguclaw**.
2. Press **Connect** in the dashboard, or add this to `<home>/settings.json`:
   ```json
   {
     "models": {
       "providers": { "gemini": { "adapter": "plugin:antigravity" } },
       "profiles": { "gemini": { "pool": ["gemini:gemini-4-neon"] } }
     }
   }
   ```
   Once you write a profile yourself, only the profiles you wrote are used, not the default that was picked automatically.

</details>

Good to know:
- **Works:** chat, reading and writing files, shell, web search, subagents and managers, follow-up messages mid-turn, summaries, hooks (except on web search). **Doesn't:** blocking or observing web search with hooks, fast mode, the gateway and restricted endpoints, `/compact`. `agy` doesn't report how many model calls it made, so that count shows as unknown.
- **Your `agy` settings are not changed.** Whether it may use credits is also whatever you set in `agy`.
- **Asking before tools run:** only when tiguclaw runs `agy`, it adds a hook that makes `agy` ask first, so file reads and writes go through tiguclaw's blocking rules and hooks. Using `agy` yourself is unaffected. If tiguclaw can't confirm the hook is loaded, it doesn't start.
- **If that hook breaks:** when the hook itself fails to run (a timeout or a crash, for example), `agy` doesn't block the call; it goes ahead under the approval mode you set in `agy`. A write in your working folder, for example, could then finish without passing tiguclaw's blocking rules. tiguclaw stops the turn only after it sees that the tool finished, and can't undo files that already changed. If several tools were running at once, more than one could get through. We infer this from the failure rules in the [official docs](https://antigravity.google/docs/hooks); we have never seen it happen.
- If the connection breaks after tiguclaw has handed over your request, it isn't rerun on another model, so nothing is done twice.
- **Follow-ups:** within a conversation, tiguclaw continues the `agy` conversation instead of resending what came before. It starts a new one from tiguclaw's own record if the model, instructions, or memory changed, another model answered in between, you were away for more than 45 minutes, or the conversation grew a lot. Either way, it remembers what was said.
- When a new one starts, a long conversation may not fit in full. tiguclaw answers right away instead of waiting for a summary, tells you if something was left out, and tidies up after the reply. Once that's done, your next message starts one more new conversation to fill in what was missing.
- If you have global hooks in `~/.gemini/config/hooks.json`, they also run in the `agy` that tiguclaw starts.
- **Data:** your conversation goes to Google, which may use it to improve its products; you can turn that off in Antigravity's settings (Enable Telemetry). `agy` also keeps conversations in its own folder.
- **Terms:** Google allows wrapping `agy` in another interface or calling it as a subagent. It prohibits using it as a bare model backend for other programs, and sharing it between people ([terms](https://antigravity.google/terms) · [FAQ](https://antigravity.google/docs/faq/), checked 2026-12-23). Google doesn't say which side short tool-free calls, such as classification and summaries, fall on. If it becomes a problem, your Antigravity access could be suspended. This is also why the gateway and restricted endpoints refuse this model.
- On a **Mac**, the user account needs a login keychain; without one, `agy` isn't started. On **Windows** we've only tested with a stand-in for `agy`; we haven't tested the real `agy` on **Windows** or **Linux** yet.
- **Not confirmed yet:** completing a Google sign-in from a phone or another computer by pasting the code (we did confirm that the sign-in button and code box appear, and that a wrong code is rejected with a reason; signing in on the Mac that runs tiguclaw works all the way through), and whether extra charges are really blocked after your quota runs out when credits are turned off in `agy`.

### Before you use a subscription token

⚠️ **Using a token obtained from a subscription (Claude Pro/Max, ChatGPT Plus/Pro) inside a
third-party tool may not be permitted by that provider's terms.** Subscriptions are generally sold
for use in **that company's own client**; programmatic access is what the API keys (pay-as-you-go)
are for.

To be straight about it — we don't block this path. It works, and using your own account on your own
machine is common. But **the consequences land on the account holder**: if it leads to a limit,
suspension or termination, that's between you and the provider, not tiguclaw. We write it down so
nobody picks it without knowing.

**Especially, don't pair it with the LLM gateway.** Turning the gateway on
(`/v1/chat/completions`) lets your own apps use this pool as their backend. With a subscription token
behind it, **a personal subscription becomes an arbitrary app's API backend** — a different thing
from interactive personal use. Point the gateway's profile at **API-key providers** instead
(see [LLM gateway](gateway.en.md)).

If the terms are a concern, **Ollama (local, free)** and **API keys (pay-as-you-go)** are clear of it.

### Day to day

- **Control it from anywhere** — `onboard` runs `npm link` for you, so `tiguclaw status | restart | stop | start | update | logs | doctor | uninstall` work from any folder, like a real app. **`update` doubles as the repair command** — see [Updating](#updating). *(Inside the repo, `npm run daemon:*` works too.)*
- **If the installer downloaded a private Node for you**, a new terminal has no `tiguclaw` or `npm` command. Run this from the install folder instead (swap `daemon:update` for `daemon:status`, `doctor` and so on) — macOS/Linux: `PATH="$PWD/.node/bin:$PATH" npm run daemon:update` · Windows PowerShell: `$env:Path = "$PWD\.node;$env:Path"; npm.cmd run daemon:update`
- **Manage the service** (same commands on macOS / Linux / Windows): `npm run daemon:status | daemon:restart | daemon:stop | daemon:start | daemon:logs`.
- **Pause vs remove** — `daemon:stop` stops the process but keeps it registered (it still auto-starts at next login); `daemon:start` resumes it. `daemon:uninstall` removes the registration entirely.
- **Windows: stop or update fails with «Access is denied»** — the scheduled task was installed from an administrator terminal, so only administrators can change it. `tiguclaw repair` gives your account rights on that task and changes nothing else. If a normal terminal is refused, run it once from an administrator PowerShell; after that a normal terminal manages it.
- **Something off?** `npm run doctor` checks your keys, bot reachability, home, and service.

**Teaching it your rules.** Say *"from now on, always X"* and it writes that into `AGENT.md` in your
runtime home — its identity file, and the one place your standing instructions live. Anything there
is loaded on **every** turn, so it can't quietly fall out of scope. Facts you only need occasionally
(schedules, links, numbers) go to memory instead, and details about one project belong in that
project's own folder. The rule of thumb it follows: *does this need to be there every single turn?*
— if not, it moves the detail down and keeps a pointer.

A few notes:

- Your `.env` holds the bot token & LLM keys — **never commit or share it** (it's already gitignored).
- LLM usage is **billed to you** (your keys / subscription).
- Install with **`npm ci`** for a clean, reproducible setup — it installs exactly from `package-lock.json` and won't modify it. `npm install` works too but may tweak the lockfile locally; no need to commit those changes.
- `npm run daemon:install` registers the always-on service per OS:
  - **macOS** → launchd (auto-restart on crash, starts at login).
  - **Linux** → systemd **user** service (`Restart=always`). To run on boot without logging in: `loginctl enable-linger $USER`.
  - **Windows** → a scheduled task (**no admin needed**; starts at logon, runs hidden). If the daemon dies, a supervisor brings it back right away, and if the supervisor dies too the task restarts it within a minute. On machines where policy blocks scheduled tasks (some work PCs), it registers in the Startup folder instead — the supervisor still restarts a crashed daemon, but if the supervisor itself dies nothing restarts it until your next logon.
  - The management commands above are the same on all three.
- **Lifecycle always works, even if deps break** — install / uninstall / restart / stop / start / **update** run on plain Node (no build step, no `tsx`), so you can stop, remove, or **repair with `tiguclaw update`** even when `node_modules` is broken or missing.
- **If something is broken, `tiguclaw update` is the one command.** It stops the daemon, runs `npm ci`, rebuilds, and starts again — if the install or build fails, it tries to roll back and tells you the result (rolled back, or needs checking). ★Don't run `npm ci` yourself: while the daemon is running it holds the native module file (`EPERM`), so the install silently leaves you without it. That's how a working setup gets broken. Stopping first is exactly why `update` exists.

### Updating

Just **ask it** — "update yourself" (or send `/update`). It pulls the latest code, restarts, and pings you when it's back. Your memory, sessions, and settings carry over — updates only touch the code, never your data. If the new code won't install or build, it tries to roll back to the previous version. If the rollback doesn't complete (for example, reinstalling dependencies fails), it tells you which step it couldn't restore and how to recover (`tiguclaw update` in a terminal) — the daemon may fail to start in that state. If the new version is installed but doesn't come up after the restart, it does not switch back to the previous version automatically — check `tiguclaw logs` for the cause.

Prefer the terminal? Run **`tiguclaw update`** — it does the same thing (stop → pull → `npm ci` → rebuild → start, trying to roll back if the install or build fails), and it still works when the daemon won't even boot.

★Don't run `git pull` or `npm ci` by hand. Miss one step — especially `npm ci` without stopping first — and the native module won't install, leaving the daemon unable to start. `update` knows the order.

### Reinstalling & runtime mode

**Reinstall / repair** — just re-run `npm run onboard` (or `npm run daemon:install`); it overwrites the service registration in place. Handy after moving the repo folder or if the service ever gets into a bad state — it's safe and leaves your data untouched. On macOS it stops without changing the registration if it can't confirm that it belongs to this install, and shows how to continue.

**Runtime mode** — `npm run onboard` installs the **compiled build** by default: it compiles to `dist/` for you and runs `node dist/src/index.js` — fast startup, no on-the-fly transpile. Nothing extra to do.

If you'd rather run straight from **TypeScript source** — no build step, and updates apply the instant they're pulled (handy while developing) — install with `TIGUCLAW_RUNTIME=source`:

```bash
TIGUCLAW_RUNTIME=source npm run onboard
```

The mode is pinned when you install, so it never changes on its own — updates keep whichever mode you chose (a built install recompiles automatically, a few extra seconds per update). To switch later, set `TIGUCLAW_RUNTIME` and re-run the install.

### Running a second instance on the same machine

You can keep a test assistant next to your everyday one. As long as each instance has its own **repo
folder, home, ports, service name and bot**, restarting or updating (`/update`) one leaves the other
running. Use `onboard` for the first install only and follow the steps below for the second —
`onboard` and `npm run daemon:install` don't take a home, so they target the first instance's service registration.
macOS stops there without changing it; Linux and Windows have no such check.

1. **Clone and build a separate copy.** If two instances share a folder, updating one changes the other's code.
   ```bash
   git clone https://github.com/tigu77/tiguclaw.git tiguclaw-test
   cd tiguclaw-test
   npm ci
   npm run build:prod
   ```
2. **Create a `.env` in the new home.** Any folder other than the existing home works (e.g. `~/.tiguclaw-test`).
   ```bash
   # ~/.tiguclaw-test/.env
   HTTP_BRIDGE_PORT=17021   # default 17011 — pick another
   DASHBOARD_PORT=17020     # default 17010 — pick another
   TIGUCLAW_SERVICE_LABEL=com.tiguclaw.test
   # plus your LLM keys, and a bot token if you use Telegram
   ```
   - Create a **separate** Telegram bot for each instance. If two instances share a token, one of them stops receiving messages.
   - Sign in separately for each instance — from the new repo folder:
     `TIGUCLAW_HOME=~/.tiguclaw-test node bin/tiguclaw.mjs codex-auth` (or `claude-auth`).
     Don't copy the Codex tokens from the first home's `.env`: if two instances share one, a refresh on one side can sign the other out.
3. **Register the service** — from the new repo folder:
   ```bash
   node bin/daemon.mjs install --home ~/.tiguclaw-test
   ```

Manage it from that folder, always with `--home`:
```bash
node bin/daemon.mjs restart --home ~/.tiguclaw-test     # same for status, stop, start, update, logs, uninstall
```
★Leave out `--home` and the command targets the first instance — so does `npm run daemon:*`. The global `tiguclaw`
command belongs to the first instance (it runs the first repo's code).

On Windows PowerShell, write the home as `"$HOME\.tiguclaw-test"`, and sign in like this:
```powershell
$env:TIGUCLAW_HOME = "$HOME\.tiguclaw-test"; try { node bin/tiguclaw.mjs codex-auth } finally { Remove-Item Env:TIGUCLAW_HOME }
```

### Uninstall

The steps below are for the first instance. To remove only a [second instance](#running-a-second-instance-on-the-same-machine),
run `node bin/daemon.mjs uninstall --home <its home>` from its repo folder, then delete that home and the repo folder.

1. **Stop & remove the service** — `npm run daemon:uninstall` (works on macOS launchd / Linux systemd user / Windows scheduled task).
2. **Delete your data** — ⚠️ irreversible (sessions, memory, DB, agents, skills): `rm -rf ~/.tiguclaw` (or whatever `TIGUCLAW_HOME` points to).
3. **Remove the global command** (only if you ran `npm link`) — `npm rm -g tiguclaw`.
4. **Delete the project folder** — `rm -rf tiguclaw`.
5. *(Optional)* Revoke externals — delete the bot in **@BotFather** (`/deletebot`), revoke API keys in their consoles, and `ollama rm <model>` for any local models you pulled.
