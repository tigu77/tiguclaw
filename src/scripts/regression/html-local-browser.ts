/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * 회귀: **같은 컴퓨터의 HTML 원본만 기본 웹 브라우저로 한 번** (2026-12-30 — 설계 docs/decisions/2026-12-30-html-direct-open.md §9).
 *  ① 이 컴퓨터의 브라우저가 건 연결인가(`fromLocalBrowser`) — 조회 명령은 가짜 ② 기본 브라우저 알아내기와 여는 명령의 답 ③ 대시보드 → 브리지 배선은 진짜 서버로
 *  화면의 갈래(새 탭·한 번·모름)는 `file-actions-menu` 가 본다. 등급: **동작** — 진짜 브라우저·SSH 터널은 여기서 못 본다.
 */
import { EventEmitter } from "node:events";
import { spawn, type execFile } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { assert, assertIsolated, loadPluginModule, skip, type Assertion, type RegressionCheck } from "./_framework.js";

const CHROME = "/Applications/Google Chrome.app";
const HELPER = CHROME + "/Contents/Frameworks/Google Chrome Framework.framework/Versions/1/Helpers/Google Chrome Helper.app/Contents/MacOS/Google Chrome Helper";
const WEBKIT = "/System/Library/Frameworks/WebKit.framework/Versions/A/XPCServices/com.apple.WebKit.Networking.xpc/Contents/MacOS/com.apple.WebKit.Networking";
const MAC_UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Chrome/147.0.0.0";
const row = (pid: number, name: string): string => `p${String(pid)}\nf30\nn${name}\n`;
const MINE = "127.0.0.1:51000->127.0.0.1:3000";

type Answer = { out?: string; err?: boolean; spawnFails?: boolean; hold?: () => void };
/** 가짜 `execFile` — 명령 이름으로 답을 고른다. 부른 것은 순서대로 남는다. */
const fakeRun = (answers: Record<string, Answer>, calls: unknown[][] = []) =>
  ((cmd: string, args: string[], opts: any, done: (e: Error | null, out: string) => void) => {
    calls.push([cmd, args, opts.timeout]);
    const a = answers[path.basename(cmd)] ?? {};
    const child = Object.assign(new EventEmitter(), { pid: a.spawnFails ? undefined : 7 });
    queueMicrotask(() => { a.hold?.(); done(a.err || a.spawnFails ? new Error("failed") : null, a.out ?? ""); });
    return child;
  }) as unknown as typeof execFile;

const freePort = (): Promise<number> => new Promise((ok) => { const s = net.createServer().listen(0, "127.0.0.1", () => { const { port } = s.address() as net.AddressInfo; s.close(() => ok(port)); }); });

export const check: RegressionCheck = {
  name: "html-local-browser",
  guards: "SSH 터널·중계·휴대폰에서 HTML 을 눌렀는데 티구클로가 도는 컴퓨터의 브라우저가 열리는 것, 열렸는지 모를 때 열렸다고 하는 것, HTML 연결 앱(편집기)이 열리는 것",
  run: async (): Promise<Assertion[]> => {
    assertIsolated();
    const out: Assertion[] = [];
    const eq = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);

    // ── ① 연결 상대 ──
    const { fromLocalBrowser } = await loadPluginModule<{ fromLocalBrowser: (req: any, platform?: NodeJS.Platform, run?: typeof execFile) => Promise<boolean> }>("../../../packages/dashboard/local-browser.ts");
    const sock = (o: Record<string, unknown> = {}): Record<string, unknown> => ({ remoteAddress: "127.0.0.1", remotePort: 51000, localAddress: "127.0.0.1", localPort: 3000, destroyed: false, ...o });
    const judge = async (o: { listing?: Answer; program?: Answer; browser?: Answer; ua?: string | undefined; socket?: Record<string, unknown>; platform?: NodeJS.Platform; calls?: unknown[][] } = {}): Promise<boolean> =>
      fromLocalBrowser({ headers: { "user-agent": "ua" in o ? o.ua : MAC_UA }, socket: o.socket ?? sock() }, o.platform ?? "darwin",
        fakeRun({ lsof: o.listing ?? { out: row(41, MINE) + row(9, "127.0.0.1:3000->127.0.0.1:51000") }, ps: o.program ?? { out: HELPER + "\n" }, osascript: o.browser ?? { out: CHROME + "\n" } }, o.calls));
    const calls: unknown[][] = [];
    const yes = {
      chrome: await judge({ calls }), webkit: await judge({ program: { out: WEBKIT + "\n" } }), webkitOtherDefault: await judge({ program: { out: WEBKIT }, browser: { err: true } }),
      mapped: await judge({ socket: sock({ remoteAddress: "::ffff:127.0.0.1", localAddress: "::ffff:127.0.0.1" }) }), v6: await judge({ socket: sock({ remoteAddress: "::1", localAddress: "::1" }), listing: { out: row(41, "[::1]:51000->[::1]:3000") } }),
      lan: await judge({ socket: sock({ remoteAddress: "192.168.0.5", localAddress: "192.168.0.5" }), listing: { out: row(41, "192.168.0.5:51000->192.168.0.5:3000") } }), samePidTwice: await judge({ listing: { out: row(41, MINE) + `f31\nn${MINE}\n` } }),
    };
    out.push(assert("★★이 컴퓨터의 기본 브라우저나 시스템 WebKit 이 건 연결이면 로컬이다(IPv4 매핑·IPv6·자기 LAN 주소 포함) — 조회마다 시한이 있고 여는 명령은 부르지 않는다",
      Object.values(yes).every((v) => v) && eq(calls.map((c) => [c[0], c[2]]), [["/usr/sbin/lsof", 2000], ["osascript", 2000], ["/bin/ps", 2000]]) && eq((calls[2]?.[1] as string[]).at(-1), "41"), { yes, calls }));
    const gone = sock();
    const no = {
      sshd: await judge({ program: { out: "/usr/libexec/sshd-session" } }), relay: await judge({ program: { out: "node" } }), otherBrowser: await judge({ program: { out: "/Applications/Firefox.app/Contents/MacOS/firefox" } }), iterm: await judge({ program: { out: "/Applications/iTerm.app/Contents/MacOS/iTerm2" } }),
      prefix: await judge({ program: { out: "/Applications/Google Chrome.app.evil/x" } }), fakeWebkit: await judge({ program: { out: "/Users/x/System" + WEBKIT } }), simulator: await judge({ program: { out: "/Library/Developer/CoreSimulator" + WEBKIT } }),
      hidden: await judge({ listing: { err: true } }), serverSide: await judge({ listing: { out: row(41, "127.0.0.1:3000->127.0.0.1:51000") } }), otherPort: await judge({ listing: { out: row(41, "127.0.0.1:51000->127.0.0.1:3001") } }), otherHost: await judge({ listing: { out: row(41, "127.0.0.1:51000->10.0.0.2:3000") } }), longer: await judge({ listing: { out: row(41, MINE + "1") } }),
      two: await judge({ listing: { out: row(41, MINE) + row(42, MINE) } }), lsofMissing: await judge({ listing: { spawnFails: true } }), psFails: await judge({ program: { err: true } }), lsofCut: await judge({ listing: { err: true, out: row(41, MINE) } }), psCut: await judge({ program: { err: true, out: HELPER } }), noDefault: await judge({ browser: { err: true } }), junkDefault: await judge({ browser: { out: "undefined" } }), emptyDefault: await judge({ browser: { out: "" }, program: { out: "/bin/sh" } }),
      closed: await judge({ socket: gone, program: { out: HELPER, hold: () => { gone.destroyed = true; } } }),
      android: await judge({ ua: "Mozilla/5.0 (Linux; Android 16; Pixel 10) Chrome/147.0.0.0 Mobile" }), noUa: await judge({ ua: undefined }), win32: await judge({ platform: "win32" }), linux: await judge({ platform: "linux" }),
    };
    out.push(assert("★★확실하지 않으면 로컬이 아니다 — 터널·중계 프로세스 · 기본이 아닌 브라우저 · 상대를 못 찾음·둘·서버 쪽 줄·주소나 포트 하나만 같음 · 조회 실패(글이 나오다 만 것도) · 기본 브라우저 모름 · 조회 중 끊김 · 휴대폰 사용자 에이전트 · macOS 아님", Object.values(no).every((v) => !v), no));

    // ── ② 여는 명령 ──
    const { defaultBrowserApp, openInBrowser } = await import("../../core/open-home-directory.js");
    const opens: unknown[][] = [];
    const open = (a: Answer): Promise<string> => openInBrowser("/w/보고서.html", CHROME, fakeRun({ open: a }, opens));
    const told = [await open({}), await open({ err: true }), await open({ spawnFails: true })];
    const app = [await defaultBrowserApp(fakeRun({ osascript: { out: CHROME + "\n" } })), await defaultBrowserApp(fakeRun({ osascript: { err: true, out: CHROME } })), await defaultBrowserApp(fakeRun({ osascript: { spawnFails: true } }))];
    out.push(assert("★★기본 웹 브라우저를 지정해 한 번 연다 · 정상으로 끝났을 때만 열었다고 하고, 시작 뒤의 실패·시한은 «모른다», 시작을 못 했으면 «안 했다» 다", eq(told, ["opened", "unknown", "no"]) && eq(opens, Array(3).fill(["open", ["-a", CHROME, "/w/보고서.html"], 5000])) && eq(app, [CHROME, null, null]), { told, opens, app }));

    // ── ③ 진짜 대시보드·브리지 ──
    if (process.platform !== "darwin") { out.push(skip("대시보드에서 브리지까지", "macOS 에서만 기본 브라우저로 넘긴다")); return out; }
    const at = realpathSync(mkdtempSync(path.join(tmpdir(), "html-browser-")));
    const home = path.join(at, "home"), bin = path.join(at, "bin"), log = path.join(at, "ran.log"), work = path.join(home, "workspace", "p"); mkdirSync(work, { recursive: true }); mkdirSync(bin);
    const tool = (n: string, body: string): void => { writeFileSync(path.join(bin, n), "#!/bin/sh\n" + body, { mode: 0o755 }); };
    tool("open", `for a in "$@"; do printf '%s|' "$a" >> '${log}'; done; echo >> '${log}'\ncase "$*" in *fail*) exit 1;; esac\n`);
    tool("osascript", `[ -f '${at}/nodefault' ] && exit 1\necho "${CHROME}"\n`);
    const put = (p: string, body = "<p>x</p>", mode = 0o644): string => { writeFileSync(p, body); chmodSync(p, mode); return p; };
    const page = put(path.join(work, "a.html")), fail = put(path.join(work, "fail.htm")), exec = put(path.join(work, "x.html"), "<p>x</p>", 0o755), text = put(path.join(work, "b.md"), "# b"), outside = put(path.join(at, "out.html"));
    mkdirSync(path.join(work, "폴더.html")); symlinkSync(text, path.join(work, "named.html")); symlinkSync(outside, path.join(work, "escape.html")); mkdirSync(path.join(work, ".ssh")); put(path.join(work, ".ssh", "k.html"));
    const [bp, dp] = [await freePort(), await freePort()];
    const env = { ...process.env, PATH: bin + ":" + (process.env.PATH ?? ""), TIGUCLAW_HOME: home, HTTP_BRIDGE_PORT: String(bp), HTTP_BRIDGE_HOST: "127.0.0.1", HTTP_BRIDGE_TOKEN: "synthetic-token", DASHBOARD_PORT: String(dp), DASHBOARD_HOST: "127.0.0.1" };
    const root = path.join(import.meta.dirname, "../../..");
    const bridge = spawn(process.execPath, ["--import", "tsx", path.join(import.meta.dirname, "_html-browser-bridge-child.ts")], { cwd: root, env, stdio: ["ignore", "ignore", "pipe"] });
    const dash = spawn(process.execPath, ["--import", "tsx", path.join(root, "packages/dashboard/index.ts")], { cwd: root, env, stdio: ["ignore", "ignore", "pipe"] });
    let why = ""; for (const c of [bridge, dash]) c.stderr.on("data", (d) => { why = (why + String(d)).slice(-600); });
    const post = async (url: string, body: unknown, headers: Record<string, string> = {}): Promise<unknown[]> => {
      const before = existsSync(log) ? readFileSync(log, "utf8") : "";
      const r = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify(body), signal: AbortSignal.timeout(15_000) });
      const d = (await r.json().catch(() => ({}))) as any;
      return [r.status, d.result ?? null, (existsSync(log) ? readFileSync(log, "utf8") : "").slice(before.length).trimEnd()];
    };
    const direct = (p: string): Promise<unknown[]> => post(`http://127.0.0.1:${String(bp)}/file-browser`, { path: p }, { Authorization: "Bearer synthetic-token" });
    try {
      for (const u of [`http://127.0.0.1:${String(bp)}/health`, `http://127.0.0.1:${String(dp)}/file.html`]) for (let i = 0; ; i += 1) { try { await fetch(u, { signal: AbortSignal.timeout(2000) }); break; } catch (e) { if (i > 150) throw new Error("안 떴다 " + why + String(e)); await new Promise((f) => setTimeout(f, 100)); } }
      const good = [await direct(page), await direct(fail)];
      const refused: Record<string, unknown[]> = {};
      for (const [n, p] of Object.entries({ exec, text, outside, missing: path.join(work, "none.html"), folder: path.join(work, "폴더.html"), named: path.join(work, "named.html"), escape: path.join(work, "escape.html"), secret: path.join(work, ".ssh", "k.html"), relative: "a.html", empty: "" })) refused[n] = await direct(p);
      writeFileSync(path.join(at, "nodefault"), ""); refused.noDefault = await direct(page); rmSync(path.join(at, "nodefault")); // 아래의 «실행 0» 이 이 이유로 나오지 않게
      out.push(assert("★★브리지 — 허용된 실제 HTML 원본만 기본 브라우저로 정확히 한 번 · 실패로 끝나면 «모른다» · 허용 밖·실행 권한·비밀·폴더·없음·실제 형식이 HTML 아님·기본 브라우저 모름은 실행 0 과 «안 했다»",
        eq(good, [[200, "opened", `-a|${CHROME}|${page}|`], [200, "unknown", `-a|${CHROME}|${fail}|`]]) && Object.values(refused).every((r) => eq(r, [200, "no", ""])), { good, refused }));
      const readOnly = await post(`http://127.0.0.1:${String(bp)}/file-browser`, { path: page });
      // 이 검사는 node 가 요청한다 — 주소·사용자 에이전트가 이 컴퓨터의 브라우저와 같아도 진짜 `lsof` 가 브라우저가 아니라고 답한다.
      const D = `http://127.0.0.1:${String(dp)}/api/file-browser`;
      const relayed = { plain: await post(D, { path: page }, { "User-Agent": MAC_UA }), forged: await post(D, { path: page, local: true, result: "opened" }, { "User-Agent": MAC_UA }), forwarded: await post(D, { path: page }, { "User-Agent": MAC_UA, "X-Forwarded-For": "100.64.0.9" }) };
      const still = await direct(page); // 같은 파일을 브리지는 여전히 연다 — 위의 0 은 대시보드가 막은 것이다
      const cross = await post(D, { path: page }, { "User-Agent": MAC_UA, Origin: "null", "Sec-Fetch-Site": "cross-site" });
      out.push(assert("★★대시보드 — 주소와 사용자 에이전트가 같아도 브라우저가 건 연결이 아니면 브리지에 넘기지 않는다(실행 0) · 다른 출처의 페이지는 403 · 토큰 없이는 브리지가 401",
        Object.values(relayed).every((r) => eq(r, [200, "no", ""])) && still[1] === "opened" && cross[0] === 403 && cross[2] === "" && readOnly[0] === 401 && readOnly[2] === "", { relayed, still, cross, readOnly }));
    } finally { bridge.kill(); dash.kill(); }
    return out;
  },
};
