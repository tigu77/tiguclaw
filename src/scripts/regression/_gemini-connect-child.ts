/** `gemini-connect` 의 자식 — 설치·로그인·상태·수명. */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadPluginModule } from "./_framework.js";
import { check, done, home, serviceStops, sleep, until, wireFrom } from "./_executor-harness.js";
import type { AuthProvider, AuthSetup, AuthSetupState } from "../../core/llm-runtime/auth-registry.js";
import { getAuthProvider } from "../../core/llm-runtime/auth-registry.js";
import { createPluginHost } from "../../core/plugins/host.js";
import { loadModelProfiles } from "../../core/settings.js";
import { translate } from "../../core/i18n.js";

const APP = fileURLToPath(new URL("../../../", import.meta.url));
const user = path.join(home, "user");
process.env.HOME = user;
if (os.homedir() !== user) throw new Error("os.homedir() does not follow HOME");
process.env.PATH = "/usr/bin:/bin";
const bin = path.join(user, ".local", "bin");
const agy = path.join(bin, "agy");
const keychain = path.join(user, "Library", "Keychains", "login.keychain-db");
mkdirSync(path.dirname(keychain), { recursive: true });
writeFileSync(keychain, "");
const FAKE = `#!/bin/sh\nexec "${process.execPath}" "${path.join(APP, "src/scripts/regression/_fake-agy.mjs")}" "$@"\n`;

const logged: string[] = [];
for (const k of ["log", "warn", "error"] as const) console[k] = (...a: unknown[]) => { logged.push(a.map(String).join(" ")); };

// ── 가짜 배포본 ───────────────────────────────────────────────────────────────
const pack = path.join(home, "pack");
mkdirSync(pack, { recursive: true });
writeFileSync(path.join(pack, "antigravity"), FAKE);
writeFileSync(path.join(pack, "other"), "x");
execFileSync("tar", ["-czf", path.join(pack, "good.tgz"), "-C", pack, "antigravity"]);
execFileSync("tar", ["-czf", path.join(pack, "empty.tgz"), "-C", pack, "other"]);
const signer = path.join(pack, "codesign");
writeFileSync(signer, `#!/bin/sh\n[ ! -f "${pack}/bad-sign" ]\n`);
chmodSync(signer, 0o755);
interface Server { full?: boolean; body?: Buffer; sha?: string; url?: string; cut?: boolean; hang?: boolean; status?: number; before?: () => void }
let server: Server = {};
const requests: string[] = [];
globalThis.fetch = (async (u: string, init?: RequestInit) => {
  requests.push(String(u));
  const body = server.body ?? readFileSync(path.join(pack, "good.tgz"));
  if (String(u).endsWith(".json")) {
    return Response.json({ version: "1.6.3", url: server.url ?? "https://storage.googleapis.com/antigravity-public/x/cli.tar.gz", sha512: server.sha ?? createHash("sha512").update(body).digest("hex") }, { status: server.status ?? 200 });
  }
  server.before?.();
  const stream = new ReadableStream<Uint8Array>({
    start(c) {
      c.enqueue(body.subarray(0, 40));
      init?.signal?.addEventListener("abort", () => { try { c.error(new Error("aborted")); } catch { /* 이미 끝났다 */ } });
      if (server.hang === true) return;
      if (server.full === true) { c.error(Object.assign(new Error("no space"), { code: "ENOSPC" })); return; }
      if (server.cut === true) { c.error(new Error("socket hang up")); return; }
      c.enqueue(body.subarray(40));
      c.close();
    },
  });
  return new Response(stream, { headers: { "content-length": String(body.length) } });
}) as typeof fetch;

interface Waits { login: number; url: number; code: number }
interface Machine { platform: NodeJS.Platform; arch: string; musl: boolean; codesign: string }
type Conn = AuthProvider & { setup: AuthSetup; isAuthenticated(): boolean | undefined; getUsage(force?: boolean): ReturnType<NonNullable<AuthProvider["getUsage"]>>; noticed(what: "ready" | "signedOut" | "tooOld"): void; close(): Promise<void> };
const { Connection } = await loadPluginModule<{ Connection: new (host: unknown, machine?: Machine, waits?: Waits) => Conn }>("../../../plugins/antigravity/src/connect.js");
const install = await loadPluginModule<{ thisMachine(): Machine; releaseName(m: Machine): string | undefined }>("../../../plugins/antigravity/src/install.js");
const manifest = JSON.parse(readFileSync(path.join(APP, "plugins/antigravity/package.json"), "utf8")) as { tiguclaw: { needs: Parameters<typeof createPluginHost>[1]; settings: Parameters<typeof createPluginHost>[3] } };
const machine = { ...install.thisMachine(), musl: false, codesign: signer };
const make = (m: Partial<typeof machine> = {}, waits?: Waits) => new Connection(createPluginHost("antigravity", manifest.tiguclaw.needs, undefined, manifest.tiguclaw.settings), { ...machine, ...m }, waits);

const settingsFile = path.join(home, "settings.json");
const logFile = path.join(user, "log.jsonl");
type Line = { browser?: string; stdin?: string; spawn?: string[]; pid?: number; grandchild?: number };
const lines = (): Line[] => (existsSync(logFile) ? readFileSync(logFile, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l) as Line) : []);
const spawned = (): string[] => lines().flatMap((l) => (l.spawn === undefined ? [] : [l.spawn.join(" ")]));
const alive = (pid: number): boolean => { try { process.kill(pid, 0); return true; } catch { return false; } };
const left = async (): Promise<number[]> => {
  const pids = lines().flatMap((l) => [l.pid, l.grandchild]).filter((p): p is number => p !== undefined);
  await until(() => !pids.some(alive), 1_500);
  return pids.filter(alive);
};
/** 새 사용자로 되돌린다. */
const reset = (o: { agy?: boolean; signedIn?: boolean; scenario?: Record<string, unknown>; server?: Server; settings?: string } = {}): void => {
  for (const f of [bin, logFile, path.join(user, "signed-in"), path.join(user, "updated"), path.join(pack, "bad-sign"), settingsFile]) rmSync(f, { recursive: true, force: true });
  if (o.agy !== false) { mkdirSync(bin, { recursive: true }); writeFileSync(agy, FAKE); chmodSync(agy, 0o755); }
  if (o.signedIn !== false) writeFileSync(path.join(user, "signed-in"), "");
  writeFileSync(path.join(user, "scenario.json"), JSON.stringify({ stateful: true, usage: "Gemini Models\tWeekly Limit Remaining\t91%\t2027-01-01T00:00:00Z\nGemini Models\tFive Hour Limit Remaining\t78%\t2026-12-24T00:00:00Z\nClaude and GPT models\tWeekly Limit Remaining\t100%\t\n", ...o.scenario }));
  if (o.settings !== undefined) writeFileSync(settingsFile, o.settings);
  server = o.server ?? {};
  requests.length = 0;
};
type C = ReturnType<typeof make>;
const idle = async (c: C): Promise<AuthSetupState> => { await until(() => !c.setup.state().busy, 15_000); return c.setup.state(); };
const connect = async (c: C): Promise<AuthSetupState> => { c.setup.start({ sameComputer: false }); return idle(c); };
const files = (): string[] => (existsSync(bin) ? readdirSync(bin) : []);
const say = (key: string, vars?: Record<string, string>): string => translate(key, vars);

// ── 설치 ──────────────────────────────────────────────────────────────────────
{
  reset({ agy: false });
  const c = make();
  const before = c.setup.state();
  check("설치 전: 받지 않고, 무엇을 어디에 두는지와 약관을 먼저 보인다", requests.length === 0 && spawned().length === 0 && before.action === say("srv.agy.do.install") && before.notes.length === 3 && before.notes[0]!.text.includes(bin) && !before.connected && before.notes.some((n) => n.url === "https://antigravity.google/terms"), before);
  mkdirSync(path.join(bin, ".tiguclaw-agy-old"), { recursive: true });
  mkdirSync(path.join(bin, ".tiguclaw-agy-now"));
  utimesSync(path.join(bin, ".tiguclaw-agy-old"), new Date(0), new Date(0));
  c.setup.start({ sameComputer: false });
  c.setup.start({ sameComputer: false });
  const s = await idle(c);
  check("한 번 눌러 설치→등록까지 끝난다(두 번 눌러도 한 번만 받는다)", s.connected && s.tone === "good" && requests.length === 2 && statSync(agy).isFile() && (statSync(agy).mode & 0o111) !== 0 && loadModelProfiles().gemini?.pool[0]?.spec === "gemini:gemini-4-neon", { s, requests });
  check("셸 설정을 바꾸는 `agy install` 은 부르지 않고, 끝나면 임시 폴더가 없다(오래된 것도 치우고 다른 설치의 새것은 둔다)", !spawned().some((a) => a.startsWith("install")) && files().sort().join() === ".tiguclaw-agy-now,agy", { spawned: spawned(), files: files() });
}
{
  const cases: [string, Server | (() => void), string, Record<string, string>?][] = [
    ["디스크가 참(쓰기 실패를 흉내)", { full: true }, "srv.agy.noSpace", { dir: bin }],
    ["체크섬이 다름", { sha: "0".repeat(128) }, "srv.agy.verifyFailed"],
    ["체크섬이 없음", { sha: "" }, "srv.agy.downloadFailed"],
    ["받다가 끊김", { cut: true }, "srv.agy.downloadFailed"],
    ["매니페스트 오류", { status: 500 }, "srv.agy.downloadFailed"],
    ["선언 밖 주소", { url: "https://evil.example/cli.tar.gz" }, "srv.agy.downloadFailed"],
    ["같은 호스트의 다른 버킷", { url: "https://storage.googleapis.com/antigravity-public/../evil/cli.tar.gz" }, "srv.agy.downloadFailed"],
    ["압축 안에 프로그램이 없음", { body: readFileSync(path.join(pack, "empty.tgz")) }, "srv.agy.verifyFailed"],
    ["압축이 아님", { body: Buffer.alloc(100, 1) }, "srv.agy.verifyFailed"],
    ...(process.platform === "darwin" ? [["서명이 다름", () => writeFileSync(path.join(pack, "bad-sign"), ""), "srv.agy.verifyFailed"] as [string, () => void, string]] : []),
  ];
  const wrong: unknown[] = [];
  for (const [name, how, key, vars] of cases) {
    reset({ agy: false, ...(typeof how === "function" ? {} : { server: how }) });
    if (typeof how === "function") how();
    const c = make();
    const s = await connect(c);
    const bad = s.message !== say(key, vars) || s.tone !== "bad" || files().length > 0 || spawned().length > 0 || s.action !== say("srv.agy.do.install") || existsSync(settingsFile);
    reset({ agy: false });
    const again = await connect(c);
    if (bad || !again.connected) wrong.push({ name, s, again });
  }
  check(`설치 실패 ${cases.length}가지: 실행하지 않고, 남는 것이 없고, 다시 누르면 된다`, wrong.length === 0, wrong);

  reset({ agy: false, server: { before: () => { writeFileSync(agy, "사용자 것"); } } });
  const raced = await connect(make());
  check("받는 사이 생긴 파일은 덮지 않는다", raced.message === say("srv.agy.occupied", { file: agy }) && readFileSync(agy, "utf8") === "사용자 것" && files().join() === "agy", { raced, files: files() });
  reset({ agy: false });
  mkdirSync(bin, { recursive: true });
  symlinkSync("/no/such/file", agy);
  const link = await connect(make());
  check("그 자리에 실행할 수 없는 것이 이미 있으면 받지 않고 알린다(끊어진 링크 포함)", link.message === say("srv.agy.occupied", { file: agy }) && requests.length === 0, { link, requests });
  if (process.getuid?.() !== 0) {
    reset({ agy: false });
    mkdirSync(bin, { recursive: true });
    chmodSync(bin, 0o500);
    const ro = await connect(make());
    chmodSync(bin, 0o700);
    check("쓸 수 없는 폴더면 어디인지 알리고 받지 않는다", ro.message === say("srv.agy.noWrite", { dir: bin }) && requests.length === 0, ro);
  }
  reset({ agy: false, server: { hang: true } });
  const c = make();
  c.setup.start({ sameComputer: false });
  await until(() => requests.length === 2);
  await until(() => (c.setup.state().percent ?? 0) > 0);
  const mid = c.setup.state();
  c.setup.cancel();
  const cancelled = await idle(c);
  check("받는 중 취소: 진행률이 보이고, 취소하면 남는 것이 없다", mid.busy && mid.action === undefined && mid.percent !== undefined && cancelled.message === say("srv.agy.cancelled") && files().length === 0, { mid, cancelled, files: files() });

  const names = (["darwin", "linux", "win32"] as const).flatMap((platform) => ["arm64", "x64"].map((arch) => install.releaseName({ ...machine, platform, arch })));
  check("OS·CPU 별 공식 배포본 이름", names.join() === "darwin_arm64,darwin_amd64,linux_arm64,linux_amd64,windows_arm64,windows_amd64" && install.releaseName({ ...machine, platform: "linux", musl: true }) === undefined && install.releaseName({ ...machine, platform: "freebsd" }) === undefined && install.releaseName({ ...machine, arch: "ia32" }) === undefined, names);
  reset({ agy: false });
  const none = await connect(make({ arch: "ia32" }));
  check("배포본이 없는 컴퓨터면 받지 않고 알린다", none.message === say("srv.agy.noRelease") && requests.length === 0, none);
}

// ── 이미 설치한 사람 · 버전 ───────────────────────────────────────────────────
{
  reset();
  const c = make();
  const s0 = c.setup.state();
  const s = await connect(c);
  check("이미 설치·로그인했으면 받지도 로그인하지도 않고 등록만 한다", s0.action === say("srv.agy.do.connect") && s.connected && requests.length === 0 && !spawned().some((a) => a.startsWith("login") && a !== "login --status"), { s0, s, spawned: spawned() });
  reset({ scenario: { version: "1.5.0" } });
  const old = make();
  const need = await connect(old);
  const quiet = !spawned().includes("update");
  const updated = await connect(old);
  check("낮은 버전은 묻지 않고 바꾸지 않는다 — «업데이트하고 연결» 을 누르면 공식 update 뒤 이어 간다", need.message === say("srv.agy.needsUpdate") && need.action === say("srv.agy.do.update") && quiet && updated.connected && spawned().includes("update"), { need, updated });
  reset({ scenario: { version: "1.5.0", updateFails: true } });
  const stuck = make();
  await connect(stuck);
  const failed = await connect(stuck);
  reset({ scenario: { versionHang: true } });
  const slow = make();
  slow.setup.start({ sameComputer: false });
  await until(() => spawned().includes("--version"));
  slow.setup.cancel();
  const stopped = await idle(slow);
  reset({ scenario: { versionExit: 1 } });
  const unread = await connect(make());
  check("버전을 못 읽었거나 취소한 것은 «낮은 버전» 이 아니다", stopped.message === say("srv.agy.cancelled") && stopped.action === say("srv.agy.do.connect") && unread.message === say("srv.agy.connectFailed") && unread.action === say("srv.agy.do.connect"), { stopped, unread });
  check("업데이트가 안 되면 터미널 명령을 알린다", failed.message === say("srv.agy.updateFailed") && failed.command === `${agy} update` && !failed.connected, failed);
  for (const [name, config, key] of [["API 키", { modelProvider: "gemini-api" }, "srv.agy.notSubscription"], ["Google Cloud", { gcp: "p" }, "srv.agy.notSubscription"]] as const) {
    reset({ scenario: { config } });
    const r = await connect(make());
    check(`${name} 방식이면 등록하지 않고 알린다`, r.message === say(key) && !r.connected && !existsSync(settingsFile), r);
  }
  reset({ scenario: { login: "Signed in with an API key.\n" } });
  const key = await connect(make());
  check("Google 로그인이 아니면 로그인을 바꾸지 않고 알린다", key.message === say("srv.agy.notGoogleLogin") && !spawned().includes("login --no-browser"), { key, spawned: spawned() });
  if (process.platform === "darwin") {
    reset({ agy: false });
    rmSync(keychain);
    const r = await connect(make());
    writeFileSync(keychain, "");
    check("키체인 파일이 없으면 받지도 띄우지도 않는다", r.message === say("srv.agy.noKeychain") && requests.length === 0 && spawned().length === 0, r);
  }
}

// ── 로그인 — 같은 컴퓨터면 저절로, 다른 기기면 코드로 ─────────────────────────
{
  const LOGIN = "login --no-browser";
  const logins = (): string[] => spawned().filter((a) => a.startsWith("login") && a !== "login --status");
  const toUrl = async (c: C, sameComputer: boolean): Promise<AuthSetupState> => { c.setup.start({ sameComputer }); await until(() => c.setup.state().openUrl !== undefined); return c.setup.state(); };
  const toCode = (c: C): Promise<AuthSetupState> => toUrl(c, false);

  reset({ signedIn: false, scenario: { browserMs: 1_500 } });
  const b = make();
  const auto = await toUrl(b, true);
  b.setup.paste("good-code"); // 코드 칸이 없는 방식 — 넘기지 않는다.
  const autoDone = await idle(b);
  check("같은 컴퓨터: `agy login` 을 띄워 주소 버튼만 보이고(코드 칸 없음), 구글 로그인이 끝나면 저절로 등록까지 끝난다", auto.openUrl?.includes("localhost%3A43123") === true && auto.pasteHint === undefined && auto.message === say("srv.agy.step.browser") && auto.notes.length === 1 && auto.notes[0]!.text === say("srv.agy.note.localhost", { command: `${agy} login` }) && autoDone.connected && b.isAuthenticated() === true && logins().join() === "login" && !lines().some((l) => l.stdin !== undefined) && (await left()).length === 0, { auto, autoDone, logins: logins() });

  reset({ signedIn: false, scenario: { loginFlow: "switches" } });
  const sw = make();
  const first = await toUrl(sw, true);
  await until(() => sw.setup.state().pasteHint !== undefined);
  const second = sw.setup.state();
  sw.setup.paste("good-code");
  const swDone = await idle(sw);
  check("agy 가 도중에 코드 방식으로 바꾸면 새 주소와 코드 칸으로 따라간다(옛 주소가 남지 않는다)", first.pasteHint === undefined && second.openUrl !== first.openUrl && second.message === say("srv.agy.step.paste") && swDone.connected, { first, second, swDone });

  reset({ signedIn: false });
  const p = make();
  const link = await toCode(p);
  const reread = p.setup.state(); // 새로고침한 화면이 읽는 것
  p.setup.paste("  good-code\n");
  const checking = p.setup.state();
  const pasted = await idle(p);
  check("다른 기기: 주소와 코드 칸이 함께 나오고(방식을 고르는 버튼 없음), 새로고침해도 그대로이며, 코드로 등록까지 끝난다", link.openUrl?.startsWith("https://accounts.google.com/") === true && link.pasteHint === say("srv.agy.pasteHint") && link.message === say("srv.agy.step.paste") && link.notes.length === 0 && !("pasteAction" in link) && JSON.stringify(reread) === JSON.stringify(link) && pasted.connected && pasted.openUrl === undefined && p.isAuthenticated() === true && logins().join() === LOGIN && (await left()).length === 0, { link, pasted, logins: logins() });
  check("코드를 넘기면 확인하는 동안 주소와 칸을 거둔다(두 번 보내지 않게)", checking.busy && checking.message === say("srv.agy.step.code") && checking.openUrl === undefined && checking.pasteHint === undefined, checking);

  // ★`agy -p` 는 로그아웃 상태에서 스스로 로그인 창을 연다 — 우리 것까지 창이 둘이 되고, 그 창의 코드는 우리 로그인에서 쓸 수 없다(2026-12-24).
  const windows = (): string[] => lines().flatMap((l) => (l.browser === undefined ? [] : [l.browser]));
  reset({ signedIn: false, scenario: { browserMs: 400 } });
  const once = await (async () => { const c = make(); c.setup.start({ sameComputer: true }); return idle(c); })();
  const opened = windows();
  reset({ signedIn: false });
  const far = make();
  await toCode(far);
  far.setup.paste("WRONG-CODE");
  await idle(far);
  const failedOpens = windows();
  const around = spawned();
  reset({ signedIn: false, settings: JSON.stringify({ models: { providers: { gemini: { adapter: "plugin:antigravity" } }, profiles: { gemini: { pool: ["gemini:gemini-4-neon"] } } } }) });
  const card = make();
  await card.getUsage(true);
  check("구글 창은 로그인 한 번에 하나다 — 로그인 확인이 끝나기 전에는 `agy` 의 다른 명령을 띄우지 않는다(시작·코드 실패 뒤·카드 열기)", once.connected && opened.join() === "login" && failedOpens.length === 0 && around.join() === "--version,login --status,login --no-browser,login --status" && windows().length === 0 && spawned().join() === "login --status" && card.isAuthenticated() === false, { once, opened, failedOpens, around, card: spawned() });

  // 확인 뒤 그 짧은 사이에 로그아웃해도 — 표준 입력이 /dev/null 이 아니면 창을 열지 않고 바로 실패한다.
  reset({ signedIn: false });
  const { checkPlan, checkHook } = await loadPluginModule<Record<"checkPlan" | "checkHook", (a: unknown, b: unknown, c?: AbortSignal) => Promise<{ reason: string } | undefined>>>("../../../plugins/antigravity/src/preflight.js");
  const raw = { file: agy, cwd: home, env: { HOME: user, PATH: process.env.PATH } };
  const none = AbortSignal.timeout(10_000);
  const lateOut = [await checkPlan(raw, none), await checkHook(raw, home, none)];
  check("로그아웃 상태에서 `agy -p` 가 돌더라도 구글 창을 열게 하지 않는다", lateOut.every((r) => r !== undefined) && windows().length === 0 && spawned().length === 2 && !none.aborted, { lateOut, windows: windows() });

  // 어떤 순서로 눌러도 — 같은 컴퓨터에서 시작한 로그인은 코드 방식이 되지 않고, 앞 시도의 주소가 남지 않는다.
  // (2026-12-24: 같은 컴퓨터에서 눌렀는데 코드 화면이 나온 까닭은 위의 `agy -p` 였다.)
  const orders: unknown[] = [];
  for (const [name, before] of [
    ["취소하고 바로 또 누름", async (c: C) => { await toUrl(c, true); c.setup.cancel(); c.setup.start({ sameComputer: true }); }],
    ["취소하고 다시", async (c: C) => { await toUrl(c, true); c.setup.cancel(); }],
    ["다른 기기에서 하던 것을 취소하고", async (c: C) => { await toCode(c); c.setup.start({ sameComputer: true }); c.setup.cancel(); }],
    ["다른 기기에서 코드가 틀린 뒤", async (c: C) => { await toCode(c); c.setup.paste("WRONG-CODE"); }],
  ] as const) {
    reset({ signedIn: false });
    const c = make();
    await before(c);
    const gone = c.setup.state(); // 정리되는 중이어도
    await idle(c);
    const rest = c.setup.state();
    const n = logins().length;
    const now = await toUrl(c, true);
    const mine = logins().slice(n);
    c.setup.cancel();
    await idle(c);
    if (gone.openUrl !== undefined || gone.pasteHint !== undefined || rest.openUrl !== undefined || mine.join() !== "login" || now.pasteHint !== undefined || now.openUrl?.includes("localhost%3A43123") !== true || !now.openUrl.endsWith(`SECRET-STATE-${n + 1}`)) orders.push({ name, gone, rest, mine, now });
  }
  check("같은 컴퓨터에서는 취소·실패·다른 기기의 시도 뒤 어떤 순서로 눌러도 `--no-browser` 가 돌지 않고, 앞 시도의 주소가 화면에 남지 않는다", orders.length === 0, orders);

  // 전달 — 구글이 주는 모양 그대로 agy 의 표준 입력에 한 줄로 닿는가(값은 지어낸 것).
  const sent: unknown[] = [];
  for (const [typed, want] of [["4/0AbC-d_E%2F==", "4/0AbC-d_E%2F==\n"], [" 4/0Ab\r\nCd \n", "4/0AbCd\n"], ["https://antigravity.google/oauth-callback?state=a&code=4%2F0AbC&scope=x%20y", "https://antigravity.google/oauth-callback?state=a&code=4%2F0AbC&scope=x%20y\n"]] as const) {
    reset({ signedIn: false });
    const c = make();
    await toCode(c);
    c.setup.paste(typed);
    c.setup.paste("두 번째");
    await idle(c);
    const got = lines().flatMap((l) => (l.stdin === undefined ? [] : [l.stdin]));
    if (JSON.stringify(got) !== JSON.stringify([want])) sent.push({ typed, got });
  }
  check("붙여넣은 코드·콜백 주소는 앞뒤 공백과 줄바꿈만 떼고 그대로 한 번 넘긴다", sent.length === 0, sent);

  // 앞 시도의 탭에서 받은 코드.
  reset({ signedIn: false });
  const w = make();
  const one = await toCode(w);
  w.setup.cancel();
  await idle(w);
  const between = w.setup.state();
  const two = await toCode(w);
  w.setup.paste("good-code-1");
  const wrong = await idle(w);
  await toCode(w);
  w.setup.paste("good-code-3");
  const fixed = await idle(w);
  const why = say("srv.agy.said", { text: 'Error: token exchange failed: oauth2: "invalid_grant" "Malformed auth code."' });
  check("새로 시작하면 주소도 새것이고 앞 시도의 코드는 안 된다 — 까닭·agy 가 말한 이유·다시 시작·터미널 방법을 주고, 새 코드로는 된다", between.openUrl === undefined && one.openUrl !== two.openUrl && wrong.tone === "bad" && wrong.message === `${say("srv.agy.codeFailed")} ${why}` && wrong.command === `${agy} login` && !wrong.connected && wrong.action === say("srv.agy.do.connect") && fixed.connected && fixed.message?.includes("invalid_grant") === false, { one, two, wrong, fixed });
  check("실패한 로그인은 어느 방식이 어떻게 끝났는지 로그에 남는다", logged.some((l) => l.includes("asked=code flow=code codeSent=true stopped=false exit=1") && l.includes("invalid_grant")), logged.slice(-4));

  // 가림 — agy 가 코드·주소·계정을 되풀이해 말해도 화면과 로그에 나가지 않는다.
  reset({ signedIn: false, scenario: { codeError: "Error: Post https://oauth2.googleapis.com/token?code=TYPED-1 for someone@example.com: connection refused\nrejected TYPED-1\nya29.a0AfH6SMBxLongTokenValue1234567890\n" } });
  const leak = make();
  await toCode(leak);
  leak.setup.paste("TYPED-1");
  const hid = await idle(leak);
  const { reasonFrom } = await loadPluginModule<{ reasonFrom(line: string, code?: string): string | undefined }>("../../../plugins/antigravity/src/connect.js");
  const table = [
    ["Error: login cancelled", "Error: login cancelled"], ["\u001b[31mTemporary network error while exchanging authorization code. Please try again.\u001b[0m", "Temporary network error while exchanging authorization code. Please try again."],
    ["Post https://a.example/x?code=1 failed", "Post [url] failed"], ["account me@x.kr is not eligible", "account [account] is not eligible"],
    ["account me%40x.kr is not eligible", "account [account] is not eligible"], ["}", undefined], ["code=abc", undefined], ["state: xyz", undefined], ["Signed in as Someone", undefined], ["got 4/0AfJohXnABCDEFGH1", undefined], ["x".repeat(45), undefined], ["", undefined],
  ].filter(([a, b]) => reasonFrom(a!) !== b);
  check("agy 의 말은 주소·계정을 가리고 코드·토큰일 수 있는 줄은 버린다", hid.message === say("srv.agy.codeFailed") && table.length === 0, { hid, table });

  reset({ signedIn: false, scenario: { loginFlow: "asksAgain" } });
  const again = make({}, { login: 60_000, url: 30_000, code: 300 });
  await toCode(again);
  again.setup.paste("WRONG-CODE");
  const stuck = await idle(again);
  check("틀린 코드에 agy 가 끝나지 않고 다시 물어도 «확인하는 중» 에 멈춰 있지 않는다", stuck.message === say("srv.agy.codeFailed") && stuck.action === say("srv.agy.do.connect") && (await left()).length === 0, stuck);

  reset({ signedIn: false });
  const slow = make({}, { login: 700, url: 30_000, code: 30_000 });
  await toCode(slow);
  const late = await idle(slow);
  reset({ signedIn: false, scenario: { loginUrl: null } });
  const silent = await connect(make({}, { login: 60_000, url: 300, code: 30_000 }));
  reset({ signedIn: false, scenario: { loginFlow: "fail" } });
  const died = await connect(make());
  check("시한: 코드를 안 넣으면 멈추고, 주소가 안 나오거나 바로 끝나면 각각 그렇게 말한다", late.message === say("srv.agy.signInTimeout") && late.action !== undefined && silent.message === say("srv.agy.noSignInPage") && died.message === say("srv.agy.signInFailed") && logged.some((l) => l.includes("flow=none") && l.includes("exit=1")) && (await left()).length === 0, { late, silent, died });

  for (const bad of ["https://evil.example/login", "http://accounts.google.com/o/oauth2/auth", "https://accounts.google.com.evil.example/x"]) {
    reset({ signedIn: false, scenario: { loginUrl: bad } });
    const e = make();
    e.setup.start({ sameComputer: false });
    await until(() => spawned().includes(LOGIN));
    await sleep(400);
    const shown = e.setup.state();
    e.setup.cancel();
    await idle(e);
    check(`구글의 https 주소가 아니면 화면에 내지 않는다: ${bad}`, shown.busy && shown.openUrl === undefined && shown.pasteHint === undefined, shown);
  }

  reset({ signedIn: false, scenario: { loginGrandchild: true } });
  const h = make();
  await toCode(h);
  await until(() => lines().some((l) => l.grandchild !== undefined));
  h.setup.start({ sameComputer: false });
  await sleep(100);
  const same = logins().length;
  h.setup.cancel();
  const off = await idle(h);
  check("로그인 중 다시 눌러도 하나뿐이고, 취소하면 손자까지 남지 않는다", same === 1 && off.message === say("srv.agy.cancelled") && !off.connected && (await left()).length === 0, { same, off });

  check("주소·코드·계정이 로그에 없다", !logged.some((l) => /SECRET-STATE|good-code|WRONG-CODE|TYPED-1|ya29|someone@example|4\/0A/.test(l)) && logged.every((l) => !l.includes("accounts.google.com")), logged.slice(-5));
}

// ── 데몬이 정리 없이 끝남 ─────────────────────────────────────────────────────
{
  reset({ signedIn: false });
  const listeners = process.listenerCount("exit");
  const c = make();
  c.setup.start({ sameComputer: false });
  await until(() => spawned().includes("login --no-browser"));
  c.setup.cancel();
  await idle(c);
  const leaked = process.listenerCount("exit") - listeners;
  rmSync(logFile);
  const crash = path.join(home, "crash.mts");
  writeFileSync(crash, `const { Connection } = await import(${JSON.stringify(new URL("../../../plugins/antigravity/src/connect.ts", import.meta.url).href)});
const host = { settings: { agyPath: ${JSON.stringify(agy)} }, dataDir: ${JSON.stringify(path.join(home, "crash"))}, connectedModel: () => undefined, log: () => {}, fetch };
const c = new Connection(host);
c.setup.start({ sameComputer: true });
// 주소까지 받은 뒤에 끝낸다 — 그 전이면 가짜가 깨진 파이프에 쓰다가 스스로 죽어 검사가 헛돈다.
setInterval(() => { if (c.setup.state().openUrl !== undefined) process.exit(1); }, 50);
`);
  let code: unknown = 0;
  try { execFileSync(process.execPath, ["--import", "tsx", crash], { cwd: APP, stdio: "ignore", timeout: 60_000 }); } catch (e) { code = (e as { status?: unknown }).status; }
  const started = spawned().includes("login");
  const after = await left();
  check("데몬이 정리 없이 끝나도 로그인 자식이 남지 않고, 취소하면 종료 처리도 풀린다", code === 1 && started && after.length === 0 && leaked === 0, { code, started, after, leaked });
}

// ── 상태·한도 ─────────────────────────────────────────────────────────────────
{
  reset();
  const c = make();
  const none = await c.getUsage();
  c.setup.state();
  check("연결 전에는 화면을 열어도 아무것도 띄우지 않고 «모름» 이다", none === undefined && c.isAuthenticated() === undefined && spawned().length === 0, spawned());
  await connect(c);
  const again = make(); // 데몬을 다시 띄운 뒤
  const unknown = again.isAuthenticated();
  rmSync(logFile);
  const u = await again.getUsage();
  await again.getUsage();
  check("연결된 뒤 한도를 한 번 물으면 그때 «인증됨» 이 되고 5분은 다시 묻지 않는다", unknown === undefined && again.isAuthenticated() === true && spawned().join() === "login --status,usage" && u?.windows.map((x) => `${x.windowSeconds}:${x.remainingPercent}`).join() === "18000:78,604800:91" && u.windows[0]!.resetAt === Date.parse("2026-12-24T00:00:00Z"), { u, spawned: spawned() });
  rmSync(path.join(user, "signed-in"));
  writeFileSync(path.join(user, "scenario.json"), JSON.stringify({ stateful: true, usageExit: 1 }));
  await again.getUsage(true);
  const out = again.setup.state();
  check("로그아웃돼 있으면 «미인증» 과 «다시 로그인» 이다", again.isAuthenticated() === false && out.connected && out.action === say("srv.agy.do.signIn") && out.notes.length === 0, out);
  // 대화 턴이 알게 된 것 — 안내 문장이 가리키는 버튼이 이미 연결된 사람에게도 있어야 한다.
  again.noticed("ready");
  const ready = [again.isAuthenticated(), again.setup.state().action];
  again.noticed("tooOld");
  const old = again.setup.state();
  reset({ scenario: { version: "1.5.0" }, settings: readFileSync(settingsFile, "utf8") });
  const renewed = await connect(again);
  again.noticed("signedOut");
  const lost = again.setup.state();
  check("연결된 뒤 턴이 낮은 버전·로그아웃을 만나면 «업데이트하고 연결»·«다시 로그인» 이 보이고, 업데이트까지 된다", JSON.stringify(ready) === "[true,null]" && old.connected && old.action === say("srv.agy.do.update") && renewed.connected && renewed.action === undefined && spawned().includes("update") && lost.action === say("srv.agy.do.signIn") && lost.message === undefined && again.isAuthenticated() === false, { ready, old, renewed, lost });
  // 한도를 묻는 사이 작업을 시작했다 — 늦게 온 «로그아웃» 이 도는 안내를 지우지 않는다.
  reset({ signedIn: false, scenario: { statusMs: 1_500 }, settings: readFileSync(settingsFile, "utf8") });
  const late = make();
  const asking = late.getUsage(true);
  await until(() => spawned().includes("login --status"));
  late.setup.start({ sameComputer: false });
  await asking;
  const during = late.setup.state();
  late.setup.cancel();
  await idle(late);
  check("한도 조회 중 작업을 시작하면 늦게 온 조회 결과가 진행 안내를 지우지 않는다", during.busy && during.message !== undefined, during);
  // 실패한 뒤 터미널에서 풀고 대화에 성공했다.
  reset({ scenario: { version: "1.5.0" }, settings: readFileSync(settingsFile, "utf8") });
  const fixed = make();
  const bad = await connect(fixed);
  fixed.noticed("ready");
  check("실패 뒤 대화에 성공하면 옛 실패 문장이 남지 않는다", bad.tone === "bad" && fixed.setup.state().message === undefined && fixed.setup.state().action === undefined, { bad, now: fixed.setup.state() });
  reset({ scenario: { usageHang: true }, settings: readFileSync(settingsFile, "utf8") });
  const closing = make();
  const asked = [closing.getUsage(), closing.getUsage(true)];
  await until(() => spawned().includes("usage"));
  await closing.close();
  const running = lines().flatMap((l) => (l.pid !== undefined && alive(l.pid) ? [l.pid] : []));
  await Promise.all(asked);
  check("한도를 묻는 중 끄면 그 자식까지 끝난 뒤 돌아온다(동시에 물어도 하나)", running.length === 0 && spawned().filter((a) => a === "usage").length === 1, { running, spawned: spawned() });
  const { ok, message: text } = again.setup.disconnect();
  check("해제: 등록만 풀고 agy 는 그대로 둔다", ok && text === say("srv.agy.disconnected") && !again.setup.state().connected && existsSync(agy) && !spawned().some((a) => a.includes("logout")), text);
}
{
  const broken = "{ 깨짐";
  reset({ settings: broken });
  const r = await connect(make());
  const cut = make().setup.disconnect();
  check("설정 파일이 깨졌으면 해제도 «됐다» 고 하지 않는다", !cut.ok && cut.message === say("srv.agy.settingsBroken"), cut);
  check("설정 파일이 깨졌으면 쓰지 않고 알린다", r.message === say("srv.agy.settingsBroken") && readFileSync(settingsFile, "utf8") === broken, r);
}

// ── 플러그인 끄기·켜기 ────────────────────────────────────────────────────────
{
  reset({ signedIn: false, scenario: { loginGrandchild: true } });
  const w1 = await wireFrom(path.join(APP, "plugins"), "antigravity", false);
  const a = getAuthProvider("gemini")!;
  a.setup!.start({ sameComputer: false });
  await until(() => lines().some((l) => l.grandchild !== undefined));
  await w1.dispose();
  const gone = getAuthProvider("gemini") === undefined;
  const none = await left();
  a.setup!.start({ sameComputer: false });
  const dead = !a.setup!.state().busy;
  const w2 = await wireFrom(path.join(APP, "plugins"), "antigravity", false);
  const b = getAuthProvider("gemini");
  reset();
  b?.setup?.start({ sameComputer: false });
  await until(() => b?.setup?.state().busy === false, 15_000);
  check("끄면 등록이 풀리고 자식이 남지 않으며 옛 것은 시작하지 않는다 — 다시 켜면 새 것으로 연결된다", gone && none.length === 0 && dead && b !== undefined && b !== a && b.setup!.state().connected, { gone, none, dead, b: b?.setup?.state(), stops: serviceStops.length });
  await w2.dispose();
}
done();
