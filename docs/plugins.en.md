# Writing a plugin

> 한국어: [plugins.md](plugins.ko.md)

tiguclaw grows through plugins. You should be able to build **one widget and one tool** from
this page alone — if you can't, that's a documentation bug. Please open an issue.

---

## 0. Read this first — there is no sandbox

Plugins run **in the same process** as the daemon. They can read files, reach the network, and
import core modules. The permission block (`needs`) below is a **declaration, not a fence** —
you can work around it.

Two things follow:

- **Installing is a trust decision.** Don't install a plugin when you don't know who wrote it.
- **Authors carry responsibility too.** What you ask for and what you send out is your call.
  tiguclaw only blocks things that *hurt the user or the daemon*.

---

## 1. Thirty seconds: one widget

A plugin is a folder. Create `<home>/plugins/hello/` (home is usually `~/.tiguclaw`).

**`package.json`**

```json
{
  "name": "hello",
  "version": "0.1.0",
  "description": "A widget that says hi",
  "author": "Your Name",
  "license": "MIT",
  "type": "module",
  "tiguclaw": {
    "schemaVersion": 1,
    "kind": "service",
    "name": "hello",
    "entry": "index.js",
    "needs": { "ui": ["chat-widget"] }
  }
}
```

**`index.js`** — the default export is a **class**.

```js
export default class Hello {
  // A data route: how a widget gets a value without going through the model.
  getDataRoutes() {
    return {
      greeting: {
        ttlMs: 60_000,                       // no refetch inside this window
        handler: async (query) => ({ text: `Hello, ${query.who ?? "world"}!` }),
      },
    };
  }
}
```

**`web/widget.js`** — the part that runs in the browser.

```js
window.tiguWidgets.register("hello/card", {
  mount(root, data, ctx) {
    const p = document.createElement("p");
    p.textContent = data?.text ?? "…";
    root.appendChild(p);
    // Register cleanup here — it runs when the card leaves the screen.
    ctx.onDispose(() => { /* clearInterval, etc. */ });
  },
});
```

> ★**The return value of `mount` is ignored.** Register cleanup with `ctx.onDispose(fn)` (or
> export an `unmount(root)` alongside `mount`). `return () => {}` is silently dropped.

Restart the daemon and the log shows:

```
registered data routes from plugin: hello (greeting)
```

Then the value is at `/api/plugin-data/hello/greeting?who=you`.

> **To put the widget in the widget panel, just ask** — *"put the hello card at the top of the widget panel."*
> The widget panel opens from the 🧩 button at the top right, on any screen. You can also drag the handle above a widget to reorder.

---

## 2. The manifest — the `tiguclaw` block in `package.json`

| Key | Meaning |
|---|---|
| `schemaVersion` | `1` for now |
| `name` | Plugin name. Keep it the same as the folder. **Lowercase letters, digits and hyphens only**, starting with a letter or digit (64 chars max) — `my-widget` works, `My-Widget` **does not**. ★**Names that ship with the app are reserved** — see below |
| `entry` | Path relative to the folder. **Default export must be a class** |
| `kind` | See below. A string or an array |
| `needs` | What you're asking for (§4) |
| `settings` | What you ask the person (§5) |
| `widgets` | Widgets that can go in the widget panel (§5-1) |

> ★**Break the name rule and your plugin quietly doesn't exist.** The screen only says *"No
> usable plugin found"*; the real reason is in **the log**. If it doesn't show up, check the
> name first.

`description`, `author`, `homepage` and `license` are read from the **standard npm fields** — we
didn't invent new keys. They show up in the plugin list, and **`author` matters most**: with no
sandbox, "who wrote this" is the only thing a person can judge at install time.

### `kind` — what you stand as

| kind | Implement | When |
|---|---|---|
| `service` | (nothing) | Tools, widgets, data only. **Most plugins** — providing them is enough |
| `trigger` | `startTrigger()` | You need to wake up on your own |
| `observer` | `startObserver()` | You watch what goes by |
| `channel` | `startChannel()`, `name` | You add a new conversation channel |
| `provider` | `provider:{id,entry}` in the manifest + that entry exports a module | You contribute a **dashboard module card** |

> ★**`provider` is not an "LLM provider".** The name reads that way, but this kind
> contributes a dashboard *module* card (summary, tables, actions, events). It is **not the
> place to plug in a new model.** To run the assistant on another agent program, provide an
> executor (§4-1); an OpenAI-compatible server needs no plugin, [just settings](setup.en.md).
>
> How: put `"kind": ["provider"]` and `"provider": { "id": "plugin.<name>", "entry":
> "./src/provider.ts" }` in the manifest, then export one of three from that entry —
> `collectProvider()` returning the module, or `provider`/`default` as `{ id, load }`.

Whatever the kind, these are called **if present** (duck typing):

- `start()` — once, right after load
- `stop()` — once, on disable, removal or reinstall, and when the daemon shuts down (only for
  plugins that have a start hook such as `start()` or `start<Kind>()`). **Clean up timers and subscriptions here.** `stop()` is
  the only cleanup hook the core calls — it never calls `dispose()`. It can be called even after
  your start failed partway, so don't throw if some timers or subscriptions were never created
- `getMcpServer()` — tools for the model (§3)
- `getDataRoutes()` — values for widgets (§6)
- `getExecutor(host)` — an executor that runs the assistant (§4-1)

---

## 3. Tools — what the model calls

**You import nothing.** Declare them as plain data.

```js
export default class Hello {
  getTools() {
    return [
      {
        name: "say_hello",                  // lowercase, digits, underscore
        description: "Greets someone",      // ★the model picks by this. Always write it
        parameters: {
          who: { type: "string", description: "who to greet" },
        },
        handler: async ({ who }, host) => `Hello, ${who}!`,
      },
    ];
  }
}
```

- Parameter types are `string`, `number`, `boolean`. `enum: [...]` narrows a string, and
  `required: false` lets the model omit it.
- **Return a string and that's the answer.** For an error, return `{ text, isError: true }`.
- **Throwing won't break the conversation** — only that call comes back as an error.
- A typo in a declaration drops **only that tool**, with the reason in the log.

Tools appear the same across **every backend** (Claude, Codex, OpenAI) — and in every kind of
turn: your own chat, a scheduled run, a subagent.

> ★**Why not the SDK?** A plugin installed in your home has no `node_modules`, so
> `import ... from "@anthropic-ai/claude-agent-sdk"` **dies at load time.** You can run
> `npm i` in the plugin folder, but that measured **247 MB** — too much to declare one tool.
> If you already use the SDK, `getMcpServer()` still works; the two are siblings.

---

## 4. `needs` — what you're asking for

```json
"needs": {
  "network": ["api.example.com"],
  "ui": ["chat-widget"],
  "outbound": true,
  "llm": true,
  "auth": ["claude-subscription"],
  "executor": true
}
```

| Key | Meaning |
|---|---|
| `network` | Hosts `host.fetch` may reach (https, exact match) |
| `ui` | Where you attach — `["chat-widget"]` for now |
| `outbound` | You may speak on your own via `host.say()` |
| `llm` | You may call the model via `host.ask()` — **that model gets no tools** |
| `auth` | You may **enable subscription auth on this install** via `host.registerAuthProvider()` — only the ids you list |
| `executor` | You may **run the assistant's turns on another program** via `getExecutor()` — the conversation goes to that program (§4-1) |

An unknown key is logged and ignored — the plugin still loads.

We only ask you to declare things that **cost the user something**: a message arriving on their
phone, money spent, tools holding power. Passive things — subscribing to events, for instance —
need no declaration.

And remember §0: this is **not a security boundary**. The value of declaring is that the person
installing can *see* what you're asking for.

---

### 4-1. Executors — run the assistant on another agent program

Declare `needs.executor` and provide `getExecutor(host)`, and your plugin becomes an adapter named
`plugin:<plugin name>`. It is called only when the user lists that adapter under `models.providers` in
`settings.json` and picks it in a profile.

```json
{ "models": { "providers": { "my": { "adapter": "plugin:my-executor" } } } }
```

Your job is to open the other program, send one request, and close it. The core handles history,
summaries, tools, hooks, fallback and cancellation.

```js
getExecutor(host) {
  return {
    native: ["files", "search"],                             // what the other side does itself; the core supplies the rest over MCP
    limits: { promptBytes: 180_000, systemBytes: 160_000 },  // the core won't send more than this
    async open({ model, reasoning, cwd, system, tools, signal, io }) {
      // start and check only; don't send the user's request yet
      return { ok: true, session: { send, steer, close } };
    },
  };
}
```

- **If `open` fails, the core moves on to another model. If something fails after `send`, it doesn't** —
  a request that has already been handed over must not run twice. So do every install, sign-in and
  settings check in `open`.
- When the other side wants to use a tool, ask `io.approve()`. Letting it run first skips the user's
  hooks and permissions.
- `close()` must end child processes too, and may be called more than once.
- If the other side won't wait long for our tool calls, set `limits.toolCallMs` a little below its limit. For a call that
  takes longer, the core answers «still running» and the assistant collects the result with `await_tool_result`.
- If the other side doesn't tell its model which MCP tools exist, put `tools.list` (name, description, arguments) in the
  instructions. Otherwise the model can't call them.
- A failure's `hint` is shown to the user as is. Don't put the other side's text there; put it in
  `detail`, which only goes to the log.
- Leave out usage you didn't receive. Don't fill it with 0.
- The badge on conversation cards shows your plugin's name. To show something else, add
  `"badge": { "name": "My Agent", "color": "#7c3aed" }` to the manifest. Both are optional: the name can be up to 24
  characters (no backslashes), the color must be `#rrggbb`, and the text color is picked for you. Values the user puts in
  the home `theme.css` (`--badge-plugin-my-executor-name`, `--badge-plugin-my-executor-color`) win, item by item.

The full contract is in `src/core/llm-runtime/executor-registry.ts`, and the bundled `plugins/antigravity`
is a working example. This contract may still change.

---

## 5. `settings` — what you ask the person

```json
"settings": [
  { "key": "units", "type": "enum", "values": ["metric", "imperial"], "default": "metric" },
  { "key": "apiKey", "type": "secret" }
]
```

Types: `string`, `number`, `boolean`, `enum`, `secret`, `color`.

A `color` value is a single `#rrggbb`. The screen shows a swatch of the current color; clicking it opens a color picker. A picked color is
saved with the Save button and dropped with Cancel (color events from the picker alone never save). A `default` (`#rrggbb`) is required, and `env` isn't allowed (it's a settings-file field). If the plugin's locale has a `settings.<key>.preview`
string, a button with that text in white bold shows the color live while picking (it's only a picture on the page — nothing is saved
or run). When you turn a setting that used to store other values (say, `enum` names) into `color`, `"aliases": { "old": "#rrggbb" }`
keeps old stored values reading as that color — new saves accept `#rrggbb` only.

Rows in the settings screen are generated **from this declaration**. You don't write UI code.

★**`secret` values are never stored in a file.** They're read from the home `.env`, and the
screen only shows **whether one is set**. If it isn't set, the key is simply absent (not an
empty string). People can **enter or replace** the value on the settings screen; it goes to the
home `.env` and never comes back to the screen. If your plugin reads it at startup, a restart is
needed to apply it, and the screen says so.

The name is `TIGUCLAW_PLUGIN_<name>_<key>`, uppercased, with `-` replaced by `_`:

```
hello       / apiKey   →  TIGUCLAW_PLUGIN_HELLO_APIKEY
my-plugin   / api-key  →  TIGUCLAW_PLUGIN_MY_PLUGIN_API_KEY
```

A field with `env` (its value lives in that home `.env` variable) is **read-only by default** — some values, like ports,
keep the dashboard from starting if they're wrong. Add `"editable": true` to let people change it on the screen. A plugin
you installed yourself can only write keys in its own namespace (`TIGUCLAW_PLUGIN_…`), and values can't contain quotes,
`#` or backslashes.

**You can offer candidate values** — put the name of one of your data routes (§6) in `suggest`,
and the settings screen draws a «Find» button next to that field. The route returns
`{ "items": [{ "value": "…", "label": "…" }], "note": "…" }`, and nothing is saved until the
person **picks** one (it's never filled in automatically). `note` is a key for the text shown
when there are no candidates — your catalog's `suggest.note.<note>`. The button label is
`suggest.<key>` (falls back to «Find»).

```json
{ "key": "ownerId", "type": "string", "suggest": "owner-candidates" }
```

---


## 5-1. `widgets` — what can go in the widget panel

```json
"widgets": [
  { "id": "live", "size": "wide", "default": true, "labelKey": "widget.live" }
]
```

The widget itself is registered by `web/widget.js` via
`tiguWidgets.register("<plugin>/<id>")`. **What you declare here is the list.** Registration
happens in the browser, so without this declaration the daemon has no way to know which
widgets a plugin has — which means no switch on the Plugins screen, and an assistant that
cannot act on "put that in the widget panel" because it does not know the name.

| Key | Meaning |
|---|---|
| `id` | Must match the second half of `register("<plugin>/<id>")`. Lowercase, digits, hyphens |
| `size` | `small` (default) or `wide`. A size class, not coordinates (the widget panel is one column, so for now both take the full panel width). To adapt to the width, use CSS `@container` — the widget box is the container |
| `default` | If true, the widget goes in the widget panel as soon as the plugin is there (see below) |
| `labelKey` | Name shown next to the switch. A key in the plugin's own catalog (§7) |
| `slot` | Where the widget appears. Omit it for `panel` (the widget panel on the right); `composer` is **right above the message box** (see below) |

> ★**Keep `slot: "composer"` widgets short.** The whole row above the message box is capped at 120px
> (less on short screens) and scrolls inside when it overflows. `small` widgets sit side by side; a `wide` one
> takes a full row. Collapsing the input info hides the row too, but subscriptions stay alive. Turning it on or off,
> the menu, and cleanup (`ctx.onDispose`) work the same as for panel widgets. A widget lives in one place only —
> declare two widgets if you want both.

> ★**`default` only applies to plugins that ship with the app.** A plugin the user installed
> is not placed automatically even if it declares true — the widget panel belongs to the user.
> The switch on the Plugins screen turns it on just the same.

> ★**Do not use `default` for a widget that needs configuration.** A weather widget needs a
> place; placed empty, all the user sees is a "configure me" card.

**It is placed once.** If the user turns the switch off, it is not placed again. Order and
size are changed by asking the assistant ("move weather to the top") — the switch only
shows and hides.


## 6. Data routes — how widgets get values

```js
getDataRoutes() {
  return {
    forecast: {
      ttlMs: 10 * 60_000,
      handler: async (query, host) => {
        const r = await host.fetch(`https://api.example.com/f?q=${query.place}`);
        return await r.json();
      },
    },
  };
}
```

- Served at `GET /api/plugin-data/<plugin>/<route>?...`
- **Inside the TTL the cache answers** — no matter how many tabs, one call goes out. Concurrent
  calls are joined.
- **Failures are never cached** — a refresh retries.
- **You can return bytes**: `{ contentType: "image/png", body: Uint8Array }` (map tiles and the
  like). The cap is 2 MB.

---

## 6-1. Project menu — adding items to every project's 📁 menu

Put `scope: projects` in `commands/<name>.md` and the command shows up as a shared item in the menu of **every project linked to a
conversation** (dashboard 📁 chip · Telegram `/project`), running against that project. A project's own command or a user home command
with the same name wins.

| Kind | Front matter | When pressed |
|---|---|---|
| Prompt | `scope: projects` + body | The body goes to the assistant, prefixed with a `[Project name — path · provided by 🧩 plugin]` line |
| Runnable | `scope: projects` + `run: <one shell line>` | Runs in that project's folder. **Each command asks for approval once**; the approval covers every linked project and any arguments. It asks again if the run line changes (changes inside a script that line calls are not tracked) |
| Handler | `scope: projects` + `handler: <name>` (no body, not with `run`) | Your plugin code's handler runs |

**`confirm: true` asks every time, approval or not** — use it for things that are hard to undo (deploy, delete, sending out). Handlers too.

### Confirmation wording and choices — from the command file alone

The wording of the confirmation card goes in the same header, alongside `confirm: true`. Home commands work the same way; for
a command inside a project (`<project>/.tiguclaw/commands/`), just leave out the `scope: projects` line.

```
---
scope: projects
run: npm run build:aab
confirm: true
confirm-message: Build the AAB for the store?
accept-label: Start build
cancel-label: Not now
cancel-message: Build cancelled.
---
```

Whatever the wording, the card always shows the line that will actually run, the project, the source, and which button runs it. **On a plugin approval card you can only change `cancel-message`.**

Add `options` and the command shows choices, then does only the one that's picked:

```
---
scope: projects
message: What should I build?
options: [{"label":"Android","command":"build-aab"},{"label":"iOS","run":"npm run build:ios"},{"label":"What changed","prompt":"Summarize what changed since the last build"},{"label":"Cancel","cancel":true}]
cancel-message: OK, no build.
---
```

| Choice | When picked |
|---|---|
| `run` | Runs one shell line, just like a runnable command — in a plugin, **each choice** is approved once the first time; with `confirm: true` it asks every time |
| `command` | Calls an existing command in that project (another command with choices works too). That command's own confirmation and approval still apply. No arguments or built-in commands such as `/status` |
| `prompt` | Sends that text to the assistant |
| `cancel: true` | Ends it |

- `options` is **JSON on a single line**: 1–20 choices, each with exactly one action. If a shell line has a lot of quotes, it's easier to keep it in its own command file and point to it with `command`.
- `confirm: true` covers every `run` choice in the file. `prompt` choices are sent without asking, and `command` choices follow that command's own settings. Using it with no `run` choice is a wrong definition.
- Arguments typed after the command are passed on to the chosen command; in `run` and `prompt` they arrive as `$ARGUMENTS`.
- If a command file changes after the card appears, the old buttons run nothing and you're asked again.
- **If the definition is wrong** (an unreadable `confirm`, broken `options`, confirmation wording without `confirm`, and so on) the command is left out of menus, and calling it just tells you why. A different command with the same name doesn't run in its place. The one exception: if you call it as `/name` and a project linked to the conversation has a valid command with the same name, that one is used, or you're asked to choose.

### Handlers

Handlers come from the instance method `getCommandHandlers()`:

```js
getCommandHandlers() {
  return {
    show_board: async ({ project, args }, host) => {
      await host.postCard({ text: `${project.name} board`, widget: "board", data: { path: project.path } });
      return "Opened the board";
    },
  };
}
```

- `project` is the project **the core looked up again from that conversation's links** — never a path the user typed.
- The returned text is the reply (same shape as a tool handler). For a screen, attach a widget card with `host.postCard` — Telegram gets
  the `text` (needs `needs.ui: ["chat-widget"]`).
- Handler names are lowercase letters, digits and underscores. A handler only runs **when that folder's code is loaded in this daemon** —
  if the plugin is off or failed to load, the reply says it isn't handling the command right now.
- The same command in the same project doesn't run twice at once, and `/stop` stops it (after that, `postCard`, `say` and the return text are not sent).

---

## 6-2. Hooks — hooks that come with a plugin

Put `hooks/hooks.json` in a plugin folder and its hooks run while the plugin is enabled. The format is the same as Claude Code plugins
(`{ "hooks": { "<event>": [ { "matcher": "...", "hooks": [ { "type": "command", "command": "...", "timeout": 30 } ] } ] } }`).
How a hook behaves (input JSON, blocking with exit code 2, stdout as context) is the same as in the [hooks guide](hooks.en.md).

- **Installing and enabling is the trust.** No separate approval is asked — they run every turn, including turns with no one present (schedules, watches, workers).
- **Order is home → project → plugin.** If your own hook blocks first, plugin hooks don't run. Exit code 2 from a plugin hook blocks too.
- Output from a plugin hook is prefixed with a `[🧩 <name> hook]` line, so it isn't read as your text or the assistant's.
- `${CLAUDE_PLUGIN_ROOT}` (the plugin folder), `${CLAUDE_PLUGIN_DATA}` (the same folder as your code's `dataDir`) and `${CLAUDE_PROJECT_DIR}`
  (that call's working folder) are replaced literally in `command`, and the same values are passed as environment variables. Quote them
  yourself. The working folder is that call's working folder, not the plugin folder.
  - ★`CLAUDE_PLUGIN_DATA` is not created for you, and for a home plugin it is usually the plugin folder itself (unlike Claude Code's separate data folder).
- The file is read **on every call** — disabling, removing or editing takes effect from the next call.
- What doesn't run: entries whose `type` isn't `command` · the exec form with `args` · events tiguclaw doesn't emit (`SessionStart` etc.) ·
  invalid entries (no `command`, invalid `timeout`). If the manifest name doesn't fit the rule (lowercase letters, digits, hyphens), or an
  earlier folder has the same name, the file isn't read. The inventory shows why.
- See which plugin hooks are running in the Plugin hooks line of `/status`, in `/plugins`, and in the dashboard inventory.
- ★A plugin folder without code can't be turned off from the screen. To stop it, delete the folder or add its name to `modules.disabled` in your home `settings.json`.

## 6-3. Skills — procedures that come with a plugin

Put `skills/<skill name>/SKILL.md` in a plugin folder and the assistant uses that skill while the plugin is enabled. The `SKILL.md` format is
the same as a home skill (front matter `name` and `description`, the body is the procedure). Both the plugin folder that ships with the app and
the `plugins/` folder in your home are read.
★To ship several skills, put each in its own subfolder — if a valid `skills/SKILL.md` sits directly in `skills/`, only that one is read and the
subfolders are not.

- **Found without knowing the name.** The assistant finds it with `find_skills` (search by words) and opens the body with `invoke_skill`.
  `find_capabilities` also lists it under that plugin's entry, marked `[스킬]` (skills) (loaded plugins only).
- **Skills of a disabled plugin are not visible** (search, the always-on list and opening by name alike).
- In the front matter, `reach: main` shows it only in the main conversation's list and search (a sub-agent can still open it by name), and
  `disable-model-invocation: true` keeps it out of search so it is used only when opened by name (same as home skills).
- **When names collide, one survives in this order: project skill > home skill > plugin skill > the app's built-in skill.** Between plugin
  skills with the same name, the first one found wins (plugins shipped with the app, then home plugins). When a plugin skill hides a built-in
  skill, one line goes to the daemon log.
- ★Skills in a plugin folder that is enabled but failed to load, or was not loaded, can currently still show in `find_skills` (not in
  `find_capabilities`). Cleaning this up is a follow-up.

---

## 7. `host` — everything a plugin can touch

Handed to `getDataRoutes` handlers and tool implementations.

| | |
|---|---|
| `host.fetch(url, init)` | Outbound. Only hosts listed in `needs.network` — redirects get the same check before they're followed, and an undeclared target is an error. Redirects within the declaration are followed up to 5 times (pass `redirect: "manual"` or `"error"` to not follow them) |
| `host.settings` | Only *your* settings (§5). Not other plugins', not core's |
| `host.dataDir` | Your storage (`<home>/plugins/<name>`) |
| `host.locale` | The language in use (the one set in settings, else this computer's, else English) — for passing to external APIs |
| `host.log(msg)` | Logging, automatically prefixed |
| `host.postCard({text, widget, data})` | Attach a card to **the reply in progress** |
| `host.on(type, fn)` | Subscribe to core events. Trailing `.` means prefix (`"worker."`) |
| `host.say({channel, target, text})` | Speak **on your own** (`needs.outbound`) |
| `host.ask({prompt, scope, profile})` | Ask the model (`needs.llm`) — optionally with one of the user's profiles |
| `host.registerAuthProvider(p)` | Turn on subscription auth (`needs.auth`). Call it from `startService(bus, host)` at boot. On success it returns `release()`; call it in `stop()` to undo the registration. If connecting takes several steps (install, sign in, add a model), fill in `p.setup` and the Plugins screen draws the buttons, progress and code field (contract: `src/core/llm-runtime/auth-registry.ts`) |
| `host.connectModel({name, model, description})` · `connectedModel()` · `disconnectModel()` | Add your executor to the model list, look it up, remove it (`needs.executor`). Names and the default model the user has set are left alone |

★**`say` and `ask` report failure only in their return value** — nothing is logged. Always
check it:

```js
const r = await host.say({ channel: "telegram", target: null, text: "done" });
if (!r.ok) host.log(`not sent: ${r.error}`);   // this is where a missing needs.outbound lands

const a = await host.ask({ prompt: "summarise in one line" });
if (a.ok) host.log(a.text);                     // ★using `a` directly prints [object Object]
```

`postCard` and `say` differ. The first attaches to a reply in progress, so it only works
**during a turn**; the second speaks first, and works any time.

`ask` is deliberately narrow — you can't pick a model or provider. The user's profile settings
decide that, so your plugin keeps working whichever backend they switch to. The conversation
key isn't a parameter either; it's derived as `plugin:<name>:<scope>`, so you can't reach someone
else's conversation.

**Running on a particular profile.** Pass `profile` with the name of a profile that can be selected
in the model settings — one the user defined, or the built-in `default` while the user hasn't
defined any. The call then runs only on **that profile's own pool** (if a candidate in
the pool fails, the next candidate in the same pool is tried; it never moves on to the profile's
`.fallback` or to the default profile). Leave it out and the default pool is used, as before.

- The user owns what a profile *is*; **your plugin chooses which name to pass.** If the user should
  choose, declare a setting for it and pass that value:
  `host.ask({ prompt, profile: host.settings.profile })`.
- A name that can't be selected — a typo, a deleted profile, a `provider:model` string, a tier
  name that isn't one of the selectable profiles, or a profile whose models can't run here — is refused **without calling any model**:
  `{ ok: false, reason: "profile" }`. It never silently falls back to another model.

**What comes back.** On success: `{ ok: true, text, model?, usage? }` — `model` is the model used
for the answer and `usage` is exactly what the backend reported (missing when it reported
nothing; never filled with zeros). On failure: `{ ok: false, error, reason }`, where `reason` is
one of `"llm-not-declared"`, `"profile"`, `"timeout"`, `"cancelled"`, `"model"`. Branch on
`reason`, not on the wording of `error`.

**Limits.**

- Every `ask` has a time limit (5 minutes) and stops when the conversation that called your tool
  is cancelled (`/stop`, a cancelled background job).
- The model gets **no tools**. Do the fetching, reading and post-processing in your plugin code
  (`host.fetch` etc.) and use `ask` for the judgement or synthesis in between. Web pages and API
  responses are untrusted data — mark them as such in the prompt.
- The same `scope` continues the earlier `ask` history. For independent calls, use a different
  `scope`.
- If the calling model gives up on your tool call (tool time limits), an `ask` already running
  can keep going until its own time limit, and your handler can still start new ones. There is
  no cap on the number or total cost of `ask` calls in one tool call — avoid calling `ask`
  repeatedly in one tool call, and don't put it after long work.

**Want to do something periodically?** Just use `setInterval`. Nothing stops you — clean it up
in `stop()`.

---

## 8. The browser side — `window.tiguWidgets`

```js
window.tiguWidgets.register("<plugin>/<widget>", {
  mount(root, data, ctx) {
    // ... draw inside root
    ctx.onDispose(() => { /* stop timers and subscriptions */ });
  },
  // optional — if you'd rather tear down yourself
  unmount(root) {},
});
```

★**Cleanup only happens via `ctx.onDispose` or `unmount`.** A function returned from `mount`
is not used.

What `ctx` gives you:

- `ctx.t("key")` — translation. Don't send sentences from the server. Put
  `web/locales/en.json` and `ko.json` next to your widget and they follow the user's language.
- `ctx.resource(name, fetchSnapshot)` — live values. Ordering, reconnects and snapshots are not
  your problem: `.subscribe(fn)` hands you values.
- `ctx.onDispose(fn)` — cleanup to run when the card goes away.
- `ctx.locale` — the viewer's language.
- `ctx.providerUsage(root, "<provider>", title)` — a subscription limit card. If your plugin gives `getUsage` to
  `registerAuthProvider`, it shows used, left, reset time and a refresh button with the same values as the plugin
  details. The core handles requests and cleanup.

Files under `web/` are served at `/plugin-asset/<plugin>/<path>`. Link your CSS from there.

**Don't hard-code colours.** Use the theme tokens (`var(--fg)` and friends) and your widget
follows the user's theme.

### 8-1. Example — showing a core value your own way

Resources from the core come through the same door. `session-context` is the measurement from the last completed
request in **the conversation being viewed** — the value is `null` (not known yet) or `{ threadKey, context }`, and a
`null` `context` means not measured. Fields of `context`: `provider`, `adapter`, `model`, `measuredAt`, `inputTokens`
(`null` when not reported), `modelMaxTokens`, `effectiveWindowTokens`, `compaction` (`"sdk"`, `"history"` or `null`),
`compactionTriggerChars` (when a history summary kicks in — characters, not tokens), `keepPercent`, `basis` (`"effective"`, `"modelMax"` or `null`) and `basisTokens`. The core picks the denominator
(`basis`) — don't pick another one in your widget, and don't estimate tokens from character counts. Which conversation a
value belongs to, late responses, and invalidation after a summary or reset are already handled by the core. The
built-in «Current session context» widget shows a percentage; the example below shows the same value as **what's left
and a bar**. Put four files in `<home>/plugins/ctx-bar/`.

`package.json` — `"tiguclaw": { "schemaVersion": 1, "kind": "service", "name": "ctx-bar", "entry": "index.js",
"needs": { "ui": ["chat-widget"] }, "widgets": [{ "id": "bar", "labelKey": "widget.bar" }] }`.
`index.js` — `export default class CtxBar { async startService() {} }` (no server work, but a `service` still gets its start hook). `web/locales/en.json` —
`{ "widget.bar": "Context left", "loading": "Loading…", "unmeasured": "Not measured", "left": "{n} tokens left" }`.

```js
// ctx-bar/web/widget.js
window.tiguWidgets.register("ctx-bar/bar", {
  mount(root, _data, ctx) {
    const label = document.createElement("div");
    const bar = document.createElement("progress");
    bar.max = 100;
    root.append(label, bar);
    ctx.resource("session-context").subscribe((v) => {
      const c = v && v.context;
      // No denominator (not measured, or window unknown) — don't claim what's left.
      if (!c || c.inputTokens === null || c.basisTokens === null) {
        label.textContent = ctx.t(v ? "unmeasured" : "loading");
        bar.hidden = true;
        return;
      }
      const left = Math.max(0, c.basisTokens - c.inputTokens);
      label.textContent = ctx.t("left", { n: left.toLocaleString(ctx.locale) });
      bar.hidden = false;
      bar.value = Math.min(100, Math.round((c.inputTokens / c.basisTokens) * 100));
    });
  },
});
```

Turn it on with its switch on the Plugins screen (plugins you install are not placed automatically — §5-1).

---

## 9. Writing it in TypeScript

**Just write it.** Compile, and point `entry` at the output — there is nothing to import from us.

★**We don't ship a types package.** The contract is **this document**. What's written here
(`getTools`, `getDataRoutes`, `host.*`, `window.tiguWidgets`) **won't break.** Anything else is
outside the promise.

A types package would bring versioning, sync and deprecations along with it — more debt for us
than value for you. If that changes, we'll build it then.

JSDoc is plenty for editor help:

```js
/** @param {{ text: string }} args @param {import("./types").PluginHost} host */
handler: async (args, host) => `hi, ${args.text}`,
```

---

## 10. Shipping

All three work. The loader only wants a **manifest and an importable entry point**.

| Form | How |
|---|---|
| Source folder | Drop it in `<home>/plugins/<name>/` |
| Bundled `.js` | Point `entry` at the bundle. No need to ship source |
| npm | `npm pack`, unpack into the home, then **rename the folder to the plugin name** (★) |

★**The folder name must be the plugin name.** An `npm pack` tarball has `package/` at its
root, so unpacking as-is gives you `<home>/plugins/package/`. The plugin loads and its tools and
data routes work — but **widget assets 404 and `host.dataDir` points at a folder that doesn't
exist**. Half of it works, silently. Rename the folder after unpacking.

Bundling and npm also mean you **don't have to publish your source**.

---

## 11. Things that don't work, and things to watch

- **A throwing handler won't kill the daemon** — that one request becomes a 502 and the reason
  is logged. But throwing from `start()` fails that plugin's load (others are unaffected).
- ★**You can't use the name of a plugin that ships with the app.** Currently reserved: `antigravity`, `claude-subscription-auth`,
  `cli-channel`, `codex-subscription-auth`, `computer-use`, `dashboard`, `file-watch`,
  `http-bridge`, `running-work`, `scheduler`, `session-context`, `telegram-channel`. What counts is the **`name` in your manifest**, not the folder — name
  the folder whatever you like. Installing under a reserved name is refused with *"a bundled
  plugin already has that name"*, and that holds even if the bundled one is switched off or
  failed to load. The name is reserved; it doesn't depend on whether it started up today.
- **Don't put keys in widget config.** Those values go to the browser and end up in backups —
  keep keys in a `secret` setting or in `.env`. Rejection goes **by name**: anything carrying a
  key word — `apiKey`, `authToken`, `passphrase`, `signingKey` — is blocked whatever the value is.
  ★Ordinary names like `chartKey` and `sortKey` are blocked too. They're grammatically identical
  to `apiKey` (modifier + `key`), so the name alone can't tell them apart, and a leak can't be
  undone — so blocking won. You get the reason when it's refused: rename it, or declare it as a
  `secret`.
- **Clean up when you're disabled.** Timers and subscriptions left running mean a disabled
  plugin keeps waking up.
- **Don't commit build output into `plugins/<name>/src/`** — if `index.ts` imports `./x.js` and
  that file exists, the stale one wins.

---

## 12. When you're stuck

If a plugin doesn't appear, start with the log — the `[plugin-loader]` line says why.

```
tiguclaw logs | grep plugin
```

Still stuck? [Open an issue](https://github.com/tigu77/tiguclaw/issues).
**"I followed the guide and it didn't work" is a valid bug report.**
