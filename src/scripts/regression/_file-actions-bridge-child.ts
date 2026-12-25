/**
 * 자식 프로브 — 진짜 브리지를 격리 홈에 띄우고 파일 대상(`/file-target`·`/file-view?rel=`)과 메뉴 선언(`/context-menu-items`)을
 * **read 토큰으로** 두드린다. 결과는 JSON 한 줄(부모 `file-actions-server.ts`). 읽기 경로뿐이라 부작용이 없다.
 */
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { assertIsolated, loadPluginModule } from "./_framework.js";
import { freePort } from "./_probe-helpers.js";
import type { TestLinks } from "./file-link-refusal-continues.js";

assertIsolated();
const links = await loadPluginModule<TestLinks>("./_test-links.mjs");
// 홈은 **링크를 거친 주소**로 준다 — 실제 경로와 견주는 판정이 홈 쪽도 풀어야 정상 파일이 열린다(임시 폴더 위치에 기대지 않게).
const home = path.join(process.env.TIGUCLAW_HOME!, "file-actions-home");
links.linkDir(mkdtempSync(path.join(process.env.TIGUCLAW_HOME!, "file-actions-")), home);
process.env.TIGUCLAW_HOME = home;
const port = await freePort();
process.env.HTTP_BRIDGE_PORT = String(port);
process.env.HTTP_BRIDGE_TOKEN = "regr-file-actions-admin";

const { initStore } = await import("../../store/sessions.js");
const { issueToken } = await import("../../store/bridge-tokens.js");
const { getPaths } = await import("../../core/paths.js");
const { getSkillFile, discoverSkills } = await import("../../core/llm-runtime/capabilities/skill-registry.js");
initStore();
// 여는 명령을 가짜로 — 이 컴퓨터에 진짜 창을 띄우지 않는다. 인자를 적고, 이름에 `fail` 이 있으면 실패한다.
const fakeBin = path.join(home, "bin");
const launchLog = path.join(home, "launched");
mkdirSync(fakeBin);
for (const n of ["open", "xdg-open", "explorer"]) writeFileSync(path.join(fakeBin, n), `#!/bin/sh\nfor a in "$@"; do printf '%s\\n' "$a" >> '${launchLog}'; done\ncase "$*" in *fail*) exit 1;; esac\n`, { mode: 0o755 });
process.env.PATH = fakeBin + path.delimiter + String(process.env.PATH);
process.env.DISPLAY = ":0";
const token = issueToken("regr-read", "read").token;
const writer = issueToken("regr-write", "write").token;

// ── 첨부 폴더와 그 밖 ────────────────────────────────────────────────
const att = getPaths().attachmentsDir;
const outside = path.join(home, "outside");
mkdirSync(path.join(att, "box"), { recursive: true });
mkdirSync(outside);
const put = (p: string, body: string | Buffer): string => { writeFileSync(p, body); return p; };
const pptx = put(path.join(att, "box", "0a1b.pptx"), Buffer.from([0x50, 0x4b, 0, 1, 2]));
put(path.join(att, "box", "report.md"), "# 제목\n");
put(path.join(att, "box", "big.md"), "x".repeat(2 * 1024 * 1024 + 1));
put(path.join(att, "box", ".env"), "TOKEN=secret\n");
const outFile = put(path.join(outside, "o.txt"), "OUTSIDE\n");
const hostPpt = put(path.join(outside, "제안 서.pptx"), Buffer.from([0x50, 0x4b, 0, 1]));
links.linkDir(outside, path.join(att, "escape")); // 첨부 폴더 안 이름, 실제는 밖
const envLink = links.linkFile(path.join(att, "box", ".env"), path.join(att, "box", "plain.md")); // 평범한 이름, 실제는 비밀
const secretNameLink = links.linkFile(path.join(att, "box", "report.md"), path.join(att, "box", ".env.local")); // 비밀 이름, 실제는 평범
const aliasLink = links.linkFile(path.join(att, "box", "report.md"), path.join(att, "box", "alias.md"));

// ── 스킬 선언 ────────────────────────────────────────────────────────
const skillsDir = path.join(home, "skills");
const skill = (name: string, menu: string, extra = ""): string => {
  mkdirSync(path.join(skillsDir, name), { recursive: true });
  return put(path.join(skillsDir, name, "SKILL.md"), `---\nname: ${name}\ndescription: 회귀용\n${extra}context-menu:\n${menu}---\n본문 ${name}\n`);
};
const item = (label: string, ext?: string): string => `  - on: file\n    label: "${label}"\n${ext === undefined ? "" : `    ext:${ext}\n`}`;
skill("regr-ext", [
  item("쉼표", " .PPTX, 'ppt'"), item("대괄호", ' [MD, "txt"]'), item("주석", " md # 메모"), item("생략"),
  item("빈값", ""), item("빈따옴표", ' ""'), item("쓸것없음", " ., ,"), item("닫지않음", " [md,"), item("공백구분", " md txt"),
].join(""));
// 여러 줄 목록 — 뒤에 오는 필드가 조건 없는 새 항목이 되면 안 된다.
skill("regr-ext-list", '  - ext:\n      - md\n    on: file\n    label: "여러줄"\n  - on: file\n    label: "다음"\n    ext: md\n');
skill("regr-ext-note", '  - ext: # 지원 확장자\n      - pptx\n    on: file\n    label: "메모 뒤 여러줄"\n');
skill("menu-regr-link", item("연결", " md"), "disable-model-invocation: true\n");
skill("regr-plain", '  - on: message\n    label: "메시지용"\n    danger: true\n');
// 번들과 같은 이름의 홈 스킬 — 메뉴와 실행이 같은 파일을 골라야 한다.
const homeVerify = skill("verify", item("홈 verify"));

const warns: string[] = [];
const realWarn = console.warn;
console.warn = (...a: unknown[]): void => { warns.push(a.map(String).join(" ")); realWarn(...a); };

const { default: HttpBridge } = (await import(new URL("../../../plugins/http-bridge/index.ts", import.meta.url).href)) as {
  default: new () => { startChannel: (h: () => Promise<void>) => Promise<void>; stop: () => Promise<void> };
};
const bridge = new HttpBridge();
await bridge.startChannel(async () => {});
const get = async (url: string, auth = true): Promise<{ status: number; body: Record<string, unknown> }> => {
  const res = await fetch(`http://127.0.0.1:${port}${url}`, { ...(auth ? { headers: { Authorization: `Bearer ${token}` } } : {}), signal: AbortSignal.timeout(5000) });
  return { status: res.status, body: (await res.json().catch(() => ({}))) as Record<string, unknown> };
};
const q = (k: string, v: string): string => `${k}=${encodeURIComponent(v)}`;
/** `/file-open` — 새 탭에서 바로 보기. */
const tab = async (query: string, range?: string): Promise<Record<string, unknown>> => {
  const res = await fetch(`http://127.0.0.1:${port}/file-open?${query}`, { headers: { Authorization: `Bearer ${token}`, ...(range === undefined ? {} : { Range: range }) }, signal: AbortSignal.timeout(5000) });
  const h = (k: string): string | null => res.headers.get(k);
  return { status: res.status, type: h("content-type"), nosniff: h("x-content-type-options"), csp: h("content-security-policy"), disposition: h("content-disposition"), length: h("content-length"), range: h("content-range"), ranges: h("accept-ranges"), cache: h("cache-control"), text: Buffer.from(await res.arrayBuffer()).toString("latin1") };
};
/** `/file-download` — 상태·헤더·받은 바이트. */
const down = async (query: string, auth = true): Promise<{ status: number; type: string | null; nosniff: string | null; csp: string | null; disposition: string | null; length: string | null; cache: string | null; bytes: Buffer }> => {
  const res = await fetch(`http://127.0.0.1:${port}/file-download?${query}`, { ...(auth ? { headers: { Authorization: `Bearer ${token}` } } : {}), signal: AbortSignal.timeout(5000) });
  const h = (k: string): string | null => res.headers.get(k);
  return { status: res.status, type: h("content-type"), nosniff: h("x-content-type-options"), csp: h("content-security-policy"), disposition: h("content-disposition"), length: h("content-length"), cache: h("cache-control"), bytes: Buffer.from(await res.arrayBuffer()) };
};
const both = async (query: string): Promise<{ target: number; view: number; download: number; check: number; open: number; leaked: boolean }> => {
  const d = await down(query);
  const c = await down(query + "&check=1");
  const t = await get("/file-target?" + query);
  const v = await get("/file-view?" + query);
  return { target: t.status, view: v.status, download: d.status, check: c.status, open: Number((await tab(query)).status), leaked: d.disposition !== null || !String(d.type).startsWith("application/json") || v.body.content !== undefined || t.body.path !== undefined };
};
const menuOf = async (): Promise<Array<Record<string, unknown>>> => ((await get("/context-menu-items")).body.items ?? []) as Array<Record<string, unknown>>;

const refused = {
  dotdot: await both(q("rel", path.relative(att, outFile))),
  absolute: await both(q("rel", outFile)),
  linkEscape: await both(q("rel", "escape/o.txt")),
  env: await both(q("rel", "box/.env")),
  envUpper: await both(q("rel", "box/.ENV")),
  dir: await both(q("rel", "box")),
  missing: await both(q("rel", "box/nope.md")),
  pathSecret: await both(q("path", path.join(att, "box", ".env"))),
  pathRelative: await both(q("path", "box/report.md")),
  pathMissing: await both(q("path", path.join(outside, "nope"))),
  bothGiven: await both(q("path", outFile) + "&" + q("rel", "box/report.md")),
  noneGiven: await both(""),
};
// ── 다운로드(`/file-download`) ─────────────────────────────────────
const { spawnSync } = await import("node:child_process");
const { appendFileSync, chmodSync, closeSync, openSync, truncateSync, readdirSync, readlinkSync } = await import("node:fs");
const net = await import("node:net");
const big = Buffer.alloc(24 * 1024 * 1024, 7);
const bigFile = put(path.join(outside, "big.pptx"), big);
const html = put(path.join(outside, "page.html"), "<script>1</script>");
const empty = put(path.join(outside, "empty.bin"), "");
const crlf = process.platform === "win32" ? null : put(path.join(outside, 'a"\r\nX-Evil: 1.pptx'), "x");
const locked = put(path.join(outside, "locked.pptx"), "x");
const canLock = process.platform !== "win32" && process.getuid?.() !== 0;
if (canLock) chmodSync(locked, 0o000);
const fifo = path.join(outside, "pipe.pptx");
const hasFifo = process.platform !== "win32" && spawnSync("mkfifo", [fifo]).status === 0;
/** 이 프로세스가 그 파일을 열어 둔 수 — 끊긴 받기가 핸들을 남기지 않는지. 재는 방법이 없으면 null. */
const openCount = (file: string): number | null => {
  const real = realpathSync(file);
  if (process.platform === "linux") return readdirSync("/proc/self/fd").filter((f) => { try { return readlinkSync("/proc/self/fd/" + f) === real; } catch { return false; } }).length;
  const r = spawnSync("/usr/sbin/lsof", ["-p", String(process.pid), "-Fn"], { encoding: "utf8" });
  return r.error || !r.stdout ? null : r.stdout.split("\n").filter((l) => l === "n" + real).length;
};
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const slow = async (after: () => void | Promise<void>, abort: boolean): Promise<{ during: number | null; after: number | null; ended: string }> => {
  const ac = new AbortController();
  const res = await fetch(`http://127.0.0.1:${port}/file-download?${q("path", bigFile)}`, { headers: { Authorization: `Bearer ${token}` }, signal: ac.signal });
  const reader = res.body!.getReader();
  await reader.read();
  const during = openCount(bigFile);
  await after();
  let ended = "done";
  let n = 0;
  try {
    if (abort) { ac.abort(); ended = "aborted"; } else for (;;) { const r = await Promise.race([reader.read(), sleep(5000).then(() => { throw new Error("매달림"); })]); if (r.done) break; n += r.value.length; }
  } catch (e) { ended = (e as Error).message === "매달림" ? "매달림" : "error"; }
  let left = openCount(bigFile);
  for (let i = 0; i < 40 && left !== null && left > 0; i += 1) { await sleep(50); left = openCount(bigFile); }
  return { during, after: left, ended };
};
/** `check=1` 이 끝난 뒤 남은 핸들 수 — 받을 때마다 거치므로 남으면 쌓인다. 하나를 일부러 열어 **셀 수 있는지** 먼저 본다(못 세면 null — `lsof` 는 로캘에 따라 한글 이름을 바꿔 적는다). */
const checkOpen = async (): Promise<number | null> => {
  await get("/file-download?" + q("path", bigFile) + "&check=1");
  const left = openCount(bigFile);
  const fd = openSync(bigFile, "r");
  const withOne = openCount(bigFile);
  closeSync(fd);
  return left !== null && withOne === left + 1 ? left : null;
};
/** 보내는 도중 파일이 커지면 — 소켓으로 직접 센다(`fetch` 는 Content-Length 뒤의 바이트를 감춘다). */
const grown = (): Promise<{ expected: number; got: number; ended: string }> => new Promise((resolve) => {
  const expected = big.length;
  const sock = net.connect(port, "127.0.0.1", () => { sock.write(`GET /file-download?${q("path", bigFile)} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nAuthorization: Bearer ${token}\r\nConnection: close\r\n\r\n`); });
  let head = Buffer.alloc(0);
  let got = -1;
  const finish = (ended: string): void => { sock.destroy(); resolve({ expected, got, ended }); };
  sock.setTimeout(5000, () => finish("매달림"));
  sock.on("error", () => finish("error"));
  sock.on("end", () => finish("done"));
  sock.on("data", (b: Buffer) => {
    if (got >= 0) { got += b.length; return; }
    head = Buffer.concat([head, b]);
    const at = head.indexOf("\r\n\r\n");
    if (at < 0) return;
    if (!head.toString("latin1", 0, at).startsWith("HTTP/1.1 200")) { finish(head.toString("utf8").slice(0, 200)); return; }
    got = head.length - at - 4;
    appendFileSync(bigFile, Buffer.alloc(5 * 1024 * 1024, 9));
  });
});
const brief = (d: Awaited<ReturnType<typeof down>>, same: Buffer): Record<string, unknown> => ({ ...d, bytes: undefined, same: d.bytes.equals(same) });
const download = {
  ppt: brief(await down(q("path", hostPpt)), Buffer.from([0x50, 0x4b, 0, 1])),
  big: brief(await down(q("path", bigFile)), big),
  html: brief(await down(q("path", html)), Buffer.from("<script>1</script>")),
  empty: brief(await down(q("path", empty)), Buffer.alloc(0)),
  check: await get("/file-download?" + q("path", hostPpt) + "&check=1"),
  checkOpen: await checkOpen(),
  crlf: crlf === null ? { skipped: "Windows 는 이런 이름을 만들 수 없다" } : brief(await down(q("path", crlf)), Buffer.from("x")),
  locked: canLock ? [(await down(q("path", locked))).status, (await get("/file-download?" + q("path", locked) + "&check=1"))] : { skipped: "권한으로 막을 수 없는 환경" },
  fifo: hasFifo ? (await down(q("path", fifo) + "&check=1")).status : { skipped: "FIFO 를 만들 수 없는 환경" },
  noToken: (await down(q("path", hostPpt), false)).status,
  aborted: await slow(() => {}, true),
  grown: await grown(),
  shrunk: await slow(() => { truncateSync(bigFile, 1024); }, false),
};
if (canLock) chmodSync(locked, 0o600);

// ── 새 탭에서 바로 보기(`/file-open`) · 기본 앱·폴더에서 보기(`/file-launch`) — 2026-12-24 ──
const { upsertProject } = await import("../../store/projects.js");
const { TAB_TYPE_BY_EXT } = (await import(new URL("../../../plugins/http-bridge/attachments.ts", import.meta.url).href)) as { TAB_TYPE_BY_EXT: Record<string, string> };
const proj = path.join(home, "proj");
mkdirSync(proj);
upsertProject({ path: proj, name: "regr", status: "active" });
const f = (n: string, body = "0123456789"): string => put(path.join(proj, n), body);
const png = f("그 림.png");
const pdf = f("a.pdf");
for (const n of ["x.html", "x.svg", "x.xml", "x.js", "x.bin"]) f(n, "<script>1</script>");
put(path.join(att, "box", "0a1b.png"), "0123456789");
const evilPng = links.linkFile(path.join(proj, "x.html"), path.join(proj, "evil.png")); // 그림 이름, 실제는 HTML
const opened = {
  png: await tab(q("path", png)), pdf: await tab(q("path", pdf)), att: await tab(q("rel", "box/0a1b.png") + "&" + q("name", "원래 이름.png")),
  script: await Promise.all(["x.html", "x.svg", "x.xml", "x.js", "x.bin"].map(async (n) => (await tab(q("path", path.join(proj, n)))).status)),
  evil: evilPng === true ? (await tab(q("path", path.join(proj, "evil.png")))).status : { skipped: evilPng },
  missing: await tab(q("path", path.join(proj, "none.png"))),
  ranges: Object.fromEntries(await Promise.all(["bytes=0-1", "bytes=2-", "bytes=-3", "bytes=5-99", "bytes=10-", "bytes=0-1,3-4", "bytes=4-2", "x"].map(async (r) => { const g = await tab(q("path", png), r); return [r, [g.status, g.text, g.range, g.length]]; }))),
  exts: Object.keys(TAB_TYPE_BY_EXT),
};
const { existsSync, readFileSync, renameSync } = await import("node:fs");
const launch = async (body: unknown, t = writer): Promise<{ status: number; error: unknown; ran: string[] }> => {
  rmSync(launchLog, { force: true });
  const res = await fetch(`http://127.0.0.1:${port}/file-launch`, { method: "POST", headers: { Authorization: `Bearer ${t}`, "Content-Type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(8000) });
  const d = (await res.json().catch(() => ({}))) as { error?: unknown };
  return { status: res.status, error: d.error ?? null, ran: existsSync(launchLog) ? readFileSync(launchLog, "utf8").trimEnd().split("\n") : [] };
};
const deck = f("발표 자료.pptx");
const plusX = f("run.txt"); chmodSync(plusX, 0o755);
const launched = process.platform === "win32" ? { skipped: "여는 명령을 가짜로 바꿀 수 없다" } : {
  open: await launch({ path: deck }), reveal: await launch({ path: deck, reveal: true }), readToken: await launch({ path: deck }, token),
  outside: await launch({ path: hostPpt }), outsideReveal: await launch({ path: hostPpt, reveal: true }),
  plusX: await launch({ path: plusX }), runs: await Promise.all(["a.command", "a.webloc", "a.JAR", "a.exe", "a.py"].map((n) => f(n))).then(async (ps) => { const o: unknown[] = []; for (const p of ps) { const g = await launch({ path: p }); o.push([g.status, g.ran.length]); } return o; }),
  secret: await launch({ path: f(".env.local"), reveal: true }), dir: await launch({ path: proj, reveal: true }), missing: await launch({ path: path.join(proj, "none.pptx") }), relative: await launch({ path: "a.pptx" }), none: await launch({}),
  fail: await launch({ path: f("fail.pptx") }),
  deck: realpathSync(deck), hostPpt: realpathSync(hostPpt),
};

// ── 홈 `workspace/` 까지 기본 앱으로 열기 — 2026-12-24 §14.2. 위의 `launched` 는 `workspace/` 가 **없는** 홈에서 돌았다. ──
const openPath = async (p: string): Promise<{ status: number; error: unknown }> => {
  const res = await fetch(`http://127.0.0.1:${port}/open-path`, { method: "POST", headers: { Authorization: `Bearer ${writer}`, "Content-Type": "application/json" }, body: JSON.stringify({ path: p }), signal: AbortSignal.timeout(8000) });
  return { status: res.status, error: ((await res.json().catch(() => ({}))) as { error?: unknown }).error ?? null };
};
const workspaceCases = async (): Promise<Record<string, unknown>> => {
  const ws = getPaths().workspace;
  const absent = await launch({ path: path.join(ws, "a.pptx") });
  mkdirSync(path.join(ws, "보고서"), { recursive: true });
  const w = (n: string, mode?: number): string => { const p = put(path.join(ws, n), "x"); if (mode !== undefined) chmodSync(p, mode); return p; };
  const doc = w("보고서/주간 보고.pptx");
  mkdirSync(path.join(home, "workspace-old"));
  mkdirSync(path.join(ws, "Evil.app"));
  const near = put(path.join(home, "workspace-old", "a.pptx"), "x");
  const inData = put(path.join(home, "data", "a.pptx"), "x");
  const inHome = put(path.join(home, "a.pptx"), "x");
  links.linkDir(outside, path.join(ws, "escape"));
  const fileLink = links.linkFile(inData, path.join(ws, "link.pptx"));
  const codes = async (ps: string[]): Promise<unknown[]> => { const o: unknown[] = []; for (const p of ps) { const g = await launch({ path: p }); o.push([g.status, g.ran.length]); } return o; };
  const r: Record<string, unknown> = {
    absent, doc: realpathSync(doc), open: await launch({ path: doc }), reveal: await launch({ path: doc, reveal: true }),
    runs: await codes([w("run.txt", 0o755), w("a.command"), w("a.JAR"), w("a.py"), w(".env"), path.join(ws, "Evil.app")]),
    outside: await codes([near, inData, inHome, path.join(ws, "escape", "제안 서.pptx"), `${ws}/../a.pptx`, ...(fileLink === true ? [path.join(ws, "link.pptx")] : [])]),
    outsideWhy: (await launch({ path: inHome })).error,
  };
  // 「↗ 열기」 — 답을 먼저 주고 연다. 거절을 전부 보낸 뒤 허용을 보내, 적힌 것이 허용한 것뿐인지 본다.
  rmSync(launchLog, { force: true });
  const refusedPaths = [path.join(ws, "Evil.app"), path.join(ws, ".env"), path.join(ws, "a.py"), path.join(ws, "run.txt"), near, path.join(home, "data"), home, path.join(ws, "escape")];
  r.arrowRefused = []; for (const p of refusedPaths) (r.arrowRefused as unknown[]).push((await openPath(p)).status);
  const allowedPaths = [doc, path.join(ws, "보고서"), f("tool.py"), f(".env.local")]; // 뒤 둘 = 프로젝트 안은 종전 그대로(편집기로 연다)
  r.arrow = []; for (const p of allowedPaths) (r.arrow as unknown[]).push((await openPath(p)).status);
  const ran = (): string[] => (existsSync(launchLog) ? readFileSync(launchLog, "utf8").trimEnd().split("\n") : []);
  for (let i = 0; i < 50 && ran().length < allowedPaths.length; i++) await sleep(100);
  r.arrowRan = ran().sort();
  r.arrowWant = allowedPaths.map((p) => realpathSync(p)).sort();
  // `workspace` 자리가 밖을 가리키는 링크면 그 너머는 열리지 않는다.
  renameSync(ws, path.join(home, "moved"));
  links.linkDir(outside, ws);
  r.linked = [await codes([path.join(ws, "제안 서.pptx")]), (await openPath(ws)).status, (await launch({ path: deck })).status];
  return r;
};
const workspace = process.platform === "win32" ? { skipped: "여는 명령을 가짜로 바꿀 수 없다" } : await workspaceCases();

// ── Windows 의 «열기» — 2026-12-25. 실행 권한 비트가 없어 확장자로만 거른다. 이 컴퓨터를 Windows 라고 속이고 가짜 explorer 로 진짜 라우트를 두드린다. ──
const windowsCases = async (): Promise<Record<string, unknown>> => {
  const { translate } = await import("../../core/i18n.js");
  const nodeFs = await import("node:fs");
  const ran = (): string[] => (existsSync(launchLog) ? readFileSync(launchLog, "utf8").trimEnd().split("\n") : []);
  const settle = async (n: number): Promise<string[]> => { for (let i = 0; i < 50 && ran().length < n; i++) await sleep(100); return ran().sort(); };
  const real = (ps: string[]): string[] => ps.map((p) => realpathSync(p)).sort();
  // 앞의 검사가 workspace/ 를 밖을 가리키는 링크로 바꿔 두었다 — 진짜 폴더로 되돌린다.
  const ws = getPaths().workspace;
  rmSync(ws);
  mkdirSync(ws);
  const runs = ["run.bat", "SETUP.EXE", "a.lnk", "a.vbs", "a.js", "a.py", "a.sh", "a.ps1", "a.msp", "a.CHM", "a.application", "a.settingcontent-ms", "a.iso", "보고서.pdf.exe", "a.bat.", "a.bat. .", ".bat", ".lnk.", "a.vsto", "a.wsb", "a.txt:b.bat", "a.bat::$DATA"];
  const opens = ["note.md", "main.ts", "표 (1).xlsx", "이름.bat.txt", "bat", "v1.2 메모.", ".gitignore"];
  const dirs = [proj, ws].map((d) => path.join(d, "win"));
  for (const d of dirs) { mkdirSync(d); mkdirSync(path.join(d, "example.com")); for (const n of [...runs, ...opens]) put(path.join(d, n), "x"); }
  const viaLink = dirs.map((d) => path.join(d, "메모.txt")).filter((l, i) => links.linkFile(path.join(dirs[i]!, "run.bat"), l) === true);
  // 짧은 이름(8.3) — 디스크가 아는 이름은 .native 만 준다.
  const short = dirs.map((d) => put(path.join(d, "SETUP~1.SET"), "x"));
  const native = nodeFs.default.realpathSync.native;
  const longName = ((p: string) => String(native(p)).replace(/SETUP~1\.SET$/, "setup.settingcontent-ms")) as unknown as typeof native;

  // 이 컴퓨터(macOS·Linux)에서는 프로젝트 안의 같은 파일이 종전대로 열린다.
  rmSync(launchLog, { force: true });
  const here = ["run.bat", "a.js", "a.py"].map((n) => path.join(dirs[0]!, n));
  const kept = [] as number[]; for (const p of here) kept.push((await openPath(p)).status);
  const keptRan = await settle(here.length);

  const was = Object.getOwnPropertyDescriptor(process, "platform")!;
  Object.defineProperty(process, "platform", { ...was, value: "win32" });
  nodeFs.default.realpathSync.native = longName;
  try {
    rmSync(launchLog, { force: true });
    const why = translate("srv.fileLaunch.executable");
    const opened: string[] = [];
    // 거절을 전부 보낸 뒤 허용을 보내, 적힌 것이 허용한 것뿐인지 본다.
    for (const p of [...dirs.flatMap((d) => runs.map((n) => path.join(d, n))), ...viaLink]) {
      const a = await openPath(p);
      const b = await fetch(`http://127.0.0.1:${port}/file-launch`, { method: "POST", headers: { Authorization: `Bearer ${writer}`, "Content-Type": "application/json" }, body: JSON.stringify({ path: p }) });
      if (a.status !== 403 || a.error !== why || b.status !== 403) opened.push(`${path.relative(home, p)}:${a.status}/${b.status}`);
    }
    for (const p of short) { const a = await openPath(p); if (a.status !== 403 || a.error !== why) opened.push(`${path.relative(home, p)}:${a.status}`); }
    const allowed = [...dirs.flatMap((d) => [...opens, "example.com"].map((n) => path.join(d, n))), put(path.join(dirs[0]!, ".env.local"), "x")];
    const refusedOk: string[] = [];
    for (const p of allowed) { const a = await openPath(p); if (a.status !== 200) refusedOk.push(`${path.relative(home, p)}:${a.status}`); }
    return { kept, keptRan, keptWant: real(here), links: viaLink.length, opened, refusedOk, ran: await settle(allowed.length), want: real(allowed) };
  } finally {
    nodeFs.default.realpathSync.native = native;
    Object.defineProperty(process, "platform", was);
  }
};
const windows = process.platform === "win32" ? { skipped: "여는 명령을 가짜로 바꿀 수 없다" } : await windowsCases();

// 임시 폴더는 두 표기(`/var/…`·`/private/var/…`)로 올 수 있다 — 같은 **파일**인지 보게 양쪽을 진짜 경로로 맞춘다.
const invokedVerify = (await getSkillFile("verify", home))?.filePath;
const out = {
  refused,
  download,
  opened,
  launched,
  workspace,
  windows,
  envLink: envLink === true ? await both(q("rel", "box/plain.md")) : { skipped: envLink },
  secretNameLink: secretNameLink === true ? await both(q("rel", "box/.env.local")) : { skipped: secretNameLink },
  alias: aliasLink === true ? (await get("/file-target?" + q("rel", "box/alias.md"))).body : { skipped: aliasLink },
  aliasReal: realpathSync(path.join(att, "box", "report.md")),
  pptx: await get("/file-target?" + q("rel", "box/0a1b.pptx")),
  pptxReal: realpathSync(pptx),
  hostPpt: await get("/file-target?" + q("path", hostPpt)),
  hostPptReal: realpathSync(hostPpt),
  pptxView: (await get("/file-view?" + q("rel", "box/0a1b.pptx"))).status,
  md: await get("/file-view?" + q("rel", "box/report.md")),
  bigTarget: (await get("/file-target?" + q("rel", "box/big.md"))).status,
  bigView: (await get("/file-view?" + q("rel", "box/big.md"))).status,
  noToken: { target: (await get("/file-target?" + q("rel", "box/report.md"), false)).status, view: (await get("/file-view?" + q("rel", "box/report.md"), false)).status },
  menu: await menuOf(),
  warns: warns.filter((w) => w.includes("[context-menu]")),
  verify: { home: realpathSync(homeVerify), invoked: invokedVerify === undefined ? undefined : realpathSync(invokedVerify), bundled: (await discoverSkills(home, { dedupe: false })).filter((s) => s.name === "verify").length },
  linkSkill: (await getSkillFile("menu-regr-link", home))?.body.includes("본문 menu-regr-link") === true,
  menuAfterRemove: [] as Array<Record<string, unknown>>,
};
rmSync(path.join(skillsDir, "regr-ext"), { recursive: true });
out.menuAfterRemove = await menuOf();
await bridge.stop();
process.stdout.write(`\n${JSON.stringify(out)}\n`);
process.exit(0);
