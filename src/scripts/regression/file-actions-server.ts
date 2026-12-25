/**
 * 회귀: **대시보드 파일 메뉴의 서버 쪽** (2026-12-22 — 설계 docs/decisions/2026-12-22-dashboard-file-actions-design.md §7의 2·5).
 *
 *  ① 파일 대상 둘(`path` · 첨부 `rel`)이 `/file-target`·`/file-view` 에서 **같은 판정**을 받는다 — 첨부 폴더 밖·링크 탈출·비밀·폴더·없음·둘 다 지정
 *  ② `/file-target` 은 진짜 경로·이름만 준다(내용 없음 · PPT 도 확인) · 토큰이 없으면 401 · 등급은 `read`
 *  ②′ `/file-download`(«다운로드», 2026-12-23) — 같은 거절 · 언제나 저장용 헤더 · 바이트 그대로 · 끊기거나 줄면 핸들을 닫고 «다 받음» 으로 보이지 않게
 *  ②″ `/file-open`(새 탭) — 허용한 형식만·구간 요청 · `/file-launch`(기본 앱·폴더에서 보기) — 실행될 수 있는 것은 거절(2026-12-24)
 *  ③ 스킬 선언의 `ext` — 적었는데 읽을 수 없으면 «모든 파일» 로 넓어지지 않고 그 항목이 빠진다(이유 로그)
 *  ④ 같은 이름의 홈·번들 스킬 — 메뉴 선언과 `invoke_skill` 이 같은 파일을 고른다
 *  ②‴ 기본 앱으로 여는 자리 = 등록 프로젝트 + 홈 `workspace/`(2026-12-24 §14.2) — 파일 메뉴와 ↗(`/open-path`)가 같은 경계를 쓴다. «보여 주기» 는 실행이 아니라 자리를 가리지 않는다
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
type Launch = { status: number; error: unknown; ran: string[] };
type Out = {
  opened: Record<string, Record<string, unknown>> & { script: number[]; evil: number | { skipped: string }; ranges: Record<string, unknown[]>; exts: string[] };
  launched: { skipped: string } | (Record<string, Launch> & { runs: unknown[]; deck: string; hostPpt: string });
  workspace: { skipped: string } | { absent: Launch; doc: string; open: Launch; reveal: Launch; runs: unknown; outside: unknown[]; outsideWhy: unknown; arrowRefused: unknown; arrow: unknown; arrowRan: unknown; arrowWant: unknown; linked: unknown };
  windows: { skipped: string } | { kept: number[]; keptRan: string[]; keptWant: string[]; links: number; opened: string[]; refusedOk: string[]; ran: string[]; want: string[] };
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
      pathSecret: 403, pathRelative: 400, pathMissing: 404, bothGiven: 400, noneGiven: 400,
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
      "★★`/file-open` — 그림·PDF 를 그 형식 그대로(nosniff · 스크립트 금지 · **sandbox 없음** — 걸면 브라우저가 영상·음악을 재생하지 못한다) · 첨부 사본은 원래 이름 · **HTML·SVG·XML·JS·모르는 형식은 415**",
      safe(o.png!) && o.png!.type === "image/png" && safe(o.pdf!) && o.pdf!.type === "application/pdf" && safe(o.att!) && String(o.att!.disposition).endsWith(encodeURIComponent("원래 이름.png")) &&
        o.script.join() === "415,415,415,415,415", JSON.stringify(o)));
    const EVIL = "★그림 이름의 링크가 HTML 을 가리키면 415(진짜 파일의 형식으로 정한다)";
    out.push(typeof o.evil === "number" ? assert(EVIL, o.evil === 415, String(o.evil)) : skip(EVIL, o.evil.skipped));
    out.push(assert("거절 이유는 탭에 그대로 보이는 글이다", o.missing!.status === 404 && o.missing!.type === "text/plain; charset=utf-8" && o.missing!.text !== "" && o.missing!.nosniff === "nosniff", JSON.stringify(o.missing)));
    const all = [200, "0123456789", null, "10"];
    const wantRanges = { "bytes=0-1": [206, "01", "bytes 0-1/10", "2"], "bytes=2-": [206, "23456789", "bytes 2-9/10", "8"], "bytes=-3": [206, "789", "bytes 7-9/10", "3"], "bytes=5-99": [206, "56789", "bytes 5-9/10", "5"], "bytes=10-": [416, "", "bytes */10", o.ranges["bytes=10-"]?.[3]], "bytes=0-1,3-4": all, "bytes=4-2": all, x: all };
    out.push(assert("★구간 요청(영상·음악) — 한 구간만 206, 범위 밖 416, 여러 구간·모르는 모양은 전체", JSON.stringify(o.ranges) === JSON.stringify(wantRanges), JSON.stringify(o.ranges)));
    const media = /const FILE_MEDIA_EXTS = (\[[^\]]*\])/.exec(readSourceSync("packages/dashboard/js/file-kinds.js"));
    out.push(assert("★화면이 새 탭으로 보내는 형식 = 서버가 보여 주는 형식", media !== null && JSON.stringify((JSON.parse(media[1]!) as string[]).sort()) === JSON.stringify(o.exts.slice().sort()), JSON.stringify([media?.[1], o.exts])));

    // ── 기본 앱·폴더에서 보기 ──
    const l = g.launched;
    const mac = process.platform === "darwin";
    const LAUNCH = "★★`/file-launch` — 열기는 그 경로 하나를, 보여 주기는 파일을 고른 채(Linux 는 폴더) · read 토큰 403";
    const REFUSE = "★★여는 명령을 부르지 않는 것 — 등록 프로젝트·작업 폴더 밖(보여 주기는 실행이 아니라 된다)·실행 권한·실행되는 확장자(대소문자)·비밀·폴더·없음·상대 경로";
    const FAIL = "★명령이 실패하면(열 앱 없음) 성공으로 답하지 않는다";
    if ("skipped" in l) for (const n of [LAUNCH, REFUSE, FAIL]) out.push(skip(n, String(l.skipped)));
    else {
      const revealOf = (p: string): string => (mac ? ["-R", p] : [path.dirname(p)]).join();
      out.push(assert(LAUNCH, l.open!.status === 200 && l.open!.ran.join() === l.deck && l.reveal!.status === 200 && l.reveal!.ran.join() === revealOf(l.deck) && l.readToken!.status === 403 && l.readToken!.ran.length === 0, JSON.stringify({ open: l.open, reveal: l.reveal, readToken: l.readToken })));
      const no = (x: Launch | undefined, s: number): boolean => x !== undefined && x.status === s && x.ran.length === 0 && typeof x.error === "string" && x.error !== "";
      out.push(assert(REFUSE, no(l.outside, 403) && l.outsideReveal!.status === 200 && l.outsideReveal!.ran.join() === revealOf(l.hostPpt) && no(l.plusX, 403) && JSON.stringify(l.runs) === JSON.stringify(Array(5).fill([403, 0])) &&
        no(l.secret, 403) && no(l.dir, 403) && no(l.missing, 404) && no(l.relative, 400) && no(l.none, 400), JSON.stringify(l)));
      out.push(assert(FAIL, l.fail!.status === 502 && l.fail!.ran.length === 1 && typeof l.fail!.error === "string", JSON.stringify(l.fail)));
    }

    // ── 기본 앱으로 여는 자리: 홈 `workspace/` ──
    const w = g.workspace;
    const WS_OPEN = "★★홈 `workspace/` 안 문서는 기본 앱으로 열리고 보여 주기도 된다 · `workspace/` 가 없으면 404";
    const WS_RUN = "★★`workspace/` 안이라도 실행 권한·실행되는 확장자·비밀 파일·`.app` 번들은 열지 않는다";
    const WS_OUT = "★★`workspace/` 밖은 그대로 거절 — 이름이 비슷한 폴더·`data/`·홈 바로 아래·`..`·밖을 가리키는 폴더/파일 링크 · 이유를 말한다";
    const WS_ARROW = "★★↗(`/open-path`)도 같은 자리 — `workspace/` 의 문서·폴더는 열고 `.app`·비밀·실행되는 것·밖은 거절 · 프로젝트 안 소스(`.py`·`.env.local`)는 종전대로 연다";
    const WS_LINK = "★★`workspace` 자리가 밖을 가리키는 링크면 그 너머는 열리지 않고, 등록 프로젝트는 그대로 열린다";
    if ("skipped" in w) for (const n of [WS_OPEN, WS_RUN, WS_OUT, WS_ARROW, WS_LINK]) out.push(skip(n, w.skipped));
    else {
      const eq = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);
      const refusedAll = (n: number): unknown[] => Array(n).fill([403, 0]);
      out.push(assert(WS_OPEN, w.open.status === 200 && eq(w.open.ran, [w.doc]) && w.reveal.status === 200 && eq(w.reveal.ran, mac ? ["-R", w.doc] : [path.dirname(w.doc)]) && w.absent.status === 404 && w.absent.ran.length === 0, JSON.stringify([w.open, w.reveal, w.absent])));
      out.push(assert(WS_RUN, eq(w.runs, refusedAll(6)), JSON.stringify(w.runs)));
      out.push(assert(WS_OUT, w.outside.length >= 5 && eq(w.outside, refusedAll(w.outside.length)) && typeof w.outsideWhy === "string" && w.outsideWhy.includes("workspace"), JSON.stringify([w.outside, w.outsideWhy])));
      out.push(assert(WS_ARROW, eq(w.arrowRefused, Array(8).fill(403)) && eq(w.arrow, Array(4).fill(200)) && eq(w.arrowRan, w.arrowWant), JSON.stringify([w.arrowRefused, w.arrow, w.arrowRan, w.arrowWant])));
      out.push(assert(WS_LINK, eq(w.linked, [[[403, 0]], 403, 200]), JSON.stringify(w.linked)));
    }

    // ── Windows 의 «열기»(2026-12-25) — 가짜 explorer. 진짜 Windows 의 이름 해석(끝 점·8.3·스트림)은 여기서 못 본다. ──
    const v = g.windows;
    const WIN_RUN = "★★Windows 에서는 프로젝트 안에서도 실행·설치·스크립트·바로 가기를 열지 않는다(↗·«열기» 둘 다) — 대소문자·이중 확장자·이름이 확장자뿐인 것·끝 점/공백·`:`·링크·짧은 이름 · 이유를 말한다";
    const WIN_OPEN = "★★Windows 에서 글·문서·이름만 비슷한 파일·`example.com` 폴더는 종전대로 열리고, 거절한 것은 하나도 실행되지 않았다";
    const KEPT = "★macOS·Linux 에서는 프로젝트 안의 `.bat`·`.js`·`.py` 가 종전대로 열린다";
    if ("skipped" in v) for (const n of [WIN_RUN, WIN_OPEN, KEPT]) out.push(skip(n, v.skipped));
    else {
      out.push(assert(WIN_RUN, v.opened.length === 0 && v.links === 2, JSON.stringify([v.links, v.opened])));
      out.push(assert(WIN_OPEN, v.refusedOk.length === 0 && v.want.length === 17 && JSON.stringify(v.ran) === JSON.stringify(v.want), JSON.stringify([v.refusedOk, v.ran, v.want])));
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
