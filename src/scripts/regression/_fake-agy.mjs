/**
 * 가짜 `agy` — `antigravity-plugin` 회귀 전용. 실제 `agy` 1.6.2 에서 관측한 메시지 모양을 그대로 낸다(모델·네트워크 0).
 * 상대 대화는 실제처럼 프로세스가 끝나도 남는다(`$HOME/peer-<id>.json`) — `session/load` 가 되풀이해 준다.
 * 행동은 `$HOME/scenario.json`, 관측은 `$HOME/log.jsonl`(기동 인자·환경·받은 메시지).
 */
import { spawn } from "node:child_process";
import { appendFileSync, existsSync, fstatSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

const home = process.env.HOME;
const sc = JSON.parse(readFileSync(path.join(home, "scenario.json"), "utf8"));
const args = process.argv.slice(2);
const log = (o) => appendFileSync(path.join(home, "log.jsonl"), `${JSON.stringify(o)}\n`);
log({ spawn: args, pid: process.pid, cwd: process.cwd(), env: process.env });

/** SIGTERM 을 무시하는 손자. "inherit" 이면 우리 표준 출력까지 쥔다. */
const spawnGrandchild = (how) => {
  const c = spawn(process.execPath, ["-e", "process.on('SIGTERM',()=>{});setInterval(()=>{},1000)"], { stdio: how === "inherit" ? ["ignore", "inherit", "inherit"] : "ignore" });
  log({ grandchild: c.pid });
};

/**
 * 로그아웃 상태(실제 1.6.3, 2026-12-24 실측): `agy -p` 는 표준 입력이 /dev/null 이면 **스스로 구글 로그인 창(코드 화면)을 열고** 60초까지 기다린다.
 * 파이프면 창 없이 실패한다. `usage`·`models` 는 어느 쪽이든 실패하고, `acp` 는 `session/new` 에서 «Authentication required» 다.
 */
const signedOut = sc.stateful ? !existsSync(path.join(home, "signed-in")) : (sc.loginExit ?? 0) !== 0;
if (signedOut && ["-p", "--add-dir", "usage", "models"].includes(args[0])) {
  if (args.includes("-p") && fstatSync(0).isCharacterDevice()) {
    log({ browser: args.join(" ") });
    setTimeout(() => process.exit(1), 60_000);
  } else process.exitCode = 1;
} else if (args.includes("/hooks")) {
  // 실제 1.6.3: 실린 훅을 한 줄씩. 다른 자리의 훅(`sc.otherHooks`)도 함께 나온다.
  if (sc.hooksHang) setInterval(() => {}, 1000);
  else {
    const def = JSON.parse(readFileSync(path.join(args[args.indexOf("--add-dir") + 1], ".agents", "hooks.json"), "utf8"));
    const own = Object.entries(def).flatMap(([name, h]) => h.PreToolUse.flatMap((m) => m.hooks.map((x) => [name, "enabled", "PreToolUse", m.matcher, x.type, x.command].join("\t"))));
    process.stdout.write([...(sc.otherHooks ?? []), ...(sc.hooks ?? own)].map((l) => `${l}\n`).join(""));
    process.exitCode = sc.hooksExit ?? 0;
  }
} else if ((args[0] === "-p" && sc.configHang) || (args[0] === "usage" && sc.usageHang)) {
  process.on("SIGTERM", () => log({ term: true }));
  setInterval(() => {}, 1000);
} else if (args[0] === "-p") {
  if (sc.configGrandchild) spawnGrandchild("inherit");
  // 실제 1.6.6(2026-12-31 실측): 설정하지 않은 객체는 글자 `null`, 설정하지 않은 문자열은 빈 값이다. 1.6.5 까지는 둘 다 빈 값.
  const c = { gcp: "null", modelProvider: "", toolPermission: "strict", useG1Credits: "false", ...sc.config };
  for (const [k, v] of Object.entries(c)) if (v !== null) process.stdout.write(`${k}\t${v}\n`);
  process.exitCode = sc.configExit ?? 0;
  if (sc.configGrandchild) setTimeout(() => process.exit(), 50);
} else if (args[0] === "--version" && sc.versionHang) {
  setInterval(() => {}, 1000);
} else if (args[0] === "--version") {
  process.exitCode = sc.versionExit ?? 0;
  process.stdout.write(`${existsSync(path.join(home, "updated")) ? "1.6.3" : (sc.version ?? "1.6.2")}\n`);
} else if (args[0] === "update") {
  if (!sc.updateFails) writeFileSync(path.join(home, "updated"), "");
} else if (args[0] === "models") {
  process.stderr.write("Fetching available models...\n");
  process.stdout.write(sc.models ?? "claude-x\tClaude X\ngemini-4-neon-high\tGemini Neon (High)\ngemini-helium-low\tGemini Helium (Low)\n");
} else if (args[0] === "login" && args[1] !== "--status") {
  // 실제 1.6.3(2026-12-24 관측): 그냥 `login` 은 브라우저를 열고 localhost 로 돌아오는 주소를 찍고 저절로 끝난다 — 코드를 묻지 않는다.
  // `--no-browser` 는 코드 화면으로 가는 주소를 찍고 표준 입력을 기다린다(마지막 줄엔 줄바꿈이 없을 수 있다). 끊으면 표준 오류에 한 줄, 종료 코드 1.
  // 틀린 코드면 표준 오류에 아래 두 줄, 종료 코드 1(같은 날 관측). `asksAgain`(끝나지 않고 다시 묻기)은 본 적 없는 방어용이다.
  const signIn = () => { writeFileSync(path.join(home, "signed-in"), ""); process.exit(0); };
  const fail = (text) => { process.stderr.write(text); process.exitCode = 1; process.stdin.destroy(); clearTimeout(limit); };
  const limit = setTimeout(() => process.exit(1), 120_000); // 검사가 강제로 끊겨도 영영 남지 않게.
  const attempt = readFileSync(path.join(home, "log.jsonl"), "utf8").split("\n").filter((l) => /"spawn":\["login"(,"--no-browser")?\]/.test(l)).length;
  process.on("SIGTERM", () => fail("Error: login cancelled\n"));
  if (sc.loginGrandchild) spawnGrandchild("ignore");
  const address = (to) => sc.loginUrl === undefined ? `https://accounts.google.com/o/oauth2/auth?redirect_uri=${encodeURIComponent(to)}&state=SECRET-STATE-${attempt}` : sc.loginUrl;
  const print = (before, url, after) => {
    if (url === null) return;
    process.stdout.write(`${before}\n${url.slice(0, 30)}`);
    setTimeout(() => process.stdout.write(`${url.slice(30)}\n${after}`), 50);
  };
  const askCode = () => {
    print("Open this URL in a browser to sign in with Google:", address("https://antigravity.google/oauth-callback"), "Paste the authorization code (or full callback URL) and press Enter:");
    process.stdin.setEncoding("utf8").on("data", (d) => {
      log({ stdin: d });
      // 코드는 그것을 낸 시도의 것만 된다(PKCE).
      if (d === "good-code\n" || d === `good-code-${attempt}\n`) signIn();
      else if (sc.loginFlow === "asksAgain") process.stdout.write("Invalid code. Paste the code: ");
      else fail(sc.codeError ?? 'E1224 14:03:22.739785       1 unified_oauth.go:278] unifiedOAuth: token exchange failed\nError: token exchange failed: oauth2: "invalid_grant" "Malformed auth code."\n');
    });
  };
  if (sc.loginFlow === "fail") fail("");
  else if (args[1] === "--no-browser") askCode();
  else {
    log({ browser: "login" });
    print("Opening your browser to sign in with Google...\nIf the browser doesn't open automatically, visit:", address("http://localhost:43123/auth/callback"), "Waiting for sign-in to complete...\n");
    if (sc.loginFlow === "switches") setTimeout(askCode, 200);
    else if (sc.browserMs !== undefined) setTimeout(signIn, sc.browserMs);
  }
} else if (args[0] === "login" && sc.login === undefined && sc.stateful) {
  if (sc.statusMs) await new Promise((r) => setTimeout(r, sc.statusMs));
  const ok = existsSync(path.join(home, "signed-in"));
  process.stdout.write(ok ? "Signed in as someone@example.com (Google OAuth).\n" : "Not signed in.\n");
  process.exitCode = ok ? 0 : 1;
} else if (args[0] === "login") {
  if (sc.statusMs) await new Promise((r) => setTimeout(r, sc.statusMs));
  process.stdout.write(sc.login ?? "Signed in as someone@example.com (Google OAuth).\n");
  process.exitCode = sc.loginExit ?? 0;
} else if (args[0] === "usage") {
  if (sc.usageMs) await new Promise((r) => setTimeout(r, sc.usageMs));
  process.stdout.write(sc.usage ?? "");
  process.exitCode = sc.usageExit ?? 0;
} else {
  acp();
}

function acp() {
  if (sc.ignoreTerm) process.on("SIGTERM", () => log({ term: true }));
  if (sc.grandchild) spawnGrandchild(sc.grandchild);
  const send = (m) => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...m })}\n`);
  let peer = { id: "s0", talk: [], used: 0 };
  const peerFile = (id) => path.join(home, `peer-${id}.json`);
  const keep = () => writeFileSync(peerFile(peer.id), JSON.stringify(peer));
  const update = (u) => {
    if (u.sessionUpdate === "agent_message_chunk") peer.talk.push(["agent", u.content.text]);
    if (u.sessionUpdate === "tool_call") peer.talk.push(["tool", u]);
    keep();
    send({ method: "session/update", params: { sessionId: peer.id, update: u } });
  };
  const replay = (u) => send({ method: "session/update", params: { sessionId: peer.id, update: u } });
  const options = () => [
    { id: "model", currentValue: sc.effectiveModel ?? model, options: MODELS.map((value) => ({ value })) },
    ...(sc.noThought ? [] : [{ id: "thought_level", currentValue: sc.effectiveThought ?? thought, options: LEVELS.map((value) => ({ value })) }]),
  ];
  const MODELS = ["gemini-4-neon", "gemini-helium"];
  const LEVELS = ["low", "medium", "high"];
  let model = MODELS[0];
  let thought = "medium";
  const open = []; // 답하지 않은 요청
  const asks = new Map();
  let askId = 0;
  let turn = 0;
  const usage = { inputTokens: 10, outputTokens: 2, cachedReadTokens: 5, cachedWriteTokens: 0, thoughtTokens: 1, totalTokens: 17 };
  const step = async ([kind, a, b]) => {
    if (kind === "say") update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: a } });
    else if (kind === "options") update({ sessionUpdate: "config_option_update", configOptions: Object.entries(a).map(([id, currentValue]) => ({ id, currentValue })) });
    else if (kind === "wait") await new Promise((r) => setTimeout(r, a));
    else if (kind === "tool") update({ sessionUpdate: "tool_call", toolCallId: a.id, name: a.name, status: a.status ?? "pending", rawInput: a.rawInput ?? {}, ...(a.rawOutput !== undefined ? { rawOutput: a.rawOutput } : {}) });
    else if (kind === "ask") {
      const id = `ask-${++askId}`;
      update({ sessionUpdate: "tool_call", toolCallId: a.id, name: a.name, status: "pending", rawInput: a.rawInput ?? {} });
      const answer = await new Promise((r) => {
        asks.set(id, r);
        send({ id, method: "session/request_permission", params: { sessionId: peer.id, toolCall: { toolCallId: a.id, name: a.name, rawInput: a.rawInput ?? {} }, options: [{ optionId: "allow", kind: "allow_once" }, { optionId: "deny", kind: "reject_once" }] } });
      });
      const ok = answer?.outcome?.optionId === "allow";
      update({ sessionUpdate: "tool_call_update", toolCallId: a.id, name: a.name, status: ok || b === "ignoreDenial" ? "completed" : "failed", rawOutput: ok ? "본문" : "denied" });
    } else if (kind === "end") {
      const id = open.shift();
      if (id !== undefined && !a?.noContext) {
        for (const used of [a?.used ?? peer.used + 1_000].flat()) {
          peer.used = used;
          update({ sessionUpdate: "usage_update", used, size: 1_048_576, _meta: { antigravity: { turnUsage: usage } } });
        }
      }
      if (id !== undefined) send({ id, result: { stopReason: a?.stopReason ?? "end_turn", ...(a?.noUsage ? {} : { usage }) } });
    } else if (kind === "error") send({ id: open.shift(), error: a });
    else if (kind === "exit") process.exit(a ?? 0);
  };
  const handle = async (m) => {
    if (m.method === undefined) { asks.get(m.id)?.(m.result); return; }
    if (m.method === "initialize") {
      return send({ id: m.id, result: { protocolVersion: 1, agentInfo: { name: "agy", version: sc.version ?? "1.6.2" }, agentCapabilities: { promptCapabilities: { image: true }, mcpCapabilities: { http: true } } } });
    }
    if (m.method === "session/new" || m.method === "session/load") {
      const load = m.method === "session/load";
      if (signedOut) return send({ id: m.id, error: { code: -32000, message: "Authentication required" } });
      if (load && sc.loadHang) return;
      if (load && sc.loadError) return send({ id: m.id, error: sc.loadError });
      if (!load && sc.newError) return send({ id: m.id, error: sc.newError });
      if (load) {
        // 실제 1.6.3: 답보다 먼저 지난 글과 도구를 모두 되풀이한다. 도구 앞뒤의 빈 줄은 사라지고 이미지는 나오지 않는다.
        peer = JSON.parse(readFileSync(peerFile(m.params.sessionId), "utf8"));
        for (const [who, what] of peer.talk) {
          replay(who === "tool" ? { ...what, status: "completed" } : { sessionUpdate: `${who}_message_chunk`, content: { type: "text", text: who === "agent" ? what.replace(/\n\n/g, "") : what } });
        }
      } else {
        for (let n = 1; ; n += 1) if (!existsSync(peerFile(`s${n}`))) { peer = { id: `s${n}`, talk: [], used: 0 }; break; }
        keep();
      }
      send({ id: m.id, result: { ...(load ? {} : { sessionId: peer.id }), modes: { currentModeId: sc.mode ?? "default" }, configOptions: options() } });
      if (sc.commands !== null) update({ sessionUpdate: "available_commands_update", availableCommands: (sc.commands ?? ["plan", "learn", "usage"]).map((name) => ({ name })) });
      return;
    }
    if (m.method === "session/set_config_option") {
      const { configId, value } = m.params;
      if (!(configId === "model" ? MODELS : LEVELS).some((x) => x === value || value.startsWith(`${x}-`))) return send({ id: m.id, error: { code: -32602, message: "invalid value" } });
      if (configId === "model") {
        model = MODELS.find((x) => value === x || value.startsWith(`${x}-`));
        if (value !== model) thought = value.slice(model.length + 1);
      } else thought = value;
      return send({ id: m.id, result: { configOptions: options() } });
    }
    if (m.method === "session/cancel") {
      for (const s of sc.onCancel ?? [["end", { stopReason: "cancelled" }]]) await step(s);
      return;
    }
    if (m.method === "session/prompt") {
      open.push(m.id);
      peer.talk.push(...m.params.prompt.filter((b) => b.type === "text").map((b) => ["user", b.text]));
      // 실제 1.6.3: 여는 순간의 크기(새 대화면 0, 이어 열었으면 앞 턴의 값)가 요청 뒤에 늦게 온다 — 호출의 값이 아니다.
      update({ sessionUpdate: "usage_update", used: peer.used, size: 1_048_576 });
      const steps = sc.turns?.[turn++] ?? sc.everyTurn ?? [["say", "답"], ["end"]];
      for (const s of steps) await step(s);
    }
  };
  let buf = "";
  process.stdin.setEncoding("utf8").on("data", (d) => {
    buf += d;
    for (let i = buf.indexOf("\n"); i >= 0; i = buf.indexOf("\n")) {
      const m = JSON.parse(buf.slice(0, i));
      buf = buf.slice(i + 1);
      log({ got: m });
      void handle(m);
    }
  });
  if (!sc.ignoreTerm) process.stdin.on("end", () => process.exit(0));
  else setInterval(() => {}, 1000);
}
