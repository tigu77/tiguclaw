/**
 * 회귀: **대시보드 파일 메뉴의 서버 쪽** (2026-12-22 — 설계 docs/decisions/2026-12-22-dashboard-file-actions-design.md §7의 2·5).
 *
 *  ① 파일 대상 둘(`path` · 첨부 `rel`)이 `/file-target`·`/file-view` 에서 **같은 판정**을 받는다 — 첨부 폴더 밖·링크 탈출·비밀·폴더·없음·둘 다 지정
 *  ② `/file-target` 은 진짜 경로·이름만 준다(내용 없음 · PPT 도 확인) · 토큰이 없으면 401 · 등급은 `read`
 *  ②′ `/file-download`(«다운로드», 2026-12-23) — 같은 거절 · 언제나 저장용 헤더 · 바이트 그대로 · 끊기거나 줄면 핸들을 닫고 «다 받음» 으로 보이지 않게
 *  ②″ `/file-open`(새 탭) — 허용한 형식만·구간 요청 · HTML 은 출처를 뗀 원본(2026-12-30) · `/file-launch`(기본 앱·폴더에서 보기) — 실행될 수 있는 것은 거절(2026-12-24)
 *  ③ 스킬 선언의 `ext` — 적었는데 읽을 수 없으면 «모든 파일» 로 넓어지지 않고 그 항목이 빠진다(이유 로그)
 *  ④ 같은 이름의 홈·번들 스킬 — 메뉴 선언과 `invoke_skill` 이 같은 파일을 고른다
 *  ②‴ 기본 앱으로 여는 자리 = 등록 프로젝트 + 홈 `workspace/`(2026-12-24 §14.2) — 파일 메뉴와 ↗(`/open-path`)가 같은 경계를 쓴다. «보여 주기» 는 실행이 아니라 자리를 가리지 않는다
 *  ②⁗ 폴더 링크(2026-12-29) — 안을 파일 관리자로 연다. macOS 의 앱 번들은 선택만 · 읽는 길은 계속 거절하고 폴더라고만 말한다
 *  ②⁵ 큰 글 나눠 읽기(`/file-view?offset=`, 2026-12-29) — 이으면 원본과 같은 바이트 · 줄 끝·글자 경계에서 자른다 · `offset` 이 없으면 종전대로 413
 * 등급: **동작**(자식 프로세스 + 진짜 브리지 HTTP). 연 뒤 재판정의 경합은 `file-view-current-file` 이 본다(같은 함수).
 */
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { assert, skip, type Assertion, type RegressionCheck } from "./_framework.js";
import { readSourceSync } from "./_wiring.js";

type Got = { status: number; body: Record<string, unknown> };
type Both = { target: number; view: number; download: number; check: number; open: number; leaked: boolean };
type Slow = { during: number | null; after: number | null; ended: string };
type Launch = { status: number; error: unknown; folder: unknown; ran: string[] };
type Walk = { starts: number[]; bad: number; versions: number; same: boolean; whole: number };
type Out = {
  parts: Record<"lines" | "newlines" | "maxLines" | "maxLinesOne" | "edgeLine" | "oneLine" | "hangul" | "emoji" | "exact" | "over" | "empty" | "notUtf8", Walk> & { max: number; lineEnds: number[]; binary: number[]; badOffset: number[]; past: unknown[]; replaced: boolean };
  opened: Record<string, Record<string, unknown>> & { script: number[]; evil: Record<string, unknown>; html: Record<string, any>; ranges: Record<string, unknown[]>; exts: string[] };
  launched: { skipped: string } | (Record<string, Launch> & { runs: unknown[]; deck: string; hostPpt: string });
  workspace: { skipped: string } | { absent: Launch; doc: string; open: Launch; reveal: Launch; runs: unknown; outside: unknown[]; outsideWhy: unknown; arrowRefused: unknown; arrow: unknown; arrowRan: unknown; arrowWant: unknown; linked: unknown };
  folders: { skipped: string } | (Record<"open" | "reveal" | "slash" | "link" | "dotted" | "app" | "appReveal" | "broken" | "odd" | "fail" | "readToken", Launch> & { at: Record<string, string>; secret: unknown[]; target: Got; view: unknown; check: unknown; tab: unknown; secretTarget: Record<string, unknown>; relTarget: Record<string, unknown>; notice: string });
  windows: { skipped: string } | { file: Launch; fileWant: string; folder: Launch; folderWant: string; kept: number[]; keptRan: string[]; keptWant: string[]; links: number; opened: string[]; refusedOk: string[]; ran: string[]; want: string[] };
  download: Record<string, Record<string, unknown>> & { check: Got; aborted: Slow; shrunk: Slow; grown: { expected: number; got: number; ended: string }; checkOpen: number | null; noToken: number };
  refused: Record<string, Both>; envLink: Both | { skipped: string }; secretNameLink: Both | { skipped: string }; alias: Record<string, unknown>; aliasReal: string; pptx: Got; pptxReal: string; hostPpt: Got; hostPptReal: string; pptxView: number; md: Got;
  bigTarget: number; bigView: number; noToken: { target: number; view: number };
  menu: Array<Record<string, unknown>>; menuAfterRemove: Array<Record<string, unknown>>; warns: string[];
  verify: { home: string; invoked?: string; bundled: number }; linkSkill: boolean;
};

export const check: RegressionCheck = {
  name: "file-actions-server",
  guards: "파일 메뉴가 첨부 폴더 밖·비밀 파일을 가리키게 하거나, 잘못 적은 확장자 조건이 «모든 파일» 로 넓어지거나, 메뉴에 보인 스킬과 다른 스킬이 실행되는 것",
  run: async (): Promise<Assertion[]> => {
    const child = path.join(path.dirname(fileURLToPath(import.meta.url)), "_file-actions-bridge-child.ts");
    const r = spawnSync(process.execPath, ["--import", "tsx", child], { encoding: "utf8", timeout: 60_000, env: process.env });
    let g: Out;
    try { g = JSON.parse((r.stdout ?? "").trim().split("\n").pop() ?? "") as Out; } catch {
      return [assert("자식 프로브가 결과를 냈다", false, (r.stderr ?? "").slice(-600))];
    }
    const out: Assertion[] = [];
    const want: Record<string, number> = {
      dotdot: 403, absolute: 403, linkEscape: 403, env: 403, envUpper: 403, dir: 403, missing: 404,
      pathSecret: 403, pathRelative: 400, pathMissing: 404, bothGiven: 400, noneGiven: 400, pathDir: 403,
    };
    const wrong = Object.entries(want).filter(([k, s]) => { const v = g.refused[k]; return !v || v.target !== s || v.view !== s || v.download !== s || v.check !== s || v.open !== s || v.leaked; });
    out.push(assert(
      "★★확인·보기·받기·새 탭이 같은 판정으로 거절한다 — 첨부 폴더 밖(`..`·절대·링크 탈출)·비밀(대소문자)·폴더 403 · 없음 404 · 상대 경로·둘 다·둘 다 없음 400 · 경로·내용 0",
      wrong.length === 0, JSON.stringify(wrong.length === 0 ? "전부 일치" : g.refused),
    ));
    const LINK = "★평범한 이름의 첨부가 `.env` 를 가리키는 링크면 403(푼 뒤의 이름으로 판정)";
    out.push("skipped" in g.envLink
      ? skip(LINK, g.envLink.skipped)
      : assert(LINK, g.envLink.target === 403 && g.envLink.view === 403 && !g.envLink.leaked, JSON.stringify(g.envLink)));
    const NAMED = "비밀 이름이면 평범한 파일을 가리키는 링크라도 403(풀기 전 이름) · 허용된 링크는 `/file-target` 이 **진짜 경로·이름**을 준다";
    out.push("skipped" in g.secretNameLink || "skipped" in g.alias
      ? skip(NAMED, String("skipped" in g.secretNameLink ? g.secretNameLink.skipped : g.alias.skipped))
      : assert(NAMED, g.secretNameLink.target === 403 && g.secretNameLink.view === 403 && !g.secretNameLink.leaked &&
          JSON.stringify(g.alias) === JSON.stringify({ path: g.aliasReal, name: "report.md" }), JSON.stringify({ link: g.secretNameLink, alias: g.alias })));
    out.push(assert(
      "★`/file-target` 은 PPT 도 확인하되 **진짜 경로·이름만** 준다 · 크기 제한은 내용을 읽는 `/file-view` 의 것(2MB 초과: 확인 200 · 보기 413 · PPT 보기 415)",
      g.pptx.status === 200 && JSON.stringify(g.pptx.body) === JSON.stringify({ path: g.pptxReal, name: "0a1b.pptx" }) &&
        JSON.stringify(g.hostPpt.body) === JSON.stringify({ path: g.hostPptReal, name: "제안 서.pptx" }) &&
        g.pptxView === 415 && g.bigTarget === 200 && g.bigView === 413 && g.md.status === 200 && JSON.stringify(g.md.body) === JSON.stringify({ content: "# 제목\n" }),
      JSON.stringify({ pptx: g.pptx, hostPpt: g.hostPpt, pptxView: g.pptxView, bigTarget: g.bigTarget, bigView: g.bigView, md: g.md }),
    ));
    const pt = g.parts;
    const M = pt.max;
    const okWalk = (w: Walk, starts?: number[]): boolean => w.bad === 0 && w.same && w.versions === 1 && (starts === undefined || JSON.stringify(w.starts) === JSON.stringify(starts));
    out.push(assert(
      "★★`offset` 으로 나눠 읽은 부분을 이으면 원본과 바이트까지 같다 — 줄이 많으면 줄 끝에서, 줄바꿈이 없으면 한글·이모지 글자 앞에서 자른다 · 딱 2MB 와 빈 파일은 한 부분, 2MB+1 은 둘 · 한 부분은 18만 줄까지(그보다 많으면 브라우저가 뒤쪽을 못 놓는다)",
      okWalk(pt.lines) && pt.lines.starts.length >= 3 && pt.lineEnds.length === pt.lines.starts.length - 1 && pt.lineEnds.every((b) => b === 10) && okWalk(pt.newlines, Array.from({ length: 12 }, (_, k) => k * 180_000)) && okWalk(pt.maxLines, [0]) && okWalk(pt.maxLinesOne, [0, 180_000]) && pt.maxLinesOne.whole === 200 &&
        okWalk(pt.oneLine, [0, M, 2 * M]) && okWalk(pt.edgeLine, [0, M]) && okWalk(pt.hangul, [0, M - 1]) && okWalk(pt.emoji, [0, M - 3, 2 * M - 3]) && okWalk(pt.exact, [0]) && okWalk(pt.over, [0, M]) && okWalk(pt.empty, [0]), JSON.stringify(pt)));
    out.push(assert("★UTF-8 이 아닌 글에서도 언제나 앞으로 나아가 끝난다", pt.notUtf8.bad === 0 && pt.notUtf8.starts.length === 2 && pt.notUtf8.starts[1]! >= M - 3, JSON.stringify(pt.notUtf8)));
    out.push(assert(
      "★★`offset` 없이 부르면 2MB 초과는 종전대로 413(잘린 글을 전체로 주지 않는다) · 숫자가 아닌 `offset` 400 · 끝을 넘으면 409 와 이유 · 뒤 부분에만 있는 바이너리 415 · 같은 크기·시각의 다른 파일로 바뀌면 `version` 이 다르다",
      [pt.lines, pt.over, pt.oneLine].every((w) => w.whole === 413) && pt.exact.whole === 200 && pt.badOffset.every((s) => s === 400) && pt.badOffset.length === 7 && JSON.stringify(pt.past) === JSON.stringify([409, "string", false]) && JSON.stringify(pt.binary) === "[200,415]" && pt.replaced,
      JSON.stringify(pt)));
    const graded = /pathname === "\/file-target" && method === "GET"\s*\?\s*"read"/.test(readSourceSync("plugins/http-bridge/index.ts"));
    out.push(assert("토큰이 없으면 401 · 등급 표에 `read` 로 있다", g.noToken.target === 401 && g.noToken.view === 401 && graded, JSON.stringify({ ...g.noToken, graded })));

    const d = g.download;
    const headers = (x: Record<string, unknown>, len: number): boolean => x.status === 200 && x.same === true && x.type === "application/octet-stream" && x.nosniff === "nosniff" && String(x.csp).includes("sandbox") &&
      String(x.disposition).startsWith("attachment; ") && x.length === String(len) && x.cache === "no-store";
    out.push(assert(
      "★★`/file-download` — PPT·24MB·HTML·빈 파일을 **언제나 저장용**(`attachment`·nosniff·sandbox·octet-stream)으로 바이트 그대로 · 한글 이름은 `filename*` · 토큰 없으면 401 · 등급 표에 `read`",
      headers(d.ppt!, 4) && headers(d.big!, 24 * 1024 * 1024) && headers(d.html!, 18) && headers(d.empty!, 0) && String(d.ppt!.disposition).endsWith("filename*=UTF-8''" + encodeURIComponent("제안 서.pptx")) && d.noToken === 401 &&
        /pathname === "\/file-download" && method === "GET"\s*\?\s*"read"/.test(readSourceSync("plugins/http-bridge/index.ts")),
      JSON.stringify({ ppt: d.ppt, big: d.big, html: d.html, empty: d.empty, noToken: d.noToken }),
    ));
    out.push(assert("★`check=1` 은 내용·헤더 없이 이름만 답한다", d.check.status === 200 && JSON.stringify(d.check.body) === JSON.stringify({ name: "제안 서.pptx" }), JSON.stringify(d.check)));
    const skipOr = (name: string, v: unknown, ok: () => boolean): void => { out.push(v !== null && typeof v === "object" && "skipped" in v ? skip(name, String((v as { skipped: unknown }).skipped)) : assert(name, ok(), JSON.stringify(v))); };
    skipOr("★파일 이름의 따옴표·줄바꿈이 헤더를 늘리거나 끊지 못한다", d.crlf, () => headers(d.crlf!, 1) && !/[\r\n]/.test(String(d.crlf!.disposition)) && (String(d.crlf!.disposition).match(/"/g) ?? []).length === 2);
    skipOr("★읽을 권한이 없는 파일은 **확인 때** 이유와 함께 거절된다(받기가 시작되기 전)", d.locked, () => { const [s, c] = d.locked as unknown as [number, Got]; return s === 404 && c.status === 404 && typeof c.body.error === "string" && c.body.error !== ""; });
    skipOr("FIFO 는 매달리지 않고 403", d.fifo, () => (d.fifo as unknown) === 403);
    const HANDLE = "★★받는 도중 끊으면 열어 둔 파일이 닫힌다 · 보내는 동안 파일이 줄면 매달리거나 «다 받음» 이 되지 않고 오류로 끊긴다(핸들도 닫힌다)";
    out.push(d.aborted.during === null
      ? skip(HANDLE, "이 환경에서 열린 파일 수를 잴 수 없다")
      : assert(HANDLE, d.aborted.during > 0 && d.aborted.after === 0 && d.shrunk.ended === "error" && d.shrunk.after === 0, JSON.stringify({ aborted: d.aborted, shrunk: d.shrunk })));

    out.push(assert("★보내는 도중 파일이 커져도 처음 크기만큼만 보낸다(`Content-Length` 와 같은 바이트)", d.grown.ended === "done" && d.grown.got === d.grown.expected, JSON.stringify(d.grown)));
    const CHECK_CLOSED = "★`check=1` 이 끝나면 확인하려고 연 파일이 닫혀 있다";
    out.push(d.checkOpen === null ? skip(CHECK_CLOSED, "이 환경에서 열린 파일 수를 잴 수 없다") : assert(CHECK_CLOSED, d.checkOpen === 0, String(d.checkOpen)));

    // ── 새 탭에서 바로 보기 ──
    const o = g.opened;
    const safe = (x: Record<string, unknown>): boolean => x.status === 200 && x.nosniff === "nosniff" && String(x.csp).includes("default-src 'none'") && !/script-src|sandbox/.test(String(x.csp)) && x.cache === "no-store" && x.text === "0123456789" && x.ranges === "bytes" && String(x.disposition).startsWith("inline; ");
    out.push(assert(
      "★★`/file-open` — 그림·PDF 를 그 형식 그대로(nosniff · 스크립트 금지 · **sandbox 없음** — 걸면 브라우저가 영상·음악을 재생하지 못한다) · 첨부 사본은 원래 이름 · **SVG·XML·XHTML·JS·모르는 형식은 415**",
      safe(o.png!) && o.png!.type === "image/png" && safe(o.pdf!) && o.pdf!.type === "application/pdf" && safe(o.att!) && String(o.att!.disposition).endsWith(encodeURIComponent("원래 이름.png")) &&
        o.script.join() === "415,415,415,415,415", JSON.stringify(o)));
    // HTML 원본(2026-12-30) — 스크립트는 켜되 대시보드와 다른 출처에서
    const PAGE_CSP = "sandbox allow-scripts allow-forms allow-modals allow-popups allow-popups-to-escape-sandbox allow-downloads allow-pointer-lock allow-orientation-lock allow-presentation allow-top-navigation-by-user-activation";
    const page = (x: Record<string, unknown>): boolean => x.csp === PAGE_CSP && x.nosniff === "nosniff" && x.cache === "no-store" && String(x.disposition).startsWith("inline; ");
    const EVIL = "★★그림 이름의 링크가 HTML 을 가리켜도 HTML 의 머리말로 답한다(진짜 파일의 형식으로 정한다) — 대시보드 출처로 실행되지 않는다";
    out.push("skipped" in o.evil ? skip(EVIL, String(o.evil.skipped)) : assert(EVIL, o.evil.status === 200 && String(o.evil.type).startsWith("text/html") && page(o.evil), JSON.stringify(o.evil)));
    const w0 = o.html;
    const through = (x: Record<string, unknown>, status: number): boolean => page(x) && x.status === status && x.type === "text/html; charset=utf-8" && x.referrer === "no-referrer" && x.body === true && x.acao === null && x.coop === null;
    out.push(assert("★★HTML 은 크기와 상관없이 원본 바이트 그대로 200 — 스크립트·외부 자원은 막지 않고 **`allow-same-origin` 없는 sandbox** 하나로 출처만 뗀다 · 대시보드 프록시를 거쳐도, 첨부도, 구간(206)도 같은 머리말이고 대시보드 주소를 밖에 싣지 않는다",
      !PAGE_CSP.includes("same-origin") && page(w0.direct) && w0.direct.status === 200 && w0.direct.same === true && through(w0.proxied, 200) && through(w0.part, 206) && w0.part.range === "bytes 2-4/10" && through(w0.att, 200) && String(w0.att.disposition).endsWith(encodeURIComponent("보고서.html")), JSON.stringify(w0)));
    const U = "text/html; charset=utf-8", N = "text/html";
    const wantTypes = { "plain.html": U, "UP.HTM": U, "cut0.html": U, "cut1.html": U, "cut2.html": U, "exact.html": U, "word.html": U, "empty.html": U, "comment.html": U, "about.html": U, "quoted.html": U, "data.html": U, "open-comment.html": U, "meta.html": N, "http.html": N, "http8.html": N, "utf8meta.html": N, "bare.html": N, "xml.html": N, "euc.html": N, "utf16.html": N, "broken-end.html": U, "slow.html": U, "late1.html": N, "late2.html": N, "late3.html": N, "slow3.html": U, "slow2.html": U };
    out.push(assert("★★문자 집합 — 선언이 없는 UTF-8 에만 적는다(64KB 끝이 한글 가운데여도, 주석(속의 `<meta>` 까지)·`<script charset>`·다른 `<meta>` 의 설명·본문에 «charset» 이 있어도) · `<meta>`·XML 선언이 있거나 UTF-8 이 아니면 적지 않는다 · 바이트는 그대로 · 닫지 않은 `<meta` 가 많아도 곧 답한다",
      JSON.stringify(w0.types) === JSON.stringify(Object.fromEntries(Object.entries(wantTypes).map(([k, v]) => [k, [v, true]]))) && w0.slowest < 2000, JSON.stringify([w0.types, w0.slowest])));
    const NAMED_HTML = "★이름만 HTML 인 링크는 실제 형식으로 — PDF 는 PDF, SVG 는 415";
    out.push(typeof w0.pdf === "string" && typeof w0.svg === "number" ? assert(NAMED_HTML, w0.pdf === "application/pdf" && w0.svg === 415, JSON.stringify([w0.pdf, w0.svg])) : skip(NAMED_HTML, "링크를 만들 수 없다"));
    out.push(assert("★★주소에 토큰을 실은 요청에는 HTML 을 주지 않는다(스크립트가 자기 주소에서 읽는다) — PNG 는 종전대로 · 비밀 이름의 판정은 `/file-view` 와 같다", JSON.stringify(w0.inUrl) === JSON.stringify([[415, "text/plain; charset=utf-8"], [200, "image/png"]]) && w0.env[0] === w0.env[1], JSON.stringify([w0.inUrl, w0.env])));
    out.push(assert("★★출처가 떨어진 페이지(`Origin: null`)의 쓰기는 대시보드가 403 으로 막고, 읽기 답에는 다른 출처에 허락하는 머리말이 없다", w0.writes.join() === "403,403" && w0.reads === null, JSON.stringify([w0.writes, w0.reads])));
    out.push(assert("거절 이유는 탭에 그대로 보이는 글이다", o.missing!.status === 404 && o.missing!.type === "text/plain; charset=utf-8" && o.missing!.text !== "" && o.missing!.nosniff === "nosniff", JSON.stringify(o.missing)));
    const all = [200, "0123456789", null, "10"];
    const wantRanges = { "bytes=0-1": [206, "01", "bytes 0-1/10", "2"], "bytes=2-": [206, "23456789", "bytes 2-9/10", "8"], "bytes=-3": [206, "789", "bytes 7-9/10", "3"], "bytes=5-99": [206, "56789", "bytes 5-9/10", "5"], "bytes=10-": [416, "", "bytes */10", o.ranges["bytes=10-"]?.[3]], "bytes=0-1,3-4": all, "bytes=4-2": all, x: all };
    out.push(assert("★구간 요청(영상·음악) — 한 구간만 206, 범위 밖 416, 여러 구간·모르는 모양은 전체", JSON.stringify(o.ranges) === JSON.stringify(wantRanges), JSON.stringify(o.ranges)));
    const media = /const FILE_MEDIA_EXTS = (\[[^\]]*\])/.exec(readSourceSync("packages/dashboard/js/file-kinds.js"));
    out.push(assert("★화면이 새 탭으로 보내는 형식 = 서버가 보여 주는 형식(HTML 은 따로 — 양쪽 다 `html`·`htm`)", media !== null && /const isHtmlFile = [^\n]*\["html", "htm"\]/.test(readSourceSync("packages/dashboard/js/file-kinds.js")) && !o.exts.some((e) => /^x?html?$/.test(e)) && JSON.stringify((JSON.parse(media[1]!) as string[]).sort()) === JSON.stringify(o.exts.slice().sort()), JSON.stringify([media?.[1], o.exts])));

    // ── 기본 앱·폴더에서 보기 ──
    const l = g.launched;
    const mac = process.platform === "darwin";
    const LAUNCH = "★★`/file-launch` — 열기는 그 경로 하나를, 보여 주기는 파일을 고른 채(Linux 는 폴더) · read 토큰 403";
    const REFUSE = "★★여는 명령을 부르지 않는 것 — 등록 프로젝트·작업 폴더 밖(보여 주기는 실행이 아니라 된다)·실행 권한·실행되는 확장자(대소문자)·비밀·FIFO·없음·상대 경로";
    const FAIL = "★명령이 실패하면(열 앱 없음) 성공으로 답하지 않는다";
    if ("skipped" in l) for (const n of [LAUNCH, REFUSE, FAIL]) out.push(skip(n, String(l.skipped)));
    else {
      const revealOf = (p: string): string => (mac ? ["-R", p] : [path.dirname(p)]).join();
      out.push(assert(LAUNCH, l.open!.status === 200 && l.open!.ran.join() === l.deck && l.reveal!.status === 200 && l.reveal!.ran.join() === revealOf(l.deck) && l.readToken!.status === 403 && l.readToken!.ran.length === 0, JSON.stringify({ open: l.open, reveal: l.reveal, readToken: l.readToken })));
      const no = (x: Launch | undefined, s: number): boolean => x !== undefined && x.status === s && x.ran.length === 0 && typeof x.error === "string" && x.error !== "";
      out.push(assert(REFUSE, no(l.outside, 403) && l.outsideReveal!.status === 200 && l.outsideReveal!.ran.join() === revealOf(l.hostPpt) && no(l.plusX, 403) && JSON.stringify(l.runs) === JSON.stringify(Array(5).fill([403, 0])) &&
        no(l.secret, 403) && no(l.fifo, 403) && no(l.missing, 404) && no(l.relative, 400) && no(l.none, 400), JSON.stringify(l)));
      out.push(assert(FAIL, l.fail!.status === 502 && l.fail!.ran.length === 1 && typeof l.fail!.error === "string", JSON.stringify(l.fail)));
    }

    // ── 폴더 링크 ──
    const fo = g.folders;
    const DIR_OPEN = "★★폴더는 «열기»·«보기» 어느 쪽으로 와도 그 폴더 안을 연다 — 쉼표·한글·점이 든 이름·끝 `/`·폴더를 가리키는 링크 · 프로젝트 밖도 · read 토큰 403";
    const DIR_APP = "★★macOS 의 앱 번들은 «열기» 로 와도 실행하지 않고 선택만 한다 · 확인이 실패하거나 답이 이상해도 선택만 · 한 일을 그대로 답한다";
    const DIR_SECRET = "★★비밀 폴더는 링크 앞뒤 이름·끝 `/`·`/.`·`..` 어느 모양으로도 열지 않는다";
    const DIR_FAIL = "★폴더 열기 명령이 실패하면 502 와 이유, 폴더라는 표시를 준다";
    const DIR_READ = "★★확인·보기·받기·새 탭은 폴더라고만 말한다 — 경로·목록 없음 · 확인에만 `folder` · 비밀 폴더와 첨부 폴더엔 그 표시도 없다";
    if ("skipped" in fo) for (const n of [DIR_OPEN, DIR_APP, DIR_SECRET, DIR_FAIL, DIR_READ]) out.push(skip(n, fo.skipped));
    else {
      const did = (x: Launch, dir: string, folder: "opened" | "selected"): boolean => x.status === 200 && x.folder === folder && JSON.stringify(x.ran) === JSON.stringify(folder === "selected" ? ["-R", dir] : mac ? ["-a", "Finder", dir] : [dir]);
      const inside = (x: Launch, dir: string): boolean => did(x, dir, mac ? "selected" : "opened");
      const a = fo.at as Record<"plain" | "dotted" | "app" | "broken" | "odd" | "fail", string>;
      out.push(assert(DIR_OPEN, [fo.open, fo.reveal, fo.slash, fo.link].every((x) => did(x, a.plain, "opened")) && did(fo.dotted, a.dotted, "opened") && fo.readToken.status === 403 && fo.readToken.ran.length === 0, JSON.stringify(fo)));
      out.push(assert(DIR_APP, inside(fo.app, a.app) && inside(fo.appReveal, a.app) && inside(fo.broken, a.broken) && inside(fo.odd, a.odd), JSON.stringify([fo.app, fo.appReveal, fo.broken, fo.odd])));
      out.push(assert(DIR_SECRET, JSON.stringify(fo.secret) === JSON.stringify(Array(18).fill([403, 0, null])), JSON.stringify(fo.secret)));
      out.push(assert(DIR_FAIL, fo.fail.status === 502 && fo.fail.folder === true && fo.fail.ran.length > 0 && typeof fo.fail.error === "string" && fo.fail.error !== "", JSON.stringify(fo.fail)));
      out.push(assert(DIR_READ, JSON.stringify([fo.target, fo.view, fo.check, fo.tab]) === JSON.stringify([{ status: 403, body: { error: fo.notice, folder: true } }, { error: fo.notice }, { error: fo.notice }, Buffer.from(fo.notice).toString("latin1")]) &&
        !("folder" in fo.secretTarget) && !("folder" in fo.relTarget) && fo.relTarget.error !== fo.notice, JSON.stringify([fo.target, fo.view, fo.check, fo.secretTarget, fo.relTarget])));
    }

    // ── 기본 앱으로 여는 자리: 홈 `workspace/` ──
    const w = g.workspace;
    const WS_OPEN = "★★홈 `workspace/` 안 문서는 기본 앱으로 열리고 보여 주기도 된다 · `workspace/` 가 없으면 404";
    const WS_RUN = "★★`workspace/` 안이라도 실행 권한·실행되는 확장자·비밀 파일은 열지 않는다";
    const WS_OUT = "★★`workspace/` 밖은 그대로 거절 — 이름이 비슷한 폴더·`data/`·홈 바로 아래·`..`·밖을 가리키는 폴더/파일 링크 · 이유를 말한다";
    const WS_ARROW = "★★↗(`/open-path`)도 같은 자리 — `workspace/` 의 문서·폴더는 열고 `.app`·비밀·실행되는 것·밖은 거절 · 프로젝트 안 소스(`.py`·`.env.local`)는 종전대로 연다";
    const WS_LINK = "★★`workspace` 자리가 밖을 가리키는 링크면 그 너머는 열리지 않고, 등록 프로젝트는 그대로 열린다";
    if ("skipped" in w) for (const n of [WS_OPEN, WS_RUN, WS_OUT, WS_ARROW, WS_LINK]) out.push(skip(n, w.skipped));
    else {
      const eq = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);
      const refusedAll = (n: number): unknown[] => Array(n).fill([403, 0]);
      out.push(assert(WS_OPEN, w.open.status === 200 && eq(w.open.ran, [w.doc]) && w.reveal.status === 200 && eq(w.reveal.ran, mac ? ["-R", w.doc] : [path.dirname(w.doc)]) && w.absent.status === 404 && w.absent.ran.length === 0, JSON.stringify([w.open, w.reveal, w.absent])));
      out.push(assert(WS_RUN, eq(w.runs, refusedAll(5)), JSON.stringify(w.runs)));
      out.push(assert(WS_OUT, w.outside.length >= 5 && eq(w.outside, refusedAll(w.outside.length)) && typeof w.outsideWhy === "string" && w.outsideWhy.includes("workspace"), JSON.stringify([w.outside, w.outsideWhy])));
      out.push(assert(WS_ARROW, eq(w.arrowRefused, Array(8).fill(403)) && eq(w.arrow, Array(4).fill(200)) && eq(w.arrowRan, w.arrowWant), JSON.stringify([w.arrowRefused, w.arrow, w.arrowRan, w.arrowWant])));
      out.push(assert(WS_LINK, eq(w.linked, [[[403, 0]], 403, 200]), JSON.stringify(w.linked)));
    }

    // ── Windows 의 «열기»(2026-12-25) — 가짜 explorer. 진짜 Windows 의 이름 해석(끝 점·8.3·스트림)은 여기서 못 본다. ──
    const v = g.windows;
    const WIN_RUN = "★★Windows 에서는 프로젝트 안에서도 실행·설치·스크립트·바로 가기를 열지 않는다(↗·«열기» 둘 다) — 대소문자·이중 확장자·이름이 확장자뿐인 것·끝 점/공백·`:`·링크·짧은 이름 · 이유를 말한다";
    const WIN_OPEN = "★★Windows 에서 글·문서·이름만 비슷한 파일·`example.com` 폴더는 종전대로 열리고(공백 없이 쉼표만 든 이름도 따옴표로 감싼 하나), 거절한 것은 하나도 실행되지 않았다";
    const WIN_DIR = "Windows 에서 폴더 링크와 파일 «열기»(쉼표가 든 이름)는 따옴표로 감싼 그 하나를 연다";
    const KEPT = "★macOS·Linux 에서는 프로젝트 안의 `.bat`·`.js`·`.py` 가 종전대로 열린다";
    if ("skipped" in v) for (const n of [WIN_RUN, WIN_OPEN, WIN_DIR, KEPT]) out.push(skip(n, v.skipped));
    else {
      out.push(assert(WIN_RUN, v.opened.length === 0 && v.links === 2, JSON.stringify([v.links, v.opened])));
      out.push(assert(WIN_OPEN, v.refusedOk.length === 0 && v.want.length === 21 && JSON.stringify(v.ran) === JSON.stringify(v.want), JSON.stringify([v.refusedOk, v.ran, v.want])));
      out.push(assert(WIN_DIR, v.folder.status === 200 && v.folder.folder === "opened" && JSON.stringify(v.folder.ran) === JSON.stringify([v.folderWant]) && v.file.status === 200 && JSON.stringify(v.file.ran) === JSON.stringify([v.fileWant]), JSON.stringify([v.folder, v.folderWant, v.file, v.fileWant])));
      out.push(assert(KEPT, v.kept.join() === "200,200,200" && JSON.stringify(v.keptRan) === JSON.stringify(v.keptWant), JSON.stringify([v.kept, v.keptRan])));
    }

    const file = g.menu.filter((m) => m.type === "file");
    const ext = Object.fromEntries(file.map((m) => [String(m.label), m.ext ?? null]));
    const expected = { 쉼표: ["pptx", "ppt"], 대괄호: ["md", "txt"], 주석: ["md"], 생략: null, 다음: ["md"], 연결: ["md"], "홈 verify": null };
    const same = Object.keys(ext).length === Object.keys(expected).length &&
      Object.entries(expected).every(([k, v]) => k in ext && JSON.stringify(ext[k]) === JSON.stringify(v));
    const dropped = ["빈값", "빈따옴표", "쓸것없음", "닫지않음", "공백구분"];
    out.push(assert(
      "★★`ext` — 점·대문자·따옴표·대괄호를 떼어 읽는다 · 생략은 모든 파일 · **적었는데 읽을 수 없으면(빈 값·여러 줄 목록·닫지 않은 괄호) 그 항목만 빠지고** 스킬 이름과 이유가 로그에 남는다",
      same && dropped.every((l) => g.warns.some((w) => w.includes("regr-ext ") && w.includes(`«${l}»`))) && g.warns.some((w) => w.includes("regr-ext-list")) && g.warns.some((w) => w.includes("regr-ext-note")),
      JSON.stringify({ ext, warns: g.warns.length }),
    ));
    const plain = g.menu.find((m) => m.label === "메시지용");
    out.push(assert(
      "`ext` 없는 기존 선언은 그대로 · 실행은 언제나 그 스킬 부르기(`invoke_skill`)뿐",
      plain !== undefined && plain.type === "message" && plain.danger === true && !("ext" in plain) &&
        g.menu.every((m) => { const a = m.action as { kind?: string; skill?: string }; return a.kind === "invoke_skill" && typeof a.skill === "string"; }),
      JSON.stringify(plain),
    ));
    out.push(assert(
      "★번들과 같은 이름의 홈 스킬 — 메뉴에 홈 선언이 나오고 `invoke_skill` 도 같은 홈 파일을 연다 · 연결 스킬(`disable-model-invocation`)도 메뉴에 나오고 이름으로 열린다",
      g.verify.bundled >= 2 && "홈 verify" in ext && g.verify.invoked === g.verify.home && "연결" in ext && g.linkSkill,
      JSON.stringify(g.verify),
    ));
    out.push(assert(
      "스킬 파일을 지우고 다시 읽으면 그 항목만 사라진다(재시작·캐시 없음)",
      !g.menuAfterRemove.some((m) => m.label === "쉼표") && g.menuAfterRemove.some((m) => m.label === "연결"),
      JSON.stringify(g.menuAfterRemove.map((m) => m.label)),
    ));
    return out;
  },
};
