/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * 회귀: **긴 마크다운 미리보기·목차·줄바꿈** (2026-12-30 — 설계 docs/decisions/2026-12-30-large-markdown-preview.md).
 *
 *  ① 덩어리씩 그린 결과가 채팅 렌더러(`setChatBody`)와 같다 ② 상한을 넘은 자리는 글을 잃지 않고 원문이다
 *  ③ 2MiB 를 넘는 글은 덩어리 경계에서 나뉘고 이으면 파일과 바이트까지 같다 · 앞부분의 링크 정의 · 바뀐 파일
 *  ④ 목차 ⑤ 해석 실패·답 없는 작업 스레드·도중에 바꾼 화면 ⑥ 줄바꿈 단추
 * 등급: **동작** — 진짜 대시보드 파일과 marked 를 미니 DOM 에서 돌린다. 안 닫힌 태그의 처리·진짜 작업 스레드·배치·속도는 여기서 못 본다(격리 Chrome·WebKit 시험).
 */
import fs from "node:fs";
import { assert, type Assertion, type RegressionCheck } from "./_framework.js";
import type { Req, Reply } from "./_dashboard-upload-dom.js";
import { boot } from "./file-actions-menu.js";
import type { MElement } from "./_mini-dom.js";

type R = Record<string, any>;
const eq = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);
/** 처음 갈리는 자리(같으면 길이). */
const differ = (a: string, b: string): number => { let i = 0; while (i < a.length && a[i] === b[i]) i += 1; return i; };

export const check: RegressionCheck = {
  name: "markdown-preview",
  guards: "20만 자를 넘는 마크다운이 원문으로만 나오던 것 — 서식과 목차로 보이되, 나쁜 글 하나에 화면이 멈추거나 나눈 자리에서 표·목록·코드가 깨지거나 글이 빠지지 않게",
  run: async (): Promise<Assertion[]> => {
    const out: Assertion[] = [];
    const add = (name: string, ok: boolean, detail: unknown): void => { out.push(assert(name, ok, JSON.stringify(detail)?.slice(0, 1200))); };
    const files: Record<string, string> = {};
    let limit = Infinity; // 서버처럼 바이트로, 줄 끝에 맞춰 자른다
    let version = "v1";
    let answer: ((r: Req) => Reply) | null = null;
    const t = await boot({ view: (r) => {
      if (answer) return answer(r);
      const q = new URLSearchParams(r.url.split("?")[1]);
      const all = Buffer.from(files[q.get("path") ?? ""] ?? "", "utf8");
      const from = Number(q.get("offset"));
      let to = Math.min(all.length, from + limit);
      if (to < all.length) { const nl = all.lastIndexOf(10, to - 1); if (nl >= from) to = nl + 1; }
      return { status: 200, body: { content: all.subarray(from, to).toString("utf8"), size: all.length, version, ...(to < all.length ? { next: to } : {}) } };
    } });
    t.dash.run('window.hljs = undefined');
    const ctx = t.dash.ctx as R;
    const top = (): MElement => t.doc.querySelectorAll(".fv-back").at(-1) as MElement;
    const q = (s: string): MElement | null => top().querySelector(s) as MElement | null;
    const all = (s: string): MElement[] => top().querySelectorAll(s) as MElement[];
    const done = (): boolean => q(".fv-code") !== null || q(".fv-md")?.dataset.mdSrc !== undefined;
    const settle = async (): Promise<void> => { await t.clock.advance(1); for (let i = 0; i < 20_000 && !done(); i += 1) await t.clock.advance(1); await t.clock.advance(1); };
    const open = async (p: string, content?: string): Promise<void> => {
      if (content !== undefined) files[p] = content;
      t.closeView(); ctx.__p = p;
      t.dash.run('void openFileView(null, { path: __p, name: __p.split("/").pop(), mime: "", bytes: 0, origin: "", opener: null })');
      await settle();
    };
    const note = (): string => (q(".fv-note")?.hidden ? "" : q(".fv-note")?.textContent ?? "");
    const press = async (b: MElement): Promise<void> => { b.click(); await settle(); };
    const part = (key: string): MElement => all(".fv-parts button").find((b) => b.textContent === t.i18n(key)) as MElement;
    const html = (el: MElement): string => { const go = (n: any): string => n.nodeType === 3 ? n._data : `<${n.tagName}${[...n.attrs].map(([k, v]: [string, string]) => ` ${k}=${v}`).join("")}>${n.childNodes.map(go).join("")}</>`; return el.childNodes.map(go).join(""); };
    const chat = (src: string, p: string): MElement => { ctx.__s = src; ctx.__p = p; return t.dash.run('(() => { const m = document.createElement("div"); setChatBody(m, __s, true, __p); return m; })()') as MElement; };

    const RICH = [
      "# 제목 **굵게**", "", "본문 [다음](../n.md) `코드` [참조][A b] <kbd>K</kbd> 끝  ", "줄바꿈", "", "- 하나", "  - 둘", "    1. 셋", "", "  느슨한", "- [x] 한 일", "- [ ] 할 일", "",
      "| 가 | 나 |", "|:--|--:|", "| a\\|b | `x` |", "| 짧은 행 |", "", "> 인용", "> > 겹침", "> ```js", "> # 가짜", "> ```", "", "```ts", "# 가짜 제목", "<b>글자</b>", "```", "",
      "<details><summary>접기</summary>", "", "## 안쪽", "", "</details>", "", "밑줄 제목", "===", "", "\t들여쓴 코드", "", "[a B]: ref.md \"제목\"", "[a b]: 둘째.md", "", "---", "", "C:\\a 와 [윈](C:\\x\\.y.md)", "", "",
    ].join("\n");

    const NEST = "````\n```\n````\n\n"; // 울타리 줄이 홀수지만 모두 닫혔다

    // ── ① 같은 결과 ──────────────────────────────────────────────────────
    {
      const bad: unknown[] = [];
      const cases: Record<string, string> = {
        짧은: RICH, 긴: RICH + ("보통 글 **굵게** [가](a.md)\n\n".repeat(80) + "## 절\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\n").repeat(140) + RICH, CRLF: RICH.replace(/\n/g, "\r\n"), CR: RICH.replace(/\n/g, "\r"),
        "안 닫은 코드": RICH + "```\n끝 # 가짜\n", 빈: "", "긴 문단이 든 짧은 글": "가 **나** ".repeat(5_000) + "\n\n# 끝",
        "겹친 울타리": NEST + "끝 # 가짜\n", "여러 묶음에 걸친 접기": "<details><summary>접기</summary>\n\n" + "안쪽 글\n\n".repeat(900) + "</details>\n\n뒤",
        "안 닫은 접기 속 나쁜 태그": '앞\n\n<details><summary>s</summary>\n\n<a href="javascript:x()" onclick="y()">나쁨</a>\n\n<b onclick="z()">글</b>\n',
      };
      for (const [name, src] of Object.entries(cases)) {
        await open("/w/d/x.md", src);
        const want = html(chat(src, "/w/d/x.md")), got = html(q(".fv-md") as MElement);
        if (got !== want || /javascript:|onclick/.test(got) || note() !== "" || q(".fv-md")?.dataset.mdSrc !== src) { const i = differ(got, want); bad.push([name, note(), q(".fv-md")?.dataset.mdSrc === src, i, want.slice(i, i + 80), got.slice(i, i + 80)]); }
      }
      add("★★덩어리씩 그려도 채팅 렌더러와 결과가 같다 — 목록·할 일·표·인용·코드·접기·참조·Windows 링크, CRLF·CR, 닫지 않은 코드, 묶음에 걸친 접기, 20만 자를 넘는 글 · 안 닫은 태그로 끝나도 정화한다 · 담는 원문도 그대로다", bad.length === 0, bad);
      const threads = ctx.__workers.length;
      await open("/w/d/s.md", RICH); const short = ctx.__workers.length - threads;
      await open("/w/d/l.md", cases["긴"]); const long = ctx.__workers.slice(threads);
      add("★20만 자 이하는 화면에서 바로, 넘으면 작업 스레드에서 나누고 스레드를 끝낸다", short === 0 && long.length === 1 && long[0].url === "/js/markdown.js" && long[0].ended === true, { short, n: long.length });
    }

    // ── ② 상한 ──────────────────────────────────────────────────────────
    {
      const PAD = "보통 글\n\n".repeat(40_000);
      const text = (): string => q(".fv-md")!.textContent;
      const got: R = {}, lost: string[] = [];
      const show = async (p: string, src: string): Promise<void> => { await open(p, src); if (q(".fv-md")?.dataset.mdSrc !== src) lost.push(p); };
      await show("/w/a.md", "**앞**\n\n" + "가 **나** ".repeat(4_000) + "&lt;\n\n**뒤**\n\n" + PAD);
      got.para = [note(), text().includes("가 **나** 가 **나**"), text().includes("&lt;\n") || text().includes("&lt;"), all(".fv-md strong").length];
      await show("/w/b.md", "**앞**\n\n```\n" + "코드\n".repeat(80_000) + "```\n\n**뒤** [r][z]\n\n[z]: z.md\n");
      got.block = [note(), all(".fv-md pre.md-raw").length, q("pre.md-raw")?.textContent === "```\n" + "코드\n".repeat(80_000) + "```\n", all(".fv-md strong").length, all("a[data-file-path]").length];
      await show("/w/c.md", "**앞**\n\n" + Array.from({ length: 900 }, (_, i) => `문단${i}번\n\n`).join("") + "가 ".repeat(15_000) + "<object>\n\n# 감춘 제목\n\n" + PAD + "끝글");
      const twice = Array.from({ length: 900 }, (_, i) => text().split(`문단${i}번`).length).filter((n) => n !== 2).length; // 서식과 원문이 만나는 자리에서 빠지거나 겹친 글
      got.tag = [note(), all("h1").length, all(".fv-md strong").length, text().includes("<object>\n\n# 감춘 제목"), text().endsWith("끝글"), twice, all(".fv-md p").length > 100];
      await show("/w/d.md", "|" + "a|".repeat(5_000) + "\n|" + "-|".repeat(5_000) + "\n" + "|x|\n".repeat(1_000) + "\n**뒤**\n\n| a | b |\n|---|---|\n| 1 | 2 |\n");
      got.cells = [note(), all("table").length, all(".fv-md strong").length, text().includes("|x|\n|x|")];
      await show("/w/e.md", "**앞**\n\n" + "[n] ".repeat(2_000) + "\n\n끝\n\n[n]: " + "u".repeat(3_000) + "\n");
      got.refs = [note(), text().includes("[n] [n]"), all("a").length, text().includes("끝")];
      const M = t.i18n("fv.mdRest"), HID = "# 감춘 제목\n\n";
      for (const [k, src] of [["안 닫은 묶음", "**앞**\n\n<object>\n\n" + HID + PAD + PAD + "끝글"], ["태그가 든 덩어리", "**앞**\n\n" + ("> " + "가".repeat(5_000) + "\n").repeat(45) + "> <object>\n\n" + HID + "끝글"]] as const) {
        await show("/w/h.md", src); got[k] = [note(), all("h1").length, text().includes(HID), text().endsWith("끝글")];
      }
      add("★★상한을 넘은 문단·덩어리·표·참조는 **글을 잃지 않고** 원문이 되고 앞뒤 서식은 남는다 · 그 안에서 태그가 열렸으면 거기부터 끝까지 원문이다(감춘 제목이 드러나지 않게) · 그렇게 말한다 · 담는 원문은 이어 붙인 뒷부분까지다",
        lost.length === 0 && eq(got, { para: [M, true, true, 2], block: [M, 1, true, 2, 1], tag: [M, 0, 1, true, true, 0, true], cells: [M, 1, 1, true], refs: [M, true, 0, true], "안 닫은 묶음": [M, 0, true, true], "태그가 든 덩어리": [M, 0, true, true] }), { lost, got });
    }

    // ── ③ 나누기 ────────────────────────────────────────────────────────
    {
      const bad: unknown[] = [];
      const BASE = ["| 가 | 나 |", "|---|---|", ...Array.from({ length: 12 }, (_, i) => `| 칸${i} | [링크${i}](d/${i}.md) |`), "", "- 하나", "", "  이어진 문단", "- 둘", "", "", "```md", "# 가짜", "코드 한글", "```", "", "글 [r1]", "", "[r1]: 정의.md", "", "# 제목 한글", "", "\t탭 코드", "", "> 인용", "이어진 인용", ""].join("\n");
      const docs: Record<string, string> = { LF: BASE.repeat(4), CRLF: BASE.repeat(4).replace(/\n/g, "\r\n"), "CR 섞임": ("옛\r줄\n" + BASE).repeat(3), "겹친 울타리": (NEST + BASE.repeat(2)).repeat(2) + BASE.repeat(2) };
      let cuts = 0;
      for (const [name, src] of Object.entries(docs)) for (limit = 900; limit < 1_500; limit += 37) {
        await open("/w/big.md", src);
        const whole = chat(src, "/w/big.md");
        const seen: string[] = []; let raw = ""; const nums: string[] = [];
        for (let guard = 0; guard < 60; guard += 1) {
          if (q(".fv-md") === null) { bad.push([name, limit, "원문으로 바뀜", note()]); break; }
          seen.push(html(q(".fv-md") as MElement)); raw += q(".fv-md")!.dataset.mdSrc;
          await press(q(".fv-raw") as MElement); nums.push(q(".fv-gutter")!.textContent.split("\n")[0]!);
          await press(q(".fv-raw") as MElement);
          if (part("fv.next").disabled) break;
          await press(part("fv.next")); cuts += 1;
        }
        if (raw !== src) bad.push([name, limit, "바이트가 다르다", raw.length, src.length]);
        // 첫 정의가 앞부분에 있으므로 뒤 부분의 `[r1]` 도 모두 링크다 · 이은 서식이 통째로 그린 것과 같다
        const joined = seen.join("").replace(/\s+/g, ""), one = html(whole).replace(/\s+/g, "");
        if (joined !== one) { const i = differ(joined, one); bad.push([name, limit, "서식이 다르다", one.slice(i - 40, i + 60), joined.slice(i - 40, i + 60)]); }
        if (nums[0] !== "1" || nums.some((n, i) => i > 0 && Number(n) <= Number(nums[i - 1]))) bad.push([name, limit, "줄 번호", nums]);
        if (bad.length > 4) break;
      }
      add("★★나뉜 글을 끝까지 넘기며 이은 원문은 파일과 같고 이은 서식은 통째로 그린 것과 같다 — 표·목록·코드·인용·정의·한글이 경계에 걸려도 · 원문 화면의 줄 번호도 이어진다", bad.length === 0 && cuts > 60, { cuts, bad });

      // 되돌아가기 · 바뀐 파일 · 나눌 수 없는 글
      limit = 400;
      const A = "[x]\n\n" + "앞 글자\n\n".repeat(60) + "[x]: 늦은.md\n\n[x] 여기\n\n" + "뒤 글자\n\n".repeat(40);
      await open("/w/r.md", A);
      const refs: number[] = [all("a[data-file-path]").length];
      while (!part("fv.next").disabled) { await press(part("fv.next")); refs.push(all("a[data-file-path]").length); }
      while (!part("fv.prev").disabled) await press(part("fv.prev"));
      const again = [all("a[data-file-path]").length, q(".fv-md")!.textContent.startsWith("[x]"), note()];
      const before = ctx.__workers.length; while (!part("fv.next").disabled) await press(part("fv.next")); const lastAside = ctx.__workers.length - before;
      while (!part("fv.prev").disabled) await press(part("fv.prev"));
      add("★나뉜 글은 짧은 마지막 부분도 작업 스레드에서 나눈다", lastAside === refs.length - 1 && refs.length > 1, { lastAside, n: refs.length });
      add("★되돌아간 첫 부분에 뒤에서 본 링크 정의가 섞이지 않는다 · 나눠 보인다고 말한다", refs[0] === 0 && refs.reduce((a, b) => a + b, 0) === 1 && eq(again, [0, true, t.i18n("fv.splitMd")]), { refs, again });
      const K = "[k]: 먼저.md\n\n" + "앞 글자\n\n".repeat(60) + "[k] 여기\n\n[k]: 나중.md\n\n" + "뒤 글자\n\n".repeat(80) + "[k] 끝\n", kept: Array<string | null> = [];
      await open("/w/k.md", K);
      for (;;) { kept.push(...all("a[data-file-path]").map((a) => a.getAttribute("data-file-path"))); if (part("fv.next").disabled) break; await press(part("fv.next")); }
      add("★같은 이름의 링크 정의는 나뉜 글에서도 앞부분의 것이 이긴다(여러 부분을 건너서도)", eq(kept, ["/w/먼저.md", "/w/먼저.md"]), kept);
      // 잘린 끝의 덩어리는 뒤가 붙으면 뜻이 바뀐다 — 안 닫힌 제목이 다음 줄의 정의를 삼키고, CR 만 쓰는 글은 주소 가운데서 잘린다
      const hrefs = (): Array<string | null> => all("a[data-file-path]").map((a) => a.getAttribute("data-file-path")), ends: unknown[] = [];
      const QUOTE = "# 앞 [이동][x]\n\n" + "앞 글자\n\n".repeat(30) + '> [a]: a.md\n> "제목 시작\n>\n> [x]: wrong.md\n', REST = '> 제목 끝"\n\n';
      for (const src of [QUOTE + REST + "[x]: right.md\n\n[이동][x]\n", QUOTE + REST + "[이동][x]\n"]) {
        limit = Buffer.byteLength(QUOTE) + 3; await open("/w/q.md", src); ends.push(hrefs()); await press(part("fv.next")); ends.push([hrefs(), part("fv.next").disabled]);
        await press(part("fv.prev")); await press(part("fv.next")); ends.push(hrefs());
      }
      const CUT = "앞 글자\r\r".repeat(30) + "[k]: 앞"; limit = Buffer.byteLength(CUT); await open("/w/cr.md", CUT + "뒤.md\r\r[글][k]\r"); await press(part("fv.next")); ends.push(hrefs());
      // 안 닫힌 접기 때문에 경계가 더 물러나면, 다시 읽을 글의 정의는 넘기지 않는다
      const FOLD = "# " + "가".repeat(4_100) + '\n\n<details>\n\n[a]: a.md\n"제목 시작\n\n[x]: wrong.md\n\n# 임시\n'; limit = Buffer.byteLength(FOLD) + 3;
      await open("/w/fold.md", FOLD + '제목 끝"\n\n[x]: right.md\n\n[이동][x]\n\n</details>\n'); await press(part("fv.next")); ends.push(hrefs());
      add("★★아직 이어질 수 있는 끝 덩어리의 링크 정의는 쓰지 않는다 — 다음 부분의 링크가 엉뚱한 파일로 가거나 없는 링크가 생기지 않는다(되돌아갔다 와도)", eq(ends, [[], [["/w/right.md"], true], ["/w/right.md"], [], [[], true], [], ["/w/앞뒤.md"], ["/w/right.md"]]), ends);
      limit = 60_000; const WIDE = "a ".repeat(11_000);
      await open("/w/w.md", "# 앞\n\n" + WIDE + "\n\n" + "글\n\n".repeat(9_000) + "**둘**\n\n" + WIDE + "<object>\n\n끝글");
      const wide: unknown[] = [note()]; while (!part("fv.next").disabled) await press(part("fv.next"));
      const tail = q(".fv-md")!.textContent; wide.push(note(), tail.includes(WIDE + "<object>\n\n끝글"), q(".fv-md")!.dataset.mdSrc!.endsWith(WIDE + "<object>\n\n끝글"));
      const W = t.i18n("fv.splitMd") + " · " + t.i18n("fv.mdRest");
      add("★나뉜 글에서도 서식을 못 입힌 문단과 뒷부분은 원문으로 남고 그렇게 말한다", eq(wide, [W, W, true, true]), wide); limit = 400;
      await open("/w/r.md", A); await press(part("fv.next"));
      const body = q(".fv-md"), heads = ctx.__workers.length; (q(".fv-file") as MElement).scrollTop = 55; answer = () => ({ status: 500, body: { error: "못 읽음" } });
      await press(part("fv.next")); const failed = [q(".fv-md") === body, q(".fv-file")!.scrollTop, ctx.__workers.length - heads, note(), t.toast(), part("fv.next").disabled, part("fv.prev").disabled]; answer = null;
      add("★다음 부분을 못 읽으면 보던 서식과 자리를 그대로 두고(다시 나누지 않는다) 단추가 풀린다", eq(failed, [true, 55, 0, t.i18n("fv.splitMd"), "못 읽음", false, false]), failed);
      await open("/w/r.md", A);
      version = "v2"; await press(part("fv.next"));
      const moved = [all(".fv-md").length, all(".fv-code").length, note().includes(t.i18n("fv.changed")), note().includes(t.i18n("fv.mdFailed")), part("fv.again").hidden, (q(".fv-raw") as MElement).hidden]; version = "v1";
      await open("/w/r.md", A); answer = () => ({ status: 409, body: { error: "바뀜" } }); await press(part("fv.next")); answer = null;
      const gone = [all(".fv-md").length, all(".fv-code").length, note().includes(t.i18n("fv.changed")), note().includes(t.i18n("fv.mdFailed")), part("fv.again").hidden, (q(".fv-raw") as MElement).hidden];
      await open("/w/t.md", "| a | b |\n|---|---|\n" + "| 1 | 2 |\n".repeat(200));
      const table = [all(".fv-md").length, q(".fv-code")!.textContent.startsWith("| a | b |"), note()];
      await press(part("fv.next")); table.push(all(".fv-md").length, part("fv.prev").disabled);
      answer = () => ({ status: 200, body: { content: "글\uFFFD\n\n둘\n\n셋\n", size: 5_000, version: "v1", next: 12 } });
      await open("/w/bin.md"); const euc = [all(".fv-md").length, note()]; answer = null;
      const F = t.i18n("fv.split") + " · " + t.i18n("fv.mdFailed");
      add("★★연 뒤에 바뀐 파일·한 덩어리가 한 부분을 다 채운 글·UTF-8 이 아닌 글은 그 부분부터 원문이고 이유를 말한다 · 계속 넘겨 볼 수 있다",
        eq(moved, [0, 1, true, true, false, true]) && eq(gone, moved) && eq(table, [0, true, F, 0, false]) && eq(euc, [0, F]), { moved, gone, table, euc });
      limit = Infinity;
    }

    // ── ④ 목차 ──────────────────────────────────────────────────────────
    {
      const src = "# 하나\n\n## 같은 제목\n\n글\n\n```\n# 가짜\n```\n\n<details><summary>s</summary>\n\n## 같은 제목\n\n</details>\n\n### 셋 `코드`\n\n#\n";
      await open("/w/toc.md", src);
      const toc = q(".fv-toc") as MElement, button = all(".fv-jump").find((b) => b.textContent === t.i18n("fv.toc")) as MElement;
      const first = [button.hidden, toc.hidden, all(".fv-toc-item").map((b) => `${b.dataset.level}${b.textContent}`)];
      const heads = all(".fv-md h2"), box = q(".fv-file") as MElement;
      (heads[0] as any).rect = { left: 0, top: 100 }; (heads[1] as any).rect = { left: 0, top: 500 }; (box as any).rect = { left: 0, top: 20 };
      let covering = false;
      ctx.getComputedStyle = () => ({ position: covering ? "absolute" : "static" });
      button.click(); const shown = [toc.hidden, button.getAttribute("aria-expanded")];
      const details = q(".fv-md details") as any; details.open = false;
      all(".fv-toc-item")[2]!.click();
      const jumped = [box.scrollTop, t.doc.activeElement === heads[1], details.open, toc.hidden];
      box.scrollTop = 0; all(".fv-toc-item")[1]!.click(); jumped.push(box.scrollTop, t.doc.activeElement === heads[0]);
      add("★★목차는 그려진 제목만 순서대로다(코드 속 `#`·빈 제목 제외) · 같은 이름이 둘이어도 고른 자리로 가고 초점도 옮긴다 · 접힌 곳이면 편다 · 처음엔 닫혀 있다",
        eq(first, [false, true, ["1하나", "2같은 제목", "2같은 제목", "3셋 코드"]]) && eq(shown, [false, "true"]) && eq(jumped, [472, true, true, false, 72, true]), { first, shown, jumped });
      covering = true;
      t.fire(all(".fv-toc-item")[0]!, "keydown", { key: "Escape" });
      const esc = [toc.hidden, t.doc.querySelectorAll(".fv-back").length, t.doc.activeElement === button];
      button.click(); all(".fv-toc-item")[0]!.click(); esc.push(toc.hidden);
      t.fire(button, "keydown", { key: "Escape" }); esc.push(t.doc.querySelectorAll(".fv-back").length);
      add("★좁은 화면에서 본문을 덮은 목차는 Esc 나 고르기로 목차만 닫힌다 · 다음 Esc 가 창을 닫는다", eq(esc, [true, 1, true, true, 0]), esc);
      // 덮은 채로 본문이 바뀌면 목차도 닫힌다 — 안 그러면 보이지 않는 목차가 Esc 를 삼키고, 서식으로 돌아올 때 다시 덮는다
      const tocButton = (): MElement => all(".fv-jump").find((b) => b.textContent === t.i18n("fv.toc")) as MElement, swap: unknown[] = [];
      await open("/w/toc.md"); tocButton().click(); swap.push(q(".fv-toc")!.hidden); await press(q(".fv-raw") as MElement); await press(q(".fv-raw") as MElement); swap.push(q(".fv-toc")!.hidden, tocButton().getAttribute("aria-expanded"));
      tocButton().click(); await press(q(".fv-raw") as MElement); t.fire(q(".fv-raw") as MElement, "keydown", { key: "Escape" }); swap.push(t.doc.querySelectorAll(".fv-back").length);
      limit = 60; await open("/w/few.md", "# 앞\n\n## 앞 둘\n\n" + "글 하나\n\n".repeat(20)); tocButton().click(); swap.push(q(".fv-toc")!.hidden); await press(part("fv.next")); swap.push(tocButton().hidden);
      t.fire(q(".fv-raw") as MElement, "keydown", { key: "Escape" }); swap.push(t.doc.querySelectorAll(".fv-back").length);
      await open("/w/more.md", "# 앞\n\n## 둘\n\n".repeat(20)); tocButton().click(); await press(part("fv.next")); swap.push(q(".fv-toc")!.hidden, tocButton().hidden); const BLOCK = "```\n" + "코드 글\n".repeat(41_000) + "```\n"; limit = Buffer.byteLength(BLOCK) + 5;
      covering = false; await open("/w/tail.md", "# 앞\n\n## 둘\n\n" + BLOCK); tocButton().click(); await press(part("fv.next")); const empty = [part("fv.next").disabled, all(".fv-toc-item").length, q(".fv-toc")!.classList.contains("off")]; limit = Infinity;
      await open("/w/toc.md"); tocButton().click(); await press(q(".fv-raw") as MElement); t.fire(q(".fv-raw") as MElement, "keydown", { key: "Escape" }); swap.push(t.doc.querySelectorAll(".fv-back").length);
      await open("/w/toc.md"); tocButton().click(); await press(q(".fv-raw") as MElement); await press(q(".fv-raw") as MElement); swap.push(q(".fv-toc")!.hidden); covering = true;
      add("★본문을 덮은 목차는 원문으로 바꾸거나 다른 부분으로 옮기면 닫힌다 — 다음 Esc 한 번이 창을 닫고, 서식으로 돌아와도 본문이 보인다 · 넓은 화면에서는 연 채로 남되, 제목 없는 부분에서는 빈 칸을 남기지 않는다", eq(empty, [true, 0, true]) && eq(swap, [false, true, "false", 0, false, true, 0, true, false, 0, false]), { swap, empty });
      await open("/w/toc.md"); const b2 = all(".fv-jump").find((b) => b.textContent === t.i18n("fv.toc")) as MElement;
      await press(q(".fv-raw") as MElement); const inRaw = b2.hidden; await press(q(".fv-raw") as MElement); const backIn = [b2.hidden, all(".fv-toc-item").length];
      await open("/w/one.md", "# 하나뿐\n\n글"); const one = all(".fv-jump").find((b) => b.textContent === t.i18n("fv.toc"))!.hidden;
      await open("/w/many.md", "# h\n\n".repeat(5_010)); const many = [all(".fv-toc-item").length, all(".fv-toc-note").map((e) => e.textContent)];
      limit = 300; await open("/w/parts.md", "# 앞\n\n## 앞 둘\n\n".repeat(10) + "# 뒤\n\n".repeat(60)); const p1 = all(".fv-toc-item").length; await press(part("fv.next"));
      const parts = [p1 > 1, all(".fv-toc-note")[0]?.textContent, all(".fv-toc-item").length === all(".fv-md h1,.fv-md h2").length]; limit = Infinity;
      add("★원문에서는 목차를 숨기고 서식으로 돌아오면 그대로다(두 번 쌓이지 않는다) · 제목이 하나면 단추가 없다 · 5,000개를 넘으면 생략을 적는다 · 나뉜 글은 보고 있는 부분의 목차라고 적는다",
        inRaw === true && eq(backIn, [false, 4]) && one === true && eq(many, [5_000, [t.i18n("fv.tocMore")]]) && eq(parts, [true, t.i18n("fv.tocPart"), true]), { inRaw, backIn, one, many, parts });
    }

    // ── ⑤ 실패와 멈춤 ───────────────────────────────────────────────────
    {
      const LONG = "글 하나\n\n".repeat(40_000), F = t.i18n("fv.mdFailed");
      ctx.__hang = true;
      ctx.__p = "/w/hang.md"; files["/w/hang.md"] = LONG; t.closeView();
      t.dash.run('void openFileView(null, { path: __p, name: "hang.md", mime: "", bytes: 0, origin: "", opener: null })');
      await t.clock.advance(4_900); const w = ctx.__workers.at(-1); const waiting = [all(".fv-code").length, w.ended, note()];
      await t.clock.advance(400); const timed = [q(".fv-code")?.textContent === LONG.replace(/\n$/, ""), note(), w.ended, (q(".fv-raw") as MElement).hidden];
      // 기다리다 원문으로 바꾸거나 닫으면 스레드를 바로 끝내고, 보던 화면은 건드리지 않는다
      const start = async (): Promise<any> => { ctx.__p = "/w/hang.md"; t.closeView(); t.dash.run('void openFileView(null, { path: __p, name: "hang.md", mime: "", bytes: 0, origin: "", opener: null })'); await t.clock.advance(50); return ctx.__workers.at(-1); };
      const w1 = await start(); (q(".fv-raw") as MElement).click(); (q(".fv-file") as MElement).scrollTop = 77; await t.clock.advance(300); const left = [w1.ended]; await t.clock.advance(6_000);
      left.push(q(".fv-file")!.scrollTop as never, note() as never, (q(".fv-raw") as MElement).hidden as never);
      const w2 = await start(); (q(".fv-raw") as MElement).click(); (q(".fv-raw") as MElement).click(); await t.clock.advance(50); left.push(note() as never); t.closeView(); await t.clock.advance(300); left.push(w2.ended);
      ctx.__hang = false;
      const Real = ctx.Worker; ctx.Worker = class { constructor() { throw new Error("막힘"); } };
      await open("/w/hang.md"); const blocked = [q(".fv-code") !== null, note()]; ctx.Worker = Real;
      const lexer = ctx.window.marked.Lexer; t.dash.run("window.marked.Lexer = class { constructor() { throw new Error('깨짐'); } }");
      await open("/w/bad.md", "# 짧은 글"); const threw = [q(".fv-code")?.textContent, note()]; ctx.window.marked.Lexer = lexer;
      add("★★작업 스레드가 5초 안에 답하지 않거나 못 뜨거나 해석기가 던지면 원문과 이유다(짧은 글도) · 스레드는 끝낸다 · 기다리다 원문으로 바꾸거나 닫으면 바로 끝내고 보던 자리는 그대로다",
        eq(left, [true, 77, "", false, t.i18n("fv.loading"), true]) && eq(waiting, [0, false, t.i18n("fv.loading")]) && eq(timed, [true, F, true, true]) && eq(blocked, [true, F]) && eq(threw, ["# 짧은 글", F]), { waiting, timed, left, blocked, threw });

      // 그리는 도중 — 원문으로 바꾸거나 닫으면 옛 그리기가 멈춘다
      let now = 0; const later = ctx.setTimeout;
      ctx.performance = { now: () => (now += 20) }; ctx.setTimeout = (f: () => void, ms = 0) => later(f, Math.max(1, ms)); // 두 덩어리마다 화면에 양보하고, 양보마다 1ms 가 흐른다
      files["/w/slow.md"] = "# 제목\n\n글 하나\n\n".repeat(150); ctx.__p = "/w/slow.md"; t.closeView();
      t.dash.run('void openFileView(null, { path: __p, name: "slow.md", mime: "", bytes: 0, origin: "", opener: null })');
      await t.clock.advance(3); const early = [q(".fv-md")!.dataset.mdSrc === undefined, all(".fv-md p").length < 150];
      (q(".fv-raw") as MElement).click(); await t.clock.advance(50); const swapped = [all(".fv-md").length, all(".fv-code").length, note()];
      (q(".fv-raw") as MElement).click(); await settle(); const redrawn = [all(".fv-md p").length];
      await press(q(".fv-raw") as MElement); (q(".fv-raw") as MElement).click(); await t.clock.advance(3); (q(".fv-raw") as MElement).click(); (q(".fv-raw") as MElement).click(); await settle(); await t.clock.advance(200);
      redrawn.push(all(".fv-md p").length, all(".fv-toc-item").length); // 멈추지 않은 옛 그리기는 목차에 제 제목을 보탠다
      add("★그리는 동안에도 화면에 양보하고, 도중에 원문으로 바꾸면 옛 그리기는 멈춘다 · 다시 서식으로 바꾸면 처음부터 온전히 그린다", eq([early, swapped, redrawn], [[true, true], [0, 1, ""], [150, 150, 150]]), { early, swapped, redrawn });
      ctx.performance = performance; ctx.setTimeout = later;
    }

    // ── ⑥ 줄바꿈 ────────────────────────────────────────────────────────
    {
      const got: R = {};
      t.dash.run('window.hljs = { highlight: () => ({ value: "색" }) }');
      for (const name of ["a.txt", "a.log", "LICENSE", "a.json", "a.ts", "a.csv", "a.jsonl", "a.md"]) {
        await open("/w/" + name, "긴 줄\n둘\n"); if (name === "a.md") await press(q(".fv-raw") as MElement);
        const b = all(".fv-jump").find((x) => x.textContent === t.i18n("fv.wrap")) as MElement, box = q(".fv-file") as MElement;
        const on = box.classList.contains("fv-wrap"); b.click();
        got[name] = [b.hidden, on, box.classList.contains("fv-wrap"), b.getAttribute("aria-pressed") === String(!on)];
      }
      await open("/w/a.md"); const inFormatted = (all(".fv-jump").find((x) => x.textContent === t.i18n("fv.wrap")) as MElement).hidden;
      add("★글(txt·log·확장자 없는 것·마크다운 원문)은 접어서, JSON·JSONL·소스·CSV 는 지금처럼 접지 않고 시작한다 · 단추로 바꾼다 · 서식 화면에는 단추가 없다",
        inFormatted === true && Object.entries(got).every(([k, v]) => eq(v, [false, !/json|ts$|csv/.test(k), /json|ts$|csv/.test(k), true])), { inFormatted, got });
    }
    // ── ⑦ 아주 긴 줄 ─────────────────────────────────────────────────────
    {
      const long = "가나다 ".repeat(5_000), src = `앞\n둘\n${long}\n뒤\n${"나".repeat(9_000)}\n${"e, \u0301".repeat(3_000)}\n끝`;
      const look = (el: MElement): unknown => { const cuts = [...el.querySelectorAll(".plain-cut")].map((x) => x.textContent as string); return [el.textContent === src, cuts.length, Math.max(...cuts.filter((x) => x.includes(" ")).map((x) => x.length)) < 4_010, cuts.some((x) => x.startsWith("\u0301")), cuts.filter((x) => x.startsWith("나")).map((x) => x.length), el.childNodes[0].textContent]; };
      const want = [true, 9, true, false, [9_000], "앞\n둘\n"];
      await open("/w/long.txt", src); const plain = look(q(".fv-code") as MElement);
      await open("/w/short.txt", "가 \n".repeat(3_000)); const short = [all(".plain-cut").length, q(".fv-code")!.childNodes.length];
      const code = "```\n" + ("가나다 ".repeat(2_000) + "\n").repeat(30) + "```\n";
      await open("/w/block.md", "앞\n\n" + code + "\n뒤\n"); const block = [q("pre.md-raw")?.textContent === code + "\n" || q("pre.md-raw")?.textContent === code, all("pre.md-raw .plain-cut").length > 30];
      const tail = "가나다 ".repeat(6_000) + "<object>\n\n";
      await open("/w/tail.md", "앞\n\n" + tail + "보통 글\n\n".repeat(40_000)); const rest = [q("pre.md-raw")?.textContent.includes(tail), all("pre.md-raw .plain-cut").length > 1];
      const laid = /\.plain-cut \{ display:inline-block; \}/.test(fs.readFileSync("packages/dashboard/app.css", "utf8")); // 따로 배치되지 않으면 나눠도 느리다
      add("★아주 긴 줄은 띄어쓰기·부호 뒤에서 조각으로 나눠 배치하고 글자는 그대로다(원문·서식 못 입힌 덩어리·뒷부분) · 결합 문자와 끊을 곳 없는 줄은 가르지 않고, 보통 글은 한 덩어리다", eq([plain, short, block, rest, laid], [want, [0, 1], [true, true], [true, true], true]), { plain, short, block, rest, laid });
    }
    return out;
  },
};
