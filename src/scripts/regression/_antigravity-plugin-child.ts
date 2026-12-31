/** `antigravity-plugin` 의 자식 — 가짜 `agy`(`_fake-agy.mjs`)로 시작 확인·추가 지시·거부 뒤 이어 가기·감시·종료(설계 검증 14~18). */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { builtinCalls, check, done, getEventBus, home, run, rt, settings, sleep, until, wireFrom, work } from "./_executor-harness.js";
import type { ExecutorFailure, ExecutorOpenOptions, ExecutorSession } from "../../core/llm-runtime/executor-registry.js";
import { getExecutor } from "../../core/llm-runtime/executor-registry.js";
import { nodeCommand } from "./_shell-fixture.js";
import { getAuthProvider } from "../../core/llm-runtime/auth-registry.js";
import { translate } from "../../core/i18n.js";
import { appendApiTurn } from "../../store/memory.js";
import { saveSession } from "../../store/sessions.js";
import { getThreadSummary } from "../../store/thread-summaries.js";

const APP = fileURLToPath(new URL("../../../", import.meta.url));
// ★데몬 사용자의 홈을 임시 폴더로 — `os.homedir()` 가 HOME 을 읽는다. 실제 홈의 agy·키체인은 보지 않는다.
const user = path.join(home, "user");
process.env.HOME = user;
if (os.homedir() !== user) throw new Error("os.homedir() does not follow HOME");
process.env.PATH = "/usr/bin:/bin"; // launchd 의 최소 PATH
Object.assign(process.env, { GEMINI_API_KEY: "k", GOOGLE_API_KEY: "k", GOOGLE_CLOUD_PROJECT: "p", SSH_AUTH_SOCK: "/x", AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "1" });
const bin = path.join(user, ".local", "bin");
const agy = path.join(bin, "agy");
mkdirSync(bin, { recursive: true });
writeFileSync(agy, `#!/bin/sh\nexec "${process.execPath}" "${path.join(APP, "src/scripts/regression/_fake-agy.mjs")}" "$@"\n`);
chmodSync(agy, 0o755);
const keychain = path.join(user, "Library", "Keychains", "login.keychain-db");
mkdirSync(path.dirname(keychain), { recursive: true });
writeFileSync(keychain, "");

const base = JSON.parse(readFileSync(path.join(home, "settings.json"), "utf8")) as { models: { providers: Record<string, unknown> } };
settings({ providers: { ...base.models.providers, ag: { adapter: "plugin:antigravity" } } });
await wireFrom(path.join(APP, "plugins"), "antigravity");
const executor = getExecutor("plugin:antigravity")!;
check("실제 플러그인이 등록되고, 등록만으로는 아무것도 띄우지 않는다", executor !== undefined && !existsSync(path.join(user, "log.jsonl")), executor);

type Line = { spawn?: string[]; pid?: number; cwd?: string; env?: Record<string, string>; grandchild?: number; term?: boolean; got?: { method?: string; params?: Record<string, never>; result?: unknown } };
const logFile = path.join(user, "log.jsonl");
const lines = (): Line[] => (existsSync(logFile) ? readFileSync(logFile, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l) as Line) : []);
const alive = (pid: number): boolean => { try { process.kill(pid, 0); return true; } catch { return false; } };
const pids = (): number[] => lines().flatMap((l) => [l.pid, l.grandchild]).filter((p): p is number => p !== undefined);
const leftovers = async (): Promise<number[]> => { await until(() => !pids().some(alive), 1_000); return pids().filter(alive); };
const got = (method: string) => lines().filter((l) => l.got?.method === method).map((l) => l.got!);
const promptTexts = (): string[] => got("session/prompt").map((m) => ((m.params as unknown as { prompt: { type: string; text?: string }[] }).prompt.find((b) => b.type === "text")?.text ?? ""));

interface Opened { r: { ok: true; session: ExecutorSession } | ExecutorFailure; reports: Parameters<ExecutorOpenOptions["io"]["report"]>[0][]; asked: { kind: string; name: string; input: Record<string, unknown> }[]; ac: AbortController }
let approve: ExecutorOpenOptions["io"]["approve"] = async () => ({ allow: true });
const LIST = [{ name: "Bash", description: "셸 명령을 실행합니다.", inputSchema: { $schema: "x", type: "object", properties: { command: { type: "string" } }, required: ["command"], additionalProperties: false } }];
const open = async (scenario: Record<string, unknown>, o: Partial<ExecutorOpenOptions> = {}): Promise<Opened> => {
  rmSync(logFile, { force: true });
  writeFileSync(path.join(user, "scenario.json"), JSON.stringify(scenario));
  const reports: Opened["reports"] = [];
  const asked: Opened["asked"] = [];
  const ac = new AbortController();
  const r = await executor.open({
    model: "gemini-4-neon", cwd: work, trustedCwd: true, system: "지침", tools: { url: "http://127.0.0.1:9/mcp", headers: { Authorization: "Bearer t" }, list: LIST }, signal: ac.signal,
    io: { approve: async (t) => { asked.push(t); return approve(t); }, report: (e) => { reports.push(e); } },
    ...o,
  });
  return { r, reports, asked, ac };
};
const turn = async (scenario: Record<string, unknown>, o: Partial<ExecutorOpenOptions> = {}) => {
  const x = await open(scenario, o);
  if (!x.r.ok) throw new Error(`open failed: ${x.r.detail}`);
  const res = await x.r.session.send({ text: "질문" });
  await x.r.session.close();
  return { ...x, res, left: await leftovers() };
};
const said = (x: { reports: Opened["reports"] }): string => x.reports.map((e) => (e.type === "text" ? e.delta : "")).join("");

// ── 14. 시작 확인 ─────────────────────────────────────────────────────────────
{
  const x = await turn({}, { reasoning: "low" });
  const main = lines().find((l) => l.spawn?.[0] === "acp")!;
  const created = got("session/new")[0]!.params as unknown as { cwd: string; mcpServers: unknown[]; _meta: { antigravity: { systemPrompt: { append: string } } } };
  check("14 최소 PATH 에서도 ~/.local/bin 의 agy 를 찾아 답한다", x.res.ok && x.res.text === "답" && x.left.length === 0, x);
  const system = created._meta.antigravity.systemPrompt.append;
  check("14 상대에 지침·작업 폴더·다리 하나를 준다", created.cwd === work && system.startsWith("지침") && JSON.stringify(created.mcpServers) === JSON.stringify([{ type: "http", name: "tiguclaw", url: "http://127.0.0.1:9/mcp", headers: [{ name: "Authorization", value: "Bearer t" }] }]), created);
  // 전용 에이전트는 MCP 목록을 모델에게 알리지 않는다(실측) — 지침에 없으면 우리 도구를 하나도 못 부른다.
  check("14 우리 MCP 도구의 이름·설명·인자와 부르는 법을 지침에 싣는다", ["call_mcp_tool", '"tiguclaw"', "### Bash\n셸 명령을 실행합니다.", '{"type":"object","properties":{"command":{"type":"string"}},"required":["command"]}'].every((s) => system.includes(s)), system);
  const many = Array.from({ length: 200 }, (_, i) => ({ name: `big_${i}`, description: "가".repeat(1_500), inputSchema: { type: "object", properties: { [`arg_${i}`]: { type: "string", description: "나".repeat(1_500) } } } }));
  const guides: string[] = [];
  for (const list of [many.slice(0, 10), many.map((t) => ({ ...t, inputSchema: { type: "object" } })), many]) {
    await turn({}, { system: "지".repeat(50_000), tools: { url: "http://127.0.0.1:9/mcp", headers: {}, list } });
    guides.push((got("session/new")[0]!.params as unknown as typeof created)._meta.antigravity.systemPrompt.append);
  }
  check("14 도구 안내가 크면 설명부터 줄이고, 확인된 지침 한계 안에서 이름은 하나도 빠지지 않는다",
    guides.every((g) => Buffer.byteLength(g) <= 300_000) && guides[0]!.includes("가".repeat(1_500)) && guides[1]!.includes("### big_199\n" + "가".repeat(200) + "…") && many.every((t, i) => guides[2]!.includes(`- ${t.name}(arg_${i})`)), guides.map((g) => [Buffer.byteLength(g), g.slice(-200)]));
  await turn({}, { reasoning: "low" });
  const envs = lines().filter((l) => l.env !== undefined).map((l) => l.env!);
  check("14 모든 자식 환경에 키·SSH·토큰 파일 변수가 없고 HOME 은 사용자 홈", envs.length === 4 && envs.every((e) => e.HOME === user && !Object.keys(e).some((k) => /^(GEMINI|GOOGLE|SSH|AGY|TIGUCLAW)/.test(k)) && e.PATH!.split(":").includes("/usr/bin")), envs.map((e) => Object.keys(e)));
  const root = main.spawn![main.spawn!.indexOf("--add-dir") + 1]!;
  const def = readFileSync(path.join(root, ".agents", "agents", "tiguclaw-main.md"), "utf8");
  check("14 전용 에이전트로 띄우고 정의에는 네 도구만 있다", main.spawn!.at(-1) === "tiguclaw-main" && def.includes('tools: ["read_file","edit_file","write_file","search_web"]') && def.includes("excludeDefaultComponents: true") && def.includes("inheritMcp: true") && root.startsWith(home), def);
  const hook = JSON.parse(readFileSync(path.join(root, ".agents", "hooks.json"), "utf8")) as Record<string, { enabled?: boolean; PreToolUse: { matcher: string; hooks: { command: string }[] }[] }>;
  const command = Object.values(hook)[0]!.PreToolUse[0]!.hooks[0]!.command;
  const said1 = execFileSync("/bin/sh", ["-c", command], { cwd: path.join(root, ".agents"), encoding: "utf8" });
  check("14 띄운 폴더에 모든 도구를 묻게 하는 훅이 있고, 그 명령은 실제로 force_ask 를 낸다", Object.keys(hook).length === 1 && Object.values(hook)[0]!.PreToolUse[0]!.matcher === "*" && (JSON.parse(said1) as { decision: string }).decision === "force_ask" && JSON.parse(readFileSync(path.join(root, ".agents", "tiguclaw-ask.json"), "utf8")).decision === "force_ask", { hook, said1 });
  writeFileSync(path.join(root, ".agents", "hooks.json"), JSON.stringify({ [Object.keys(hook)[0]!]: { ...Object.values(hook)[0], enabled: false } }));
  const again = await turn({});
  check("14 누가 그 훅 파일을 바꿔 두면 띄우기 전에 되돌린다", again.res.ok && readFileSync(path.join(root, ".agents", "hooks.json"), "utf8") === `${JSON.stringify(hook, null, 2)}\n`, again.res);
  const text = await turn({}, { tools: undefined as never });
  const none = readFileSync(path.join(root, ".agents", "agents", "tiguclaw-text.md"), "utf8");
  check("14 도구 없는 호출은 도구 0 정의로, 다리·도구 안내 없이", (got("session/new")[0]!.params as unknown as typeof created)._meta.antigravity.systemPrompt.append === "지침" && text.res.ok && lines().find((l) => l.spawn?.[0] === "acp")!.spawn!.at(-1) === "tiguclaw-text" && none.includes("tools: []") && none.includes("inheritMcp: false") && (got("session/new")[0]!.params as unknown as { mcpServers: unknown[] }).mcpServers.length === 0, none);
}
{
  const bad: [string, Record<string, unknown>, string, string][] = [
    ["낮은 버전", { version: "1.6.1" }, "unavailable", "srv.agy.tooOld"],
    ["버전을 못 읽음", { version: "dev" }, "unavailable", "srv.agy.tooOld"],
    ["훅이 실리지 않음", { hooks: [] }, "unavailable", "srv.agy.hookNotLoaded"],
    ["훅이 꺼짐", { hooks: ["tiguclaw-ask\tdisabled\tPreToolUse\t*\tcommand\techo '{\"decision\":\"force_ask\"}'"] }, "unavailable", "srv.agy.hookNotLoaded"],
    ["이름만 같은 다른 훅", { hooks: ["tiguclaw-ask\tenabled\tPreToolUse\t*\tcommand\techo '{\"decision\":\"allow\"}'"] }, "unavailable", "srv.agy.hookNotLoaded"],
    ["일부 도구에만 걸린 훅", { hooks: ["tiguclaw-ask\tenabled\tPreToolUse\tread_file\tcommand\techo '{\"decision\":\"force_ask\"}'"] }, "unavailable", "srv.agy.hookNotLoaded"],
    ["훅 목록을 읽지 못함", { hooksExit: 1 }, "unavailable", "srv.agy.hookNotLoaded"],
    ["API 키 방식(1.6.5 까지의 출력)", { config: { modelProvider: "gemini-api", gcp: "" } }, "unavailable", "srv.agy.notSubscription"],
    ["API 키 방식(gcp 는 미설정)", { config: { modelProvider: "gemini", gcp: "null" } }, "unavailable", "srv.agy.notSubscription"],
    ["모르는 공급자 값", { config: { modelProvider: "null" } }, "unavailable", "srv.agy.notSubscription"],
    ...["proj", '{"project":"p","location":"global"}', "{}", "NULL", "null x"].map((gcp): (typeof bad)[number] => [`Google Cloud ${gcp}`, { config: { gcp } }, "unavailable", "srv.agy.notSubscription"]),
    ["로그인 안 됨", { loginExit: 1, login: "Not signed in" }, "auth", "srv.agy.signIn"],
    ["Google 로그인이 아님", { login: "Signed in with an API key.\n" }, "unavailable", "srv.agy.notGoogleLogin"],
    ["설정 읽기 실패", { configExit: 1 }, "unavailable", "srv.agy.configUnreadable"],
    ["과금 방식 줄이 없음", { config: { modelProvider: null } }, "unavailable", "srv.agy.configUnreadable"],
    ["Google Cloud 줄이 없음", { config: { gcp: null } }, "unavailable", "srv.agy.configUnreadable"],
    ["기본 에이전트로 열림", { commands: ["goal", "schedule", "plan"] }, "unavailable", "srv.agy.agentNotLoaded"],
    ["명령 목록 없음", { commands: null }, "unavailable", "srv.agy.agentNotLoaded"],
    ["기본 모드가 아님", { mode: "yolo" }, "unavailable", "srv.agy.notDefaultMode"],
    ["세션이 로그인을 요구", { newError: { code: -32000, message: "auth required" } }, "auth", "srv.agy.signIn"],
  ];
  const wrong: unknown[] = [];
  for (const [name, sc, reason, key] of bad) {
    const { r } = await open(sc);
    const left = await leftovers();
    if (r.ok || r.reason !== reason || r.hint !== translate(key as never) || got("session/prompt").length > 0 || left.length > 0) wrong.push({ name, r, left });
  }
  // 사용자가 정하는 값과 사용자의 다른 훅은 시작을 막지 않는다. 승인 방식이 느슨해도 묻게 하는 것은 우리 훅이다.
  const theirs: Record<string, unknown>[] = [
    { config: { gcp: "" } }, // 1.6.5 까지의 미설정
    ...["true", null].map((useG1Credits) => ({ config: { useG1Credits } })),
    ...["always-proceed", "request-review", null].map((toolPermission) => ({ config: { toolPermission } })),
    { otherHooks: ["mine\tenabled\tPreToolUse\t*\tcommand\techo x"] },
  ];
  for (const sc of theirs) {
    const { r } = await open(sc);
    if (r.ok) await r.session.close();
    else wrong.push({ name: "막지 않아야 한다", sc, r });
  }
  check(`14 거부 ${bad.length}가지: 이유·안내가 맞고 요청 0회, 남은 자식 0`, wrong.length === 0, wrong);
  const model = await open({}, { model: "gemini-none" });
  const level = await open({}, { reasoning: "xhigh" });
  const other = await open({ effectiveThought: "medium" }, { reasoning: "low" });
  const swapped = await open({ effectiveModel: "gemini-helium" });
  const refused = [model, level, other, swapped].map((x) => x.r);
  check("18 없는 모델·강도나 반영값이 다르면 시작하지 않고 가능한 값을 알린다", refused.every((r) => !r.ok && r.reason === "unavailable" && got("session/prompt").length === 0) && !model.r.ok && model.r.hint!.includes("gemini-helium") && !level.r.ok && level.r.hint!.includes("low, medium, high"), refused);
  const tail = await open({}, { model: "gemini-4-neon-low" });
  const tailWrong = await open({ effectiveThought: "high" }, { model: "gemini-4-neon-low" });
  if (tail.r.ok) await tail.r.session.close();
  check("18 모델 이름의 강도 꼬리는 반영값으로 확인한다", tail.r.ok && !tailWrong.r.ok, [tail.r.ok, tailWrong.r]);
  // 화면의 모델·강도 표시 — 요청한 글자가 아니라 agy 가 돌려준 지금 값이다.
  const shown = async (sc: Record<string, unknown>, o: Partial<ExecutorOpenOptions> = {}): Promise<string> => { const x = await turn(sc, o); return x.r.ok ? `${x.r.session.applied?.model}/${x.r.session.applied?.reasoning}` : "-"; };
  const applied = [await shown({}), await shown({}, { reasoning: "low" }), await shown({}, { model: "gemini-4-neon-low" }), await shown({ everyTurn: [["options", { model: "gemini-helium", thought_level: "high" }], ["say", "답"], ["end"]] }), await shown({ everyTurn: [["options", { model: "gemini-helium" }], ["say", "답"], ["end"]] }), await shown({ noThought: true })];
  check("18 적용된 모델·강도를 agy 의 값으로 알린다(안 보낸 강도·꼬리 이름·도중 변경·강도 없는 모델)", applied.join() === "gemini-4-neon/medium,gemini-4-neon/low,gemini-4-neon/low,gemini-helium/high,gemini-helium/undefined,gemini-4-neon/undefined", applied);
  settings({ providers: { ...base.models.providers, ag: { adapter: "plugin:antigravity" } } });
  writeFileSync(path.join(user, "scenario.json"), "{}");
  const whole = await run({ text: "q", threadKey: "dashboard:agy-shown" }, { chain: [rt.parseModelSpecList("ag:gemini-4-neon-low")] });
  check("18 턴 결과에 꼬리를 뗀 모델과 강도가 따로 실린다", whole.out?.model === "gemini-4-neon" && whole.out.reasoning === "low", whole.out ?? whole.error?.message);
}
{
  // 띄우기 전에 거르는 것 — 자식 기동 0회.
  const spawned: unknown[] = [];
  const zero = async (name: string, o: Partial<ExecutorOpenOptions>, key: string): Promise<void> => {
    const { r } = await open({}, o);
    if (r.ok || r.reason !== "unavailable" || r.hint !== translate(key as never) || lines().length > 0) spawned.push({ name, r, n: lines().length });
  };
  if (process.platform === "darwin") {
    rmSync(keychain);
    await zero("키체인 없음", {}, "srv.agy.noKeychain");
    writeFileSync(keychain, "");
  }
  const repo = path.join(home, "repo");
  const sub = path.join(repo, "a", "b");
  mkdirSync(path.join(repo, ".git"), { recursive: true });
  mkdirSync(sub, { recursive: true });
  for (const n of [".agents", ".agent", "_agents", "_agent"]) {
    mkdirSync(path.join(repo, n));
    await zero(`믿지 않는 폴더의 상위 ${n}`, { cwd: sub, trustedCwd: false }, "srv.agy.untrustedFolder");
    rmSync(path.join(repo, n), { recursive: true });
  }
  mkdirSync(path.join(repo, ".agents"));
  const trusted = await open({}, { cwd: sub, trustedCwd: true });
  if (trusted.r.ok) await trusted.r.session.close();
  rmSync(path.join(repo, ".agents"), { recursive: true });
  const clean = await open({}, { cwd: sub, trustedCwd: false });
  if (clean.r.ok) await clean.r.session.close();
  check("14 키체인 없음·믿지 않는 폴더의 훅 자리는 기동 0회, 믿는 폴더나 깨끗한 폴더는 연다", spawned.length === 0 && trusted.r.ok && clean.r.ok, { spawned, trusted: trusted.r, clean: clean.r });

  // 실행 파일이 없을 때 — 실제 설치된 agy 를 찾지 않게 설정에 없는 절대 경로를 적는다.
  const conf = path.join(home, "plugins", "antigravity", "settings.json");
  mkdirSync(path.dirname(conf), { recursive: true });
  writeFileSync(conf, JSON.stringify({ agyPath: "/no/such/agy" }));
  const missing = await open({});
  const turnMissing = await run({ text: "q", threadKey: "dashboard:agy-missing" }, { chain: [rt.parseModelSpecList("ag:gemini-4-neon")] });
  rmSync(path.dirname(conf), { recursive: true });
  check("14 실행 파일이 없으면 기동 0회 «쓸 수 없음» 과 해결 방법", !missing.r.ok && missing.r.reason === "unavailable" && missing.r.hint === translate("srv.agy.notFound") && lines().length === 0 && turnMissing.error?.message.includes(translate("srv.agy.notFound")) === true, { r: missing.r, e: turnMissing.error?.message, n: lines().length });

  const { findAgy } = (await import(new URL("../../../plugins/antigravity/src/preflight.ts", import.meta.url).href)) as { findAgy: (configured: unknown) => string | undefined };
  const here = path.join(work, "agy");
  writeFileSync(here, readFileSync(agy));
  chmodSync(here, 0o755);
  const cwd0 = process.cwd();
  process.chdir(work);
  process.env.PATH = `.:${process.env.PATH}`;
  const auto = findAgy("");
  const rel = findAgy("agy");
  process.env.PATH = "/usr/bin:/bin";
  process.chdir(cwd0);
  rmSync(here);
  check("14 작업 폴더의 agy 는 쓰지 않고, 설정의 경로가 없거나 상대 경로면 다른 것으로 바꾸지 않는다", auto === agy && rel === undefined && findAgy("/no/such/agy") === undefined && findAgy(agy) === agy, { auto, rel });
}
{
  const { r, ac } = await (async () => {
    const p = open({ commands: null });
    await until(() => got("session/new").length > 0);
    return { r: await Promise.race([p.then((x) => x.r), sleep(100).then(() => "pending" as const)]), ac: p };
  })();
  const x = await ac;
  check("14 명령 목록은 5초까지 기다린 뒤 거부한다", r === "pending" && !x.r.ok, r);
  rmSync(logFile, { force: true });
  const signal = new AbortController();
  const opening = open({ commands: null, ignoreTerm: true, grandchild: true }, { signal: signal.signal });
  await until(() => got("session/new").length > 0);
  signal.abort();
  const cut = await opening;
  check("18 여는 도중 끊으면 자식·손자까지 정리하고 끝난다", !cut.r.ok && (await leftovers()).length === 0, cut.r);
}

{
  // 턴이 알게 된 것이 플러그인 화면까지 간다 — 안내 문장이 «그 화면에서 다시 로그인·업데이트» 라고 한다.
  const card = getAuthProvider("gemini")!;
  const providers = { ...base.models.providers, ag: { adapter: "plugin:antigravity" } };
  settings({ providers, profiles: { g: { pool: ["ag:gemini-4-neon"] } } });
  const seen: unknown[] = [];
  const look = async (sc: Record<string, unknown>): Promise<void> => {
    const { r } = await open(sc);
    if (r.ok) { await r.session.send({ text: "q" }); await r.session.close(); }
    seen.push([card.isAuthenticated!(), card.setup!.state().action ?? null]);
  };
  await look({});
  await look({ loginExit: 1, login: "Not signed in" });
  const outRan = lines().flatMap((l) => (l.spawn === undefined ? [] : [l.spawn.join(" ")]));
  await look({});
  await look({ version: "1.6.1" });
  await look({});
  await look({ turns: [[["error", { code: -32000, message: "auth" }]]] });
  check("14 턴이 만난 로그아웃·낮은 버전은 연결 화면의 버튼이 되고, 다시 되면 사라진다", JSON.stringify(seen) === JSON.stringify([[true, null], [false, translate("srv.agy.do.signIn")], [true, null], [true, translate("srv.agy.do.update")], [true, null], [false, translate("srv.agy.do.signIn")]]), seen);
  // 로그아웃 상태의 `agy -p` 는 스스로 구글 로그인 창을 연다 — 대화를 보낸 것만으로 창이 뜨면 안 된다.
  check("14 로그아웃 상태의 턴은 `login --status` 하나만 띄우고 끝난다(구글 창 0)", outRan.join() === "login --status", outRan);
  settings({ providers });
}

// ── 15. 추가 지시 ─────────────────────────────────────────────────────────────
{
  const x = await open({ turns: [[["say", "앞 "]], [["end"], ["wait", 80], ["say", "뒤"], ["end"]]] });
  if (!x.r.ok) throw new Error(x.r.detail);
  const s = x.r.session;
  const sending = s.send({ text: "처음" });
  await until(() => said(x) !== "");
  const steered = await s.steer!({ text: "추가" });
  const res = await sending;
  const late = await s.steer!({ text: "늦음" });
  await s.close();
  check("15 첫 요청이 글 없이 끝나도 두 번째 답까지 기다린다(글은 온 순서, 사용량은 합계)", steered === "sent" && res.ok && res.text === "앞 뒤" && res.usage?.inputTokens === 30 && res.usage.outputTokens === 4 && res.usage.cachedTokens === 10, res);
  check("15 끝난 뒤의 추가 지시는 쓰지 않고 ended", late === "ended" && got("session/prompt").length === 2, late);
  const partial = await turn({ turns: [[["say", "답"], ["end", { noUsage: true }]]] });
  check("15 사용량을 안 주면 미보고(0 이 아니다)", partial.res.ok && partial.res.usage === undefined, partial.res);
}

{
  // 원래 요청이 큰 이미지를 읽는 동안 온 추가 지시 — 원래 요청 뒤에 간다. 이미지는 원본으로.
  const picture = path.join(work, "big.png");
  writeFileSync(picture, Buffer.alloc(12_000_000, 7));
  const images = [{ path: picture, mimeType: "image/png" }];
  const x = await open({ turns: [[["wait", 60]], [["end"], ["say", "둘 다"], ["end"]]] });
  if (!x.r.ok) throw new Error(x.r.detail);
  const sending = x.r.session.send({ text: "처음", images });
  const steered = await x.r.session.steer!({ text: "추가" });
  const res = await sending;
  await x.r.session.close();
  const first = (got("session/prompt")[0]?.params as unknown as { prompt: { type: string; mimeType?: string; data?: string }[] }).prompt;
  check("15 원래 요청이 이미지를 읽는 동안 온 지시도 원래 요청 뒤에 간다", steered === "sent" && res.ok && promptTexts().join() === "처음,추가", { steered, res, t: promptTexts() });
  check("15 이미지는 원본 그대로 ACP 이미지로 간다", first[0]?.type === "image" && first[0].mimeType === "image/png" && first[0].data === readFileSync(picture).toString("base64") && first.length === 2, first.map((b) => [b.type, b.mimeType, b.data?.length]));

  const y = await open({});
  if (!y.r.ok) throw new Error(y.r.detail);
  const s = y.r.session;
  const cut = s.send({ text: "처음", images });
  const waiting = s.steer!({ text: "추가" });
  await s.close();
  const [cutRes, cutSteer] = await Promise.all([cut, waiting]);
  check("18 이미지를 읽는 중 닫히면 요청 0회 · 실패로 끝나고 기다리던 지시는 ended", !cutRes.ok && cutSteer === "ended" && got("session/prompt").length === 0, { cutRes, cutSteer });

  // 보내기 전에 이미 끝난 세션(열린 뒤 위반을 보거나 닫힘) — 매달리지 않고 실패한다.
  const over = await open({});
  if (!over.r.ok) throw new Error(over.r.detail);
  const closingNow = over.r.session.close(); // 기다리지 않는다 — 자식이 아직 살아 있어야 «쓰지 않음» 을 본다.
  const overSend = await Promise.race([over.r.session.send({ text: "처음" }), sleep(3_000).then(() => undefined)]);
  await closingNow;
  check("18 이미 끝난 세션에 보내면 요청 0회 · 바로 실패한다", overSend !== undefined && !overSend.ok && got("session/prompt").length === 0, overSend);

  const z = await open({ onCancel: [] });
  if (!z.r.ok) throw new Error(z.r.detail);
  process.kill(lines().find((l) => l.spawn?.[0] === "acp")!.pid!, "SIGKILL");
  await sleep(600);
  const deadSend = await Promise.race([z.r.session.send({ text: "처음" }), sleep(3_000).then(() => undefined)]);
  await z.r.session.close();
  check("18 열고 보내기 전에 상대가 죽었으면 매달리지 않고 실패한다", deadSend !== undefined && !deadSend.ok && deadSend.reason === "failed", deadSend);
}

// ── 16. 거부 뒤 이어 가기 ─────────────────────────────────────────────────────
{
  approve = async () => ({ allow: false, reason: "정책" });
  const ask = (id: string) => ["ask", { id, name: "read_file", rawInput: { Path: "/x" } }];
  const silent = await turn({ everyTurn: [ask("r"), ["end"]] });
  const texts = promptTexts();
  check("16 거부 뒤 말없이 끝나면 이어 가기 3회까지, 그 뒤 고정 문장. 원 요청은 한 번", silent.res.ok && silent.res.text === translate("srv.agy.stoppedByDenial", { tool: "Read" }) && said(silent) === silent.res.text && texts.length === 4 && texts.filter((t) => t === "질문").length === 1 && texts.slice(1).every((t) => t.includes("Read: 정책")), { res: silent.res, texts });
  const spoke = await turn({ turns: [[ask("r"), ["end"]], [["say", "못 했습니다"], ["end"]]] });
  const once = got("session/prompt").length;
  const direct = await turn({ turns: [[ask("r"), ["say", "거부됨"], ["end"]]] });
  check("16 글이 나오면 더 이어 가지 않는다", spoke.res.ok && spoke.res.text === "못 했습니다" && once === 2 && direct.res.ok && got("session/prompt").length === 1, { spoke: spoke.res, once });
  approve = async () => ({ allow: true });
}

// ── 17. 승인 변환과 감시 ──────────────────────────────────────────────────────
{
  const raw = {
    read_file: { Path: "/a" }, write_file: { Path: "/a", Content: "c", Overwrite: true }, edit_file: { Path: "/a", Target: "t", Replacement: "r" },
    call_mcp_tool: { ServerName: "tiguclaw", ToolName: "Bash", Arguments: { command: "ls" } },
  };
  const x = await turn({ turns: [[...Object.entries(raw).map(([name, rawInput], i) => ["ask", { id: `t${i}`, name, rawInput }]), ["tool", { id: "s", name: "search_web", status: "completed", rawInput: { query: "q" } }], ["say", "끝"], ["end"]]] });
  check("17 승인은 우리 이름·모양으로 묻는다", JSON.stringify(x.asked) === JSON.stringify([
    { kind: "read", name: "Read", input: { file_path: "/a" } }, { kind: "write", name: "Write", input: { file_path: "/a", content: "c" } },
    { kind: "edit", name: "Edit", input: { file_path: "/a", old_string: "t", new_string: "r" } }, { kind: "session-tool", name: "Bash", input: { command: "ls" } },
  ]), x.asked);
  const tools = x.reports.filter((e) => e.type === "tool").map((e) => `${e.name}:${e.phase}`);
  check("17 도구 보고는 쌍으로, 우리 MCP 도구는 다리에 맡기고, 웹 검색은 묻지 않아도 된다", x.res.ok && tools.join() === "Read:start,Read:end,Write:start,Write:end,Edit:start,Edit:end,WebSearch:start,WebSearch:end", tools);

  // 훅이 모든 도구를 물어 온다 — 전에 묻지 않던 것들은 코어에 묻지 않고 허용한다.
  const asksAll = await turn({ turns: [[["ask", { id: "s", name: "search_web", rawInput: { query: "q" } }], ["ask", { id: "m", name: "manage_task", rawInput: {} }], ["ask", { id: "l", name: "list_resources", rawInput: { ServerName: "tiguclaw" } }], ["say", "끝"], ["end"]]] });
  const answers = lines().filter((l) => (l.got as { id?: string } | undefined)?.id?.toString().startsWith("ask-")).map((l) => (l.got!.result as { outcome: { optionId?: string } }).outcome.optionId);
  check("17 웹 검색·배경 작업 조회·우리 다리의 자료 조회는 물어 와도 그대로 허용한다", asksAll.res.ok && asksAll.asked.length === 0 && answers.join() === "allow,allow,allow", { asked: asksAll.asked, answers });

  approve = async (t) => (t.kind === "other" ? { allow: false, reason: "x" } : { allow: true });
  const odd: [string, unknown][] = [["call_mcp_tool", { ServerName: "mine", ToolName: "t", Arguments: {} }], ["call_mcp_tool", { ServerName: "tiguclaw ", ToolName: "t" }], ["list_resources", {}], ["read_resource", {}], ["read_file", { Path: 3 }], ["write_file", { Path: "/a" }]];
  const others = await turn({ turns: [[...odd.map(([name, rawInput], i) => ["ask", { id: `o${i}`, name, rawInput }]), ["say", "끝"], ["end"]]] });
  check("17 다른 MCP 서버·리소스·모양이 어긋난 인자는 `other` 로 물어 거부된다", others.res.ok && others.asked.length === odd.length && others.asked.every((t) => t.kind === "other"), others.asked);

  // 여러 곳 수정(1.6.4 실측 모양) — 한 곳짜리 여럿으로 묻고 보고한다. 하나라도 어긋나면 통째로 `other` 다.
  const [e1, e2] = [{ Target: "t1", Replacement: "r1" }, { Target: "t2", Replacement: "" }];
  const many = await turn({ turns: [[["ask", { id: "m", name: "edit_file", rawInput: { Path: "/a", Edits: [e1, e2] } }], ["say", "끝"], ["end"]]] });
  const ours = [["t1", "r1"], ["t2", ""]].map(([old_string, new_string]) => ({ file_path: "/a", old_string, new_string }));
  const parts = many.reports.filter((e) => e.type === "tool");
  check("17 여러 곳 수정은 곳마다 빠짐없이 묻고, 시작·끝을 서로 다른 id 의 쌍으로 보고한다", many.res.ok && JSON.stringify(many.asked) === JSON.stringify(ours.map((input) => ({ kind: "edit", name: "Edit", input })))
    && JSON.stringify(parts.filter((e) => e.phase === "start").map((e) => e.input)) === JSON.stringify(ours) && parts.map((e) => `${e.id}:${e.phase}`).join() === "m:start,m_2:start,m:end,m_2:end" && parts.every((e) => e.phase === "start" || e.ok), { asked: many.asked, parts });
  const bad: [string, unknown][] = [["빈 목록", []], ["목록이 아님", { 0: e1 }], ["빈 항목", [e1, {}]], ["null 항목", [e1, null]], ["Target 없음", [{ Replacement: "r" }, e2]], ["빈 Target", [e1, { Target: "", Replacement: "r" }]], ["Replacement 가 글이 아님", [e1, { Target: "t", Replacement: 3 }]]];
  const badRaw = [...bad.map(([, Edits]) => ({ Path: "/a", Edits })), { Path: "/a", Target: "t", Replacement: "r", Edits: [e1] }, { Edits: [e1, e2] }];
  const refused = await turn({ turns: [[...badRaw.map((rawInput, i) => ["ask", { id: `b${i}`, name: "edit_file", rawInput }]), ["say", "끝"], ["end"]]] });
  check("17 항목이 비었거나 모양이 틀리거나 두 모양이 섞인 여러 곳 수정은 온 그대로 `other` 로 한 번만 물어 거부된다", refused.res.ok && JSON.stringify(refused.asked) === JSON.stringify(badRaw.map((input) => ({ kind: "other", name: "edit_file", input }))), refused.asked);

  const wrong: unknown[] = [];
  const breach = async (name: string, steps: unknown[], o: Partial<ExecutorOpenOptions> = {}): Promise<void> => {
    const b = await turn({ turns: [[...steps, ["wait", 60], ["say", "계속"], ["end"]]], onCancel: [["end"]] }, o);
    if (b.res.ok || b.res.reason !== "failed" || b.left.length > 0) wrong.push({ name, res: b.res, left: b.left });
  };
  await breach("목록 밖 도구", [["tool", { id: "a", name: "schedule" }]]);
  for (const name of ["list_resources", "read_resource"]) await breach(`승인 없이 다른 서버의 자료를 본 ${name}`, [["tool", { id: "a", name, status: "completed", rawInput: { ServerName: "mine" } }]]);
  await breach("목록 밖 셸", [["tool", { id: "a", name: "run_command", status: "in_progress" }]]);
  for (const name of ["read_file", "write_file", "edit_file", "call_mcp_tool", "list_resources", "read_resource"]) await breach(`승인 없는 ${name}`, [["tool", { id: "a", name, status: "completed" }]]);
  approve = async () => ({ allow: false, reason: "x" });
  await breach("거부했는데 완료", [["ask", { id: "a", name: "read_file", rawInput: { Path: "/a" } }, "ignoreDenial"]]);
  approve = async () => ({ allow: true });
  await breach("허용한 id 를 다른 도구가 다시 씀", [["ask", { id: "a", name: "read_file", rawInput: { Path: "/a" } }], ["tool", { id: "a", name: "schedule" }]]);
  await breach("허용한 id 를 묻지 않은 쓰기가 다시 씀", [["ask", { id: "a", name: "read_file", rawInput: { Path: "/a" } }], ["tool", { id: "a", name: "write_file", status: "completed" }]]);
  await breach("도구 없는 호출의 웹 검색", [["tool", { id: "a", name: "search_web" }]], { tools: undefined as never });
  await breach("도구 없는 호출의 manage_task", [["tool", { id: "a", name: "manage_task" }]], { tools: undefined as never });
  check("17 감시 15가지: 즉시 끊고 failed — 그 뒤 상대의 end_turn 도 완료가 아니다", wrong.length === 0, wrong);
  const rel = await turn({ turns: [[["tool", { id: "a", name: "read_file", status: "failed", rawInput: { Path: "x" } }], ["tool", { id: "m", name: "manage_task", status: "completed" }], ["tool", { id: "l", name: "list_resources", status: "completed", rawInput: { ServerName: "tiguclaw" } }], ["tool", { id: "rr", name: "read_resource", status: "completed", rawInput: { ServerName: "tiguclaw", Uri: "x" } }], ["say", "끝"], ["end"]]] });
  check("17 실행 전에 실패한 파일 도구, 배경 작업 조회, 우리 다리의 자료 조회는 위반이 아니다", rel.res.ok, rel.res);
}

// ── 18. 종료와 실패 ───────────────────────────────────────────────────────────
{
  // 여러 곳 수정을 묻는 도중 닫힘 — 남은 곳은 묻지 않고, 먼저 허용된 곳을 실행한 것처럼 보고하지 않는다.
  const Edits = ["a", "b", "c"].map((Target) => ({ Target, Replacement: "z" }));
  const mid = await open({ turns: [[["ask", { id: "m", name: "edit_file", rawInput: { Path: "/a", Edits } }], ["end"]]], onCancel: [["wait", 100], ["end"]] });
  if (!mid.r.ok) throw new Error(mid.r.detail);
  approve = async () => { if (mid.asked.length === 2) await sleep(200); return { allow: true }; };
  const midSend = mid.r.session.send({ text: "q" });
  await until(() => mid.asked.length === 2);
  await mid.r.session.close();
  await midSend;
  await sleep(300);
  const midEdits = mid.reports.filter((e) => e.type === "tool" && e.phase === "start").map((e) => (e as { input: { edits?: unknown[] } }).input.edits?.length);
  check("18 여러 곳 수정을 묻는 도중 닫히면 남은 곳은 묻지 않고, 부분을 실행한 것으로 보고하지 않는다", mid.asked.length === 2 && midEdits.every((n) => n === 3), { asked: mid.asked, reports: mid.reports });
  approve = async () => ({ allow: true });

  const x = await open({ ignoreTerm: true, grandchild: true, turns: [[["say", "하던 중"], ["ask", { id: "a", name: "read_file", rawInput: { Path: "/a" } }]]], onCancel: [["end"]] });
  if (!x.r.ok) throw new Error(x.r.detail);
  approve = () => new Promise(() => {}); // 답이 안 오는 승인
  const sending = x.r.session.send({ text: "q" });
  await until(() => x.asked.length === 1);
  const [res] = await Promise.all([sending, x.r.session.close(), x.r.session.close()]);
  const left = await leftovers();
  const reply = lines().find((l) => (l.got as { id?: string } | undefined)?.id === "ask-1")?.got?.result;
  check("18 SIGTERM 을 무시하는 상대와 손자까지 0, 끊긴 턴의 end_turn 은 실패로(받은 사용량은 싣는다)", left.length === 0 && lines().some((l) => l.term) && lines().some((l) => l.grandchild !== undefined) && !res.ok && res.reason === "failed" && res.usage?.outputTokens === 2, { res, left });
  check("18 열린 승인은 취소로 답하고 session/cancel 을 보낸다", JSON.stringify(reply) === JSON.stringify({ outcome: { outcome: "cancelled" } }) && got("session/cancel").length === 1, reply);
  approve = async () => ({ allow: true });

  // 손자가 표준 출력을 물려받아 쥐고 있어도 상대가 끝난 것을 안다.
  const within = async <T>(p: Promise<T>, ms: number): Promise<T | "매달림"> => Promise.race([p, sleep(ms).then(() => "매달림" as const)]);
  const killGrand = (): void => { for (const l of lines()) if (l.grandchild !== undefined && alive(l.grandchild)) process.kill(l.grandchild, "SIGKILL"); };
  const holder = await open({ grandchild: "inherit", turns: [[["say", "반"], ["exit", 1]]] });
  if (!holder.r.ok) throw new Error(holder.r.detail);
  const held = await within(holder.r.session.send({ text: "q" }), 5_000);
  const heldClose = await within(holder.r.session.close().then(() => "닫힘"), 5_000);
  killGrand();
  check("18 손자가 출력을 쥔 채 상대가 죽어도 끝난다", held !== "매달림" && !held.ok && held.reason === "failed" && heldClose === "닫힘", { held, heldClose });
  const cfg = open({ configGrandchild: true });
  const cfgR = await within(cfg, 15_000);
  killGrand();
  const cfgDone = await cfg;
  if (cfgDone.r.ok) await cfgDone.r.session.close();
  check("18 확인용 자식의 손자가 출력을 쥐어도 확인이 끝난다", cfgR !== "매달림" && cfgR.r.ok, cfgR === "매달림" ? cfgR : cfgR.r);

  // 확인용 자식이 SIGTERM 을 무시해도, 여는 데 실패하거나 끊겼을 때 다 끝난 뒤에야 돌아온다.
  const failedOpen = await open({ configHang: true, version: "1.6.1" });
  const afterFail = pids().filter(alive);
  const sig = new AbortController();
  const cutting = open({ configHang: true, commands: null }, { signal: sig.signal });
  await until(() => got("session/new").length > 0 && lines().some((l) => l.spawn?.[0] === "-p"));
  await sleep(100);
  sig.abort();
  const cutOpen = await cutting;
  const afterCut = pids().filter(alive);
  check("18 여는 데 실패하거나 끊기면 확인용 자식까지 끝난 뒤 돌아온다", !failedOpen.r.ok && failedOpen.r.hint === translate("srv.agy.tooOld") && afterFail.length === 0 && !cutOpen.r.ok && afterCut.length === 0 && pids().length >= 2, { failedOpen: failedOpen.r, afterFail, afterCut });
  const usageHang = await open({ usageHang: true, turns: [[["error", { code: -32603, message: "x" }]]] });
  if (!usageHang.r.ok) throw new Error(usageHang.r.detail);
  const failing = usageHang.r.session.send({ text: "q" });
  await until(() => lines().some((l) => l.spawn?.[0] === "usage"));
  await sleep(100);
  const closeAt = Date.now();
  await usageHang.r.session.close();
  const closeMs = Date.now() - closeAt; // 조회 자체의 시한(15초)을 기다리지 않는다.
  const afterClose = pids().filter(alive);
  check("18 한도를 묻는 중 닫으면 그 자식까지 끝난 뒤 돌아온다", !(await failing).ok && afterClose.length === 0 && closeMs < 12_000, { afterClose, closeMs });
  const gone = new AbortController();
  gone.abort();
  const early = await open({}, { signal: gone.signal });
  check("18 이미 끊긴 요청은 기동 0회", !early.r.ok && lines().length === 0, lines().length);

  const when = new Date(Date.now() + 3_600_000).toISOString();
  const later = new Date(Date.now() + 7_200_000).toISOString();
  const err = { turns: [[["error", { code: -32603, message: "429 quota" }]]] };
  const limit = await turn({ ...err, usage: `Gemini Models\tWeekly Limit Remaining\t0%\t${later}\nGemini Models\tFive Hour Limit Remaining\t0%\t${when}\nClaude and GPT models\tWeekly Limit Remaining\t0%\t\n` });
  const otherGroup = await turn({ ...err, usage: `Gemini Models\tWeekly Limit Remaining\t10%\t${later}\nClaude and GPT models\tWeekly Limit Remaining\t0%\t${when}\n` });
  const noTime = await turn({ ...err, usage: "Gemini Models\tWeekly Limit Remaining\t0%\t\n" });
  const unread = await turn({ ...err, usageExit: 1 });
  const died = await turn({ turns: [[["say", "반"], ["exit", 1]]] });
  const refusal = await turn({ turns: [[["say", "반"], ["end", { stopReason: "refusal" }]]] });
  check("18 한도는 그 모델 묶음의 잔량 0% 일 때만, 늦은 갱신 시각으로", !limit.res.ok && limit.res.reason === "limit" && limit.res.resetAtMs === Date.parse(later) && !otherGroup.res.ok && otherGroup.res.reason === "failed" && !noTime.res.ok && noTime.res.reason === "limit" && noTime.res.resetAtMs === undefined && !unread.res.ok && unread.res.reason === "failed", [limit.res, otherGroup.res, noTime.res, unread.res]);
  check("18 답 도중 자식이 죽거나 end_turn 이 아니면 실패", !died.res.ok && died.res.reason === "failed" && !refusal.res.ok && refusal.res.reason === "failed", [died.res, refusal.res]);
}

// ── 코어까지 이어서 ───────────────────────────────────────────────────────────
{
  rmSync(logFile, { force: true });
  const file = path.join(work, "a.txt");
  writeFileSync(path.join(user, "scenario.json"), JSON.stringify({ turns: [[["ask", { id: "r", name: "read_file", rawInput: { Path: file } }], ["say", "읽었습니다"], ["end"]]] }));
  const r = await run({ text: "읽어 줘", threadKey: "dashboard:agy" }, { chain: [rt.parseModelSpecList("ag:gemini-4-neon")] });
  check("실제 턴: 코어를 거쳐 답하고 요청은 한 번", r.out?.text === "읽었습니다" && got("session/prompt").length === 1 && promptTexts()[0]!.includes("읽어 줘") && (await leftovers()).length === 0, { r, n: got("session/prompt").length });

  // 구독이면(설정하지 않은 gcp 가 `null`) Gemini 가 답하고 긴 대화의 요약도 Gemini 가 만든다. 구독이 아니면 요청 없이 다음 모델이 답하고 그 이름이 남는다.
  const pool = [rt.parseModelSpecList("ag:gemini-4-neon, anthropic:fallback")];
  const plan = async (config: Record<string, unknown>, threadKey: string) => {
    rt.clearCooldowns();
    rmSync(logFile, { force: true });
    builtinCalls.length = 0;
    writeFileSync(path.join(user, "scenario.json"), JSON.stringify({ config, everyTurn: [["say", `열쇠는 서랍에 있다. ${"그 밖의 진행 상황을 정리했다. ".repeat(6)}`], ["end"]] }));
    const { out, error } = await run({ text: "열쇠가 어디 있지?", threadKey }, { chain: pool });
    return { model: out?.model, e: error?.message, prompts: got("session/prompt").length, others: builtinCalls.length };
  };
  const long = "agent:agy-long";
  saveSession({ channel: "dashboard" as never, threadKey: long, claudeSessionId: "agy-long", model: null, systemPromptHash: null });
  for (let i = 0; i < 15; i += 1) appendApiTurn({ channel: "dashboard" as never, threadKey: long, claudeSessionId: "agy-long", userContent: `질문${i} ${"가나다라 ".repeat(1_000)}`, assistantContent: `대답${i} ${"가나다라 ".repeat(1_200)}` });
  const mine = await plan({}, "dashboard:agy-plan");
  const summed = await plan({}, long);
  const cloud = await plan({ gcp: '{"project":"p","location":"global"}' }, "dashboard:agy-cloud");
  rt.clearCooldowns();
  check("실제 턴: 구독이면 대화와 요약을 Gemini 가 맡고, Google Cloud 면 요청 0회로 다음 모델이 답하며 그 이름이 남는다",
    mine.model === "gemini-4-neon" && mine.prompts === 1 && mine.others === 0
    && summed.model === "gemini-4-neon" && summed.prompts >= 2 && summed.others === 0 && getThreadSummary(long)?.summary.includes("서랍") === true
    && cloud.model === "fallback" && cloud.prompts === 0 && cloud.others === 1, { mine, summed, summary: getThreadSummary(long)?.summary.slice(0, 80), cloud });

  // 여러 곳 수정 — 실제 훅이 곳마다 내용을 보고, 한 곳이라도 막으면 전체가 거부된다.
  const hookLog = path.join(work, "hooks.jsonl");
  const hook = (when: string) => ({ matcher: "Edit", hooks: [{ type: "command", command: nodeCommand(`const p=JSON.parse(require("fs").readFileSync(0,"utf8"));require("fs").appendFileSync(${JSON.stringify(hookLog)},JSON.stringify([${JSON.stringify(when)},p.tool_input])+"\\n");if(${when === "pre"}&&(p.tool_input.new_string.includes("금지글")||p.tool_input.file_path.includes("보호"))){console.error("정책");process.exitCode=2}`) }] });
  const conf = path.join(home, "settings.json");
  const before = readFileSync(conf, "utf8");
  writeFileSync(conf, JSON.stringify({ ...JSON.parse(before), hooks: { PreToolUse: [hook("pre")], PostToolUse: [hook("post")] } }));
  const cards: { label?: string; detail?: string; phase?: string; diff?: { removed: number; lines: { text: string }[] } }[] = [];
  const off = getEventBus().subscribe((e) => { if (e.type === "llm.activity" && (e.payload as { kind?: string }).kind === "tool") cards.push(e.payload as never); });
  const edits = async (tk: string, Path: string, second: string) => {
    rmSync(logFile, { force: true });
    rmSync(hookLog, { force: true });
    cards.length = 0;
    writeFileSync(path.join(user, "scenario.json"), JSON.stringify({ turns: [[["ask", { id: "m", name: "edit_file", rawInput: { Path, Edits: [{ Target: "하나", Replacement: "일" }, { Target: "둘", Replacement: second }] } }], ["say", "끝"], ["end"]]] }));
    const out = await run({ text: "고쳐 줘", threadKey: tk }, { chain: [rt.parseModelSpecList("ag:gemini-4-neon")] });
    const seen = (): [string, Record<string, string>][] => (existsSync(hookLog) ? readFileSync(hookLog, "utf8").trim().split("\n").map((l) => JSON.parse(l) as [string, Record<string, string>]) : []);
    await until(() => seen().filter(([w]) => w === "post").length >= 2, 1_500);
    const reply = lines().find((l) => (l.got as { id?: string } | undefined)?.id === "ask-1")?.got?.result as { outcome: { optionId?: string } } | undefined;
    const calls = (out.out?.turnItems ?? []).filter((i) => (i as { type?: string }).type === "function_call") as { name: string; arguments: string }[];
    return { answer: reply?.outcome.optionId, hooks: seen().map(([w, i]) => `${w}:${i.old_string}>${i.new_string}`), calls, cards: [...cards], e: out.error?.message };
  };
  const good = await edits("dashboard:agy-many", file, "이");
  check("실제 턴: 여러 곳 수정이 허용되고 훅·화면 카드·기록이 모든 곳을 본다", good.answer === "allow" && good.hooks.slice(0, 2).join() === "pre:하나>일,pre:둘>이" && good.hooks.slice(2).sort().join() === ["post:하나>일", "post:둘>이"].sort().join()
    && good.calls.map((c) => c.name + c.arguments).join() === [["하나", "일"], ["둘", "이"]].map(([old_string, new_string]) => "Edit" + JSON.stringify({ file_path: file, old_string, new_string })).join()
    && good.cards.filter((c) => c.diff !== undefined).map((c) => c.diff!.lines.map((l) => l.text).join(">")).join() === "하나>일,둘>이" && good.cards.filter((c) => c.phase === "end").length === 2, good);
  const second = await edits("dashboard:agy-many-2", file, "금지글");
  const guarded = await edits("dashboard:agy-many-3", path.join(work, "보호.txt"), "이");
  check("실제 턴: 한 곳이라도 훅이 막으면 전체 거부 — 끝난 도구 훅은 돌지 않고 기록에는 요청 전체가 남는다", second.answer === "deny" && second.hooks.join() === "pre:하나>일,pre:둘>금지글" && second.calls.length === 1 && ["하나", "일", "둘", "금지글"].every((w) => second.calls[0]!.arguments.includes(w)) && second.cards[0]?.detail?.includes(file) === true, second);
  check("실제 턴: 막힌 경로의 여러 곳 수정은 거부된다", guarded.answer === "deny" && guarded.hooks.join() === "pre:하나>일", guarded);
  off();
  writeFileSync(conf, before);

  rmSync(logFile, { force: true });
  await run({ text: "안녕", threadKey: "dashboard:other" }, { chain: [rt.parseModelSpecList("anthropic:x")] });
  check("다른 모델로 도는 턴은 agy 를 띄우지 않는다", lines().length === 0, lines().length);
}

// ── 이어 쓰기(2026-12-24, `docs/decisions/2026-12-24-executor-session-reuse.md`) ─────────────────
{
  const chain = [rt.parseModelSpecList("ag:gemini-4-neon")];
  const infos: string[] = [];
  const realLog = console.log.bind(console);
  console.log = (...a: unknown[]) => { const s = a.map(String).join(" "); if (s.startsWith("[executor]")) infos.push(s); else realLog(...a); };
  interface Said { load: boolean; fresh: boolean; id?: string; text: string; token: string; system: string; why: string; out?: string; ms: number }
  const sum = (g: string): string => `${g.includes("call_mcp_tool") ? "도구 안내 있음" : "없음"} ${createHash("sha256").update(g).digest("hex")}`;
  const say = async (tk: string, text: string, scenario: Record<string, unknown> = {}): Promise<Said> => {
    rmSync(logFile, { force: true });
    writeFileSync(path.join(user, "scenario.json"), JSON.stringify(scenario));
    const t0 = Date.now();
    const r = await run({ text, threadKey: tk }, { chain });
    const [load, made] = [got("session/load"), got("session/new")];
    const p = ((made[0] ?? load[0])?.params ?? {}) as unknown as { sessionId?: string; mcpServers?: { headers: { value: string }[] }[]; _meta?: { antigravity: { systemPrompt: { append: string } } } };
    return { load: load.length > 0, fresh: made.length > 0, id: p.sessionId, text: (promptTexts()[0] ?? "").replace(/<env>[^]*<\/env>/, ""), token: p.mcpServers?.[0]?.headers[0]?.value ?? "", system: sum(p._meta?.antigravity.systemPrompt.append ?? ""), why: infos.at(-1) ?? "", out: r.out?.text, ms: Date.now() - t0 };
  };
  const file = path.join(work, "a.txt");
  const daily = { turns: [[["say", "먼저 볼게요\n\n"], ["ask", { id: "r", name: "read_file", rawInput: { Path: file } }], ["say", "\n\n읽었습니다"], ["end"]]] };
  const a = await say("dashboard:agy-r", "첫 부탁", daily);
  const b = await say("dashboard:agy-r", "둘째 부탁", daily);
  const c = await say("dashboard:agy-r", "셋째 부탁");
  const left = await leftovers();
  check("이어 쓰기: 도구를 쓴 턴 뒤에도 새 자식이 같은 대화를 `session/load` 로 연다", a.fresh && !a.load && [b, c].every((x) => x.load && !x.fresh && x.id === b.id) && b.out?.trim() === "읽었습니다" && c.out === "답" && left.length === 0, { a, b, c, left, infos });
  check("이어 쓰기: 이번 요청만 보내고, 지침·도구 안내와 새 다리의 토큰은 다시 준다", !/첫 부탁|이전 대화/.test(b.text) && b.text.includes("둘째 부탁") && b.system === a.system && b.system.startsWith("도구 안내 있음") && new Set([a.token, b.token, c.token]).size === 3, [b.text, a.token === b.token]);

  const file2 = (id: string): string => path.join(user, `peer-${id}.json`);
  const edit = (id: string, f: (p: { talk: [string, unknown][] }) => void): void => { const p = JSON.parse(readFileSync(file2(id), "utf8")) as { talk: [string, unknown][] }; f(p); writeFileSync(file2(id), JSON.stringify(p)); };
  const wrong: unknown[] = [];
  let k = 0;
  /** 이어지던 대화에서 `change` 뒤 — 새로 열고, 이력이 실리고, 질문은 한 번만 나가고, 그다음은 다시 이어진다. */
  const breaks = async (name: string, why: string, change: (id: string) => Record<string, unknown> | void): Promise<Said> => {
    const tk = `dashboard:agy-b${++k}`;
    await say(tk, "앞말");
    const two = await say(tk, "이은 말");
    const now = change(two.id!) ?? {};
    const t = await say(tk, "이번 말", now);
    const sentOnce = got("session/prompt").length === 1;
    const none = (await leftovers()).length === 0;
    const next = await say(tk, "다음 말", { ...now, loadHang: false, loadError: undefined });
    if (!two.load || !t.fresh || t.out !== "답" || !t.text.includes("앞말") || !t.text.includes("이은 말") || !t.why.includes(why) || !sentOnce || !none || next.fresh) wrong.push({ name, two: two.load, t, sentOnce, none, next: next.why });
    return t;
  };
  await breaks("사용자가 `agy` 에서 이어 감", "differs (user text)", (id) => edit(id, (p) => { p.talk.push(["user", "터미널에서 한 말"], ["agent", "네"]); }));
  await breaks("상대가 되감음", "differs (agent text)", (id) => edit(id, (p) => { p.talk.pop(); }));
  await breaks("대화가 지워짐", "확인하지 못함", () => ({ loadError: { code: -32002, message: "no such session" } }));
  await breaks("다른 계정", "account changed", () => ({ login: "Signed in as other@example.com (Google OAuth).\n" }));
  await breaks("버전이 오름", "agy 1.6.2 -> 1.6.3", () => ({ version: "1.6.3" }));
  const hung = await breaks("이어 열기가 멈춤", "timed out", () => ({ loadHang: true }));
  const denial = { turns: [[["ask", { id: "x", name: "call_mcp_tool", rawInput: { ServerName: "elsewhere", ToolName: "t", Arguments: {} } }], ["end"]], [["say", "못 했습니다"], ["end"]]] };
  const tk = "dashboard:agy-denied";
  await say(tk, "앞말", denial);
  const denied = got("session/prompt").length === 2;
  const afterDenial = await say(tk, "다음 말");
  const tk2 = "dashboard:agy-size";
  await say(tk2, "앞말", { turns: [[["say", "답"], ["end", { noContext: true }]]] });
  const afterUnknown = await say(tk2, "다음 말");
  check("이어 쓰기: 상대 대화가 달라졌거나 열지 못하면 새 대화에 이력을 싣고 한 번만 보낸다", wrong.length === 0 && hung.ms < 30_000, { wrong, ms: hung.ms });
  check("이어 쓰기: 거부 뒤 «다시 시도하지 말라» 를 보낸 대화와 크기를 모르는 대화는 잇지 않는다", denied && afterDenial.fresh && afterDenial.why.includes("표를 내지 않음") && afterUnknown.fresh && afterUnknown.why.includes("크기를 모름"), { denied, a: afterDenial.why, u: afterUnknown.why });

  // 여는 순간의 0·앞 턴 값은 호출의 크기가 아니다 — 세면 작은 대화도 «압축» 이거나 «3배» 다.
  const tk3 = "dashboard:agy-small";
  const sized = (used: number | number[]): Record<string, unknown> => ({ turns: [[["say", "답"], ["end", { used }]]] });
  const run3: Said[] = [];
  for (const u of [10_000, 12_000, [12_500, 29_000], 29_900]) run3.push(await say(tk3, `말 ${String(u)}`, sized(u)));
  const grown = await say(tk3, "말", sized(30_100));
  const over = await say(tk3, "말", sized(8_000));
  const compacted = await say(tk3, "말", sized([8_500, 3_000]));
  const after = await say(tk3, "말");
  check("이어 쓰기: 늦게 온 0·앞 턴 값에 속지 않고, 3배를 넘거나 상대가 압축하면 새로 연다",
    run3.slice(1).every((x) => x.load) && grown.load && over.fresh && over.why.includes("10000→30100") && compacted.load && after.fresh && after.why.includes("스스로 압축함"), [...run3, grown, over, compacted, after].map((x) => x.why));
  const signedOut = await say("dashboard:agy-r", "로그아웃 뒤", { login: "Not signed in.\n", loginExit: 1 });
  check("이어 쓰기: 로그인이 풀렸으면 새로 열어 보지 않고 그대로 알린다", !signedOut.load && !signedOut.fresh && lines().flatMap((l) => (l.spawn === undefined ? [] : [l.spawn.join(" ")])).join() === "login --status" && signedOut.out === undefined && (await leftovers()).length === 0, signedOut);
  console.log = realLog;
}
done();
