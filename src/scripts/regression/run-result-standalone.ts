/**
 * 회귀: **실행형 커맨드(`run:`)의 늦은 결과는 독립 출력이다** (2026-12-08).
 *
 * 사고(v0.90.0 Chromium 합성 SSE 재현): `run:` 이 끝나 결과가 오면 그 사이 같은 대화에서 마감된 턴 카드의 «답 확정» 분기
 *  (`channel-hints.js` 세그먼트 분기)에 흡수돼 결과 글이 사라지고, 그 턴 답 말풍선의 행 좌표(`data-rowts`)가 결과 시각으로 바뀌었다.
 *  열린 턴이면 진행 말풍선 본문을 결과로 덮고 그 턴을 닫았다(진행 표시·경과 시간 고정). 이력에선 세그먼트 뒤 행이라 «중복» 으로 버려지고,
 *  진행 턴 이어받기는 그 행을 «답» 으로 세어 열린 턴을 끝난 턴으로 그렸다.
 *
 * 지키는 것: 발행 원천(`startRun` → `replyCommand(standalone)`)의 표식이 저장(`data.standalone`)·라이브·이력·탭 전환·이력 보류·재연결 replay
 *  어디서나 **정확히 1회 독립 말풍선**으로 보이고, 다른 턴의 본문·행 좌표·진행·경과 시간 고정을 바꾸지 않는다.
 *  표식 없는 평범한 비서 out 은 종전처럼 턴을 마감·승격한다(양성 대조). 서버 쪽 실제 셸 경로는 `project-common-commands` 자식이 잰다.
 *
 * 등급: **동작** — 제품 원문(`channel-hints`·`sse`·`history-render`·`tabs` 등)을 mini-dom 에 그대로 싣고 SSE 처리 함수(`renderEvent`)로 흘린다.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { bootDashboard, dashSource, DASH_JS, jsonResponse, makeClock } from "./_mini-dom.js";
import { assert, assertIsolated, i18nForContext, type Assertion, type RegressionCheck } from "./_framework.js";

type R = Record<string, any>;
export type SourceOverrides = Record<string, string>;

const RUN_TEXT = "✅ crun 끝 · RUN-RESULT-MARK";
const RUN_FAIL = "❌ crun 실패 · RUN-FAIL-MARK";
const SID = "shell-run-1"; // 독립 출력 식별자 = 그 실행의 셸 id(서버 `startRun`).
const SID2 = "shell-run-2";

const boot = (overrides: SourceOverrides, history: () => { entries: R[]; activities: R[] }) => {
  const clock = makeClock();
  const fetch = async (url: string): Promise<any> => (url.startsWith("/api/chat-history") ? jsonResponse(history()) : jsonResponse({}, 404));
  const dom = bootDashboard({
    clock, i18n: i18nForContext, allIds: true, upTo: "util.js", fetch, // 아무것도 미리 싣지 않는다 — 아래가 순서대로(변이 사본 포함) 싣는다.
    extra: { EventSource: class { onmessage = null; onerror = null; onopen = null; addEventListener() {} close() {} } },
  });
  const files = JSON.parse(readFileSync(path.join(DASH_JS, "_manifest.json"), "utf8")) as string[];
  for (const name of files.slice(0, files.indexOf("tabs.js") + 1)) {
    const source = overrides[name] ?? dashSource(name);
    // 자동 부팅(이력 로드→SSE 연결)은 떼고, 아래가 실제 함수를 직접 부른다.
    dom.run(name === "tabs.js" ? source.slice(0, source.indexOf("      // 과거 대화 이력을 먼저 복원한 뒤 SSE 연결")) : source, name);
  }
  dom.run(`currentView = 'chat';
    globalThis.__walk = () => { const all = []; const w = (n) => { all.push(n); for (const c of (n.children || [])) w(c); }; for (const it of vtItems) w(it.node); return all; };
    globalThis.__bodies = (t) => __walk().filter((n) => (" " + (n.className || "") + " ").includes(" chat-message ") && String(n.textContent).includes(t)).length;`);
  return { ...dom, clock };
};

/** 변이 주입은 읽은 제품 원문의 메모리 사본에만 한다. 기본 회귀는 언제나 디스크의 제품 원문. */
export const runStandalone = async (overrides: SourceOverrides = {}): Promise<Assertion[]> => {
  assertIsolated();
  const out: Assertion[] = [];
  const probe = async (name: string, f: () => Promise<void> | void): Promise<void> => {
    try { await f(); } catch (e) { out.push(assert(name + " (unexpected exception)", false, String(e))); }
  };
  let hist: { entries: R[]; activities: R[] } = { entries: [], activities: [] };
  const t0 = Date.now() - 5_000; // 진행 표시 판정(2분 창) 안의 서버 시각.
  const ev = (type: string, ts: number, payload: R): string => `renderEvent(${JSON.stringify({ type, ts, payload })})`;

  // ── 라이브 ① 마감된 카드(텍스트 세그먼트로 답한 턴) 뒤의 결과 ───────────────────────────────
  await probe("live closed card", async () => {
    const d = boot(overrides, () => hist);
    const T = "dashboard:run-closed";
    const R_ = (c: string): any => d.run(c);
    R_(`activeThreadKey = '${T}'`);
    R_(ev("channel.message.in", t0, { threadKey: T, channel: "dashboard", text: "질문" }));
    R_(ev("llm.activity", t0 + 1, { threadKey: T, adapter: "codex", seq: 0, kind: "text", label: "text", text: "보통 답", ts: t0 + 1 }));
    R_(ev("channel.message.out", t0 + 2, { threadKey: T, channel: "dashboard", text: "보통 답", turn: { id: "turn-a" } }));
    const rowts = (): unknown => R_(`(() => { const c = cardByThread.get('${T}'); return c && c.lastTextBubble ? c.lastTextBubble.dataset.rowts ?? null : null; })()`);
    const before = { rowts: rowts(), items: R_(`vtItems.length`) };
    R_(ev("channel.message.out", t0 + 10, { threadKey: T, channel: "dashboard", text: RUN_TEXT, standalone: SID }));
    // 재연결 replay — 같은 이벤트를 다시 받아도 한 번.
    R_(ev("channel.message.out", t0 + 10, { threadKey: T, channel: "dashboard", text: RUN_TEXT, standalone: SID }));
    const after = { rowts: rowts(), items: R_(`vtItems.length`), run: R_(`__bodies(${JSON.stringify(RUN_TEXT)})`), answer: R_(`__bodies("보통 답")`) };
    out.push(assert(
      "★라이브: 마감된 답 카드 뒤 늦은 실행 결과 — 독립 말풍선 1(재연결 replay 포함) · 직전 답 말풍선 1·행 좌표(`data-rowts`) 그대로",
      before.rowts === String(t0 + 2) && after.rowts === String(t0 + 2) && after.run === 1 && after.answer === 1 && after.items === before.items + 1,
      { before, after },
    ));
  });

  // ── 라이브 ② 열린 델타 진행 말풍선 사이의 결과 → 그 턴의 최종 답 ───────────────────────────
  await probe("live open delta", async () => {
    const d = boot(overrides, () => hist);
    const T = "dashboard:run-delta";
    const R_ = (c: string): any => d.run(c);
    R_(`activeThreadKey = '${T}'`);
    R_(ev("channel.message.in", t0, { threadKey: T, channel: "dashboard", text: "질문" }));
    R_(ev("llm.delta", t0 + 1, { threadKey: T, adapter: "codex", seq: 0, delta: "부분 답" }));
    const state = (): any => R_(`(() => { const c = cardByThread.get('${T}'); return { closed: !!(c && c.closed), streaming: !!(c && c.replyMsg && c.replyMsg.classList.contains('streaming')), raw: c ? c.replyRaw : null, active: activeTurns.has('${T}') }; })()`);
    const before = state();
    R_(ev("channel.message.out", t0 + 5, { threadKey: T, channel: "dashboard", text: RUN_FAIL, standalone: SID2 }));
    const mid = { ...state(), run: R_(`__bodies(${JSON.stringify(RUN_FAIL)})`), partial: R_(`__bodies("부분 답")`) };
    R_(ev("channel.message.out", t0 + 9, { threadKey: T, channel: "dashboard", text: "최종 답 전체", turn: { id: "turn-b" } }));
    const end = { ...state(), run: R_(`__bodies(${JSON.stringify(RUN_FAIL)})`), final: R_(`__bodies("최종 답 전체")`), partial: R_(`__bodies("부분 답")`) };
    out.push(assert(
      "★라이브: 열린 델타 턴 사이 결과(실패) — 진행 말풍선 본문·커서·열림·진행 표시 그대로, 결과는 독립 1 / 뒤의 최종 답은 그 진행 말풍선으로 승격(답 1·부분 글 0)·턴 마감(양성 대조)",
      before.streaming && before.active && !mid.closed && mid.streaming && mid.raw === "부분 답" && mid.active && mid.run === 1 && mid.partial === 1 &&
        end.closed && !end.active && end.run === 1 && end.final === 1 && end.partial === 0,
      { before, mid, end },
    ));
  });

  // ── 라이브 ③ 세그먼트와 최종 답 사이의 결과 ────────────────────────────────────────
  await probe("live segment then answer", async () => {
    const d = boot(overrides, () => hist);
    const T = "dashboard:run-seg";
    const R_ = (c: string): any => d.run(c);
    R_(`activeThreadKey = '${T}'`);
    R_(ev("channel.message.in", t0, { threadKey: T, channel: "dashboard", text: "질문" }));
    R_(ev("llm.activity", t0 + 1, { threadKey: T, adapter: "codex", seq: 0, kind: "tool", label: "Read", detail: "a.ts", ts: t0 + 1 }));
    R_(ev("llm.activity", t0 + 2, { threadKey: T, adapter: "codex", seq: 1, kind: "text", label: "text", text: "세그먼트 답", ts: t0 + 2 }));
    const card = (): any => R_(`(() => { const c = cardByThread.get('${T}'); return { closed: !!c.closed, done: !!(c.el && c.el.classList.contains('done')), elapsed: c.elapsedEl ? c.elapsedEl.textContent : null, rowts: c.lastTextBubble ? c.lastTextBubble.dataset.rowts ?? null : null, active: activeTurns.has('${T}') }; })()`);
    R_(ev("channel.message.out", t0 + 5, { threadKey: T, channel: "dashboard", text: RUN_TEXT, standalone: SID }));
    // 경과 시간 — 결과 뒤에도 진행 틱이 계속 갱신한다(카드 시작을 65초 앞으로 당기고 틱 1회).
    R_(`cardByThread.get('${T}').startTs = Date.now() - 65000`);
    await d.clock.advance(1100);
    const mid = { ...card(), run: R_(`__bodies(${JSON.stringify(RUN_TEXT)})`) };
    R_(ev("channel.message.out", t0 + 9, { threadKey: T, channel: "dashboard", text: "세그먼트 답", turn: { id: "turn-c" } }));
    const frozen = card().elapsed;
    // 최종 답 뒤에는 고정 — 시작을 더 당기고 틱이 돌아도 그대로.
    R_(`cardByThread.get('${T}').startTs = Date.now() - 600000`);
    await d.clock.advance(1100);
    const end = { ...card(), run: R_(`__bodies(${JSON.stringify(RUN_TEXT)})`), answer: R_(`__bodies("세그먼트 답")`) };
    out.push(assert(
      "★라이브: 세그먼트와 최종 답 사이 결과 — 그 턴은 열린 채(닫힘·완료·진행 해제 0, 행 좌표 없음, 경과 시간 계속 갱신)·결과 독립 1 / 최종 답이 오면 그때 마감·경과 고정·행 좌표=최종 답 시각·답 1",
      !mid.closed && !mid.done && mid.active && mid.rowts === null && mid.run === 1 && mid.elapsed === R_(`fmtElapsed(65000)`) &&
        end.closed && end.done && !end.active && end.rowts === String(t0 + 9) && end.run === 1 && end.answer === 1 && end.elapsed === frozen && end.elapsed !== R_(`fmtElapsed(600000)`),
      { mid, frozen, end },
    ));
  });

  // ── 안 본 배지 · 다른 탭(비활성 세션) ──────────────────────────────────────────────
  await probe("unread inactive", async () => {
    const d = boot(overrides, () => hist);
    const R_ = (c: string): any => d.run(c);
    R_(`activeThreadKey = 'dashboard:elsewhere'`);
    const O = "dashboard:run-other";
    R_(ev("channel.message.in", t0, { threadKey: O, channel: "dashboard", text: "질문" }));
    R_(ev("channel.message.out", t0 + 3, { threadKey: O, channel: "dashboard", text: RUN_TEXT, standalone: SID }));
    const st = { unread: R_(`unreadCount('${O}')`), active: R_(`activeTurns.has('${O}')`) };
    out.push(assert("다른 탭의 결과 — 안 본 배지는 오른다(종전 유지) · 그 탭에서 도는 턴의 진행 표시는 안 끈다", st.unread === 1 && st.active === true, st));
  });

  // ── 이력: 새로고침(초기 로드) · 탭 전환 진행 재개 · 이력 보류 · replay ──────────────────────
  const T = "dashboard:run-hist";
  const user = { id: 1, ts: t0, role: "user", threadKey: T, text: "질문" };
  const tool = { ts: t0 + 1, threadKey: T, seq: 0, kind: "tool", label: "Read", detail: "a.ts", adapter: "codex" };
  const seg = { ts: t0 + 2, threadKey: T, seq: 1, kind: "text", label: "text", text: "세그먼트 답", adapter: "codex" };
  const runRow = { id: 2, ts: t0 + 5, role: "assistant", threadKey: T, text: RUN_TEXT, data: { standalone: SID } };
  const answer = { id: 3, ts: t0 + 9, role: "assistant", threadKey: T, text: "세그먼트 답", turnId: "turn-h" };

  await probe("history reload", async () => {
    hist = { entries: [user, runRow, answer], activities: [tool, seg] };
    const d = boot(overrides, () => hist);
    const R_ = (c: string): any => d.run(c);
    R_(`activeThreadKey = '${T}'`);
    await d.run(`loadChatHistory()`);
    await d.clock.advance(50);
    R_(ev("channel.message.out", runRow.ts, { threadKey: T, channel: "dashboard", text: RUN_TEXT, standalone: SID })); // 재연결 replay
    const st = {
      run: R_(`__bodies(${JSON.stringify(RUN_TEXT)})`),
      answer: R_(`__bodies("세그먼트 답")`),
      segRow: R_(`(() => { const n = __walk().find((x) => x.dataset && x.dataset.seg === '1'); return n ? n.dataset.rowid ?? null : null; })()`),
    };
    out.push(assert(
      "★새로고침: 세그먼트와 답 행 사이의 결과 행 — 결과 1(replay 포함)·답 1(답 행은 세그먼트 중복으로 합쳐짐)·세그먼트 말풍선 행 id=답 행",
      st.run === 1 && st.answer === 1 && st.segRow === "3",
      st,
    ));
  });

  await probe("tab switch resume", async () => {
    // 아직 답 행이 없는 진행 턴: 결과 행이 마지막 텍스트 조각 뒤에 있어도 그 턴은 진행 중이다.
    hist = { entries: [user, runRow], activities: [tool, seg] };
    const d = boot(overrides, () => hist);
    const R_ = (c: string): any => d.run(c);
    R_(`openTabs = [{ threadKey: 'dashboard:home', name: 'home' }, { threadKey: '${T}', name: 'run' }]; activeThreadKey = 'dashboard:home'; markTurnActive('${T}')`);
    R_(`switchToThread('${T}')`);
    await d.run(`lastHistoryLoad`);
    await d.clock.advance(50);
    const mid = R_(`(() => { const c = cardByThread.get('${T}'); return { live: !!c && !c.closed, run: __bodies(${JSON.stringify(RUN_TEXT)}) }; })()`);
    R_(ev("channel.message.out", answer.ts, { threadKey: T, channel: "dashboard", text: "세그먼트 답", turn: { id: "turn-h" } }));
    const end = R_(`(() => { const c = cardByThread.get('${T}'); return { closed: !!c && !!c.closed, rowts: c && c.lastTextBubble ? c.lastTextBubble.dataset.rowts ?? null : null, answer: __bodies("세그먼트 답"), run: __bodies(${JSON.stringify(RUN_TEXT)}), active: activeTurns.has('${T}') }; })()`);
    out.push(assert(
      "★탭 전환: 진행 턴 이어받기가 결과 행을 «답» 으로 세지 않는다 — 진행 카드로 재개·결과 1 / 뒤 최종 답이 그 카드를 마감(답 1·행 좌표=답 시각)",
      mid.live && mid.run === 1 && end.closed && end.rowts === String(answer.ts) && end.answer === 1 && end.run === 1 && !end.active,
      { mid, end },
    ));
  });

  await probe("history hold", async () => {
    hist = { entries: [user, runRow, answer], activities: [tool, seg] };
    const d = boot(overrides, () => hist);
    const R_ = (c: string): any => d.run(c);
    R_(`activeThreadKey = '${T}'; beginHistoryLoad()`);
    // 이력 로드 창에 도착한 결과 — 보류됐다가 이력이 이미 그린 것으로 한 번만.
    R_(ev("channel.message.out", runRow.ts, { threadKey: T, channel: "dashboard", text: RUN_TEXT, standalone: SID }));
    const held = R_(`__bodies(${JSON.stringify(RUN_TEXT)})`);
    R_(`renderHistoryBatch(${JSON.stringify(hist.entries)}, ${JSON.stringify(hist.activities)}, false); endHistoryLoad()`);
    await d.clock.advance(50);
    // 이력에 아직 없는(방금 끝난) 결과도 보류 뒤 독립으로 한 번.
    R_(`beginHistoryLoad()`);
    R_(ev("channel.message.out", t0 + 20, { threadKey: T, channel: "dashboard", text: RUN_FAIL, standalone: SID2 }));
    R_(`endHistoryLoad()`);
    const st = { held, run: R_(`__bodies(${JSON.stringify(RUN_TEXT)})`), late: R_(`__bodies(${JSON.stringify(RUN_FAIL)})`), answer: R_(`__bodies("세그먼트 답")`) };
    out.push(assert("★이력 보류: 로드 창의 결과는 보류 → 이력과 겹치면 1·이력에 없으면 보류 뒤 1 · 답 1", st.held === 0 && st.run === 1 && st.late === 1 && st.answer === 1, st));
  });

  await probe("history tie", () => {
    // 같은 ms 에 결과 행과 (그 끝 글과 겹치는) 텍스트 조각이 있어도 결과 행은 «답» 이 아니라 자리를 옮기지 않는다(ts 정렬 그대로 — 행이 조각보다 먼저).
    const d = boot(overrides, () => hist);
    const X = t0 + 40;
    const units = d.run(`groupMergedItems(${JSON.stringify([user, { ...runRow, ts: X, id: 9, text: "출력 꼬리 · 끝" }])}, ${JSON.stringify([{ ...seg, ts: X, text: "끝" }])}).map((u) => u.kind)`) as string[];
    out.push(assert("이력 동률: 결과 행은 답 행 이동 대상이 아니다 — [사용자, 결과, 조각] 순서 그대로", JSON.stringify(units) === JSON.stringify(["msg", "msg", "text"]), units));
    // 같은 ms 에 [조각, 진짜 답 행, 결과 행](GPT R1) — 결과 행을 건너뛰고 진짜 답을 조각 뒤로 옮겨 합친다: 결과 1·답 1·조각에 답 행 id.
    const Y = t0 + 50;
    const u2 = d.run(`groupMergedItems(${JSON.stringify([user, { ...answer, ts: Y, id: 21 }, { ...runRow, ts: Y, id: 22 }])}, ${JSON.stringify([{ ...seg, ts: Y }])}).map((u) => u.kind === "text" ? { k: "text", rowId: u.act.rowId ?? null } : { k: u.kind, text: u.entry ? u.entry.text : null })`) as R[];
    const runs = u2.filter((u) => u.k === "msg" && u.text === RUN_TEXT).length;
    const answers = u2.filter((u) => u.k === "msg" && u.text === "세그먼트 답").length;
    out.push(assert("이력 동률: [조각·답·결과] 같은 ms — 결과 1 · 답 행은 조각에 합쳐짐(평 말풍선 0)·조각 행 id=답 행", runs === 1 && answers === 0 && u2.some((u) => u.k === "text" && u.rowId === 21), u2));
  });

  // ── 같은 ms 의 다른 비서 글(GPT R1) — 중복 제거 키가 갈린다 ─────────────────────────────
  for (const order of ["run-first", "answer-first"] as const) {
    await probe(`same ms live ${order}`, async () => {
      const d = boot(overrides, () => hist);
      const S = "dashboard:run-samems";
      const R_ = (c: string): any => d.run(c);
      R_(`activeThreadKey = '${S}'`);
      R_(ev("channel.message.in", t0, { threadKey: S, channel: "dashboard", text: "질문" }));
      R_(ev("llm.delta", t0 + 1, { threadKey: S, adapter: "codex", seq: 0, delta: "부분 답" }));
      const X = t0 + 7;
      const runEv = ev("channel.message.out", X, { threadKey: S, channel: "dashboard", text: RUN_TEXT, standalone: SID });
      const ansEv = ev("channel.message.out", X, { threadKey: S, channel: "dashboard", text: "같은 ms 최종 답", turn: { id: "turn-s" } });
      if (order === "run-first") { R_(runEv); R_(ansEv); } else { R_(ansEv); R_(runEv); }
      R_(runEv); R_(ansEv); // replay
      const st = R_(`(() => { const c = cardByThread.get('${S}'); return { run: __bodies(${JSON.stringify(RUN_TEXT)}), ans: __bodies("같은 ms 최종 답"), partial: __bodies("부분 답"), closed: !!(c && c.closed), active: activeTurns.has('${S}') }; })()`);
      out.push(assert(`★라이브 같은 ms(${order}): 결과 1 · 정상 답 1(진행 말풍선 승격, 부분 글 0)·마감 — replay 포함`, st.run === 1 && st.ans === 1 && st.partial === 0 && st.closed && !st.active, st));
    });
  }

  await probe("same ms two results", async () => {
    // 같은 ms 에 끝난 서로 다른 실행 둘(GPT R2) — 식별자로 키가 갈린다: 라이브·replay 각 1, 이력(행 id)·replay 각 1.
    const S = "dashboard:run-samems-two";
    const X = t0 + 60;
    const two = { entries: [{ ...user, threadKey: S }, { id: 41, ts: X, role: "assistant", threadKey: S, text: RUN_TEXT, data: { standalone: SID } }, { id: 42, ts: X, role: "assistant", threadKey: S, text: RUN_FAIL, data: { standalone: SID2 } }], activities: [] as R[] };
    const evA = ev("channel.message.out", X, { threadKey: S, channel: "dashboard", text: RUN_TEXT, standalone: SID });
    const evB = ev("channel.message.out", X, { threadKey: S, channel: "dashboard", text: RUN_FAIL, standalone: SID2 });
    const d = boot(overrides, () => two);
    const R_ = (c: string): any => d.run(c);
    R_(`activeThreadKey = '${S}'`);
    R_(evA); R_(evB); R_(evA); R_(evB);
    const live = { a: R_(`__bodies(${JSON.stringify(RUN_TEXT)})`), b: R_(`__bodies(${JSON.stringify(RUN_FAIL)})`) };
    const d2 = boot(overrides, () => two);
    d2.run(`activeThreadKey = '${S}'`);
    await d2.run(`loadChatHistory()`);
    await d2.clock.advance(50);
    d2.run(evA); d2.run(evB);
    const reload = { a: d2.run(`__bodies(${JSON.stringify(RUN_TEXT)})`), b: d2.run(`__bodies(${JSON.stringify(RUN_FAIL)})`) };
    out.push(assert("★같은 ms 의 서로 다른 실행 결과 둘 — 라이브(replay 포함) 각 1 · 새로고침(replay 포함) 각 1", live.a === 1 && live.b === 1 && reload.a === 1 && reload.b === 1, { live, reload }));
  });

  await probe("same ms history hold", async () => {
    // 이력 스냅샷엔 정상 답만 있고(같은 ms) 결과는 보류 큐에 — 결과가 답의 키에 막히지 않는다.
    const S = "dashboard:run-samems-hold";
    const X = t0 + 30;
    const snap = { entries: [{ ...user, threadKey: S }, { id: 31, ts: X, role: "assistant", threadKey: S, text: "보류 창 답" }], activities: [] as R[] };
    const d = boot(overrides, () => snap);
    const R_ = (c: string): any => d.run(c);
    R_(`activeThreadKey = '${S}'; beginHistoryLoad()`);
    R_(ev("channel.message.out", X, { threadKey: S, channel: "dashboard", text: RUN_TEXT, standalone: SID }));
    R_(ev("channel.message.out", X, { threadKey: S, channel: "dashboard", text: "보류 창 답" }));
    R_(`renderHistoryBatch(${JSON.stringify(snap.entries)}, [], false); endHistoryLoad()`);
    const st = { run: R_(`__bodies(${JSON.stringify(RUN_TEXT)})`), ans: R_(`__bodies("보류 창 답")`) };
    out.push(assert("★이력 보류 같은 ms: 이력이 그린 정상 답 1 · 보류된 결과 1(답 키에 안 막힘)", st.run === 1 && st.ans === 1, st));
  });

  await probe("history effort", () => {
    // 결과 행이 도구 런과 답 사이에 있어도 그 턴의 강도는 짝 모델 도구 카드에 간다(턴 경계를 끊지 않는다).
    const d = boot(overrides, () => hist);
    const units = d.run(`groupMergedItems(${JSON.stringify([user, runRow, { ...answer, model: "codex:m", reasoning: "high" }])}, ${JSON.stringify([{ ...tool, model: "codex:m" }, seg])}).map((u) => ({ k: u.kind, reasoning: u.reasoning ?? null }))`) as R[];
    out.push(assert("이력: 결과 행 뒤의 답이 그 턴 도구 카드에 강도를 넘긴다", units.some((u) => u.k === "turn" && u.reasoning === "high"), units));
  });

  await probe("vtCap key", async () => {
    // 가상화 상한이 가장 오래된 결과 말풍선을 떼면 그 식별자 키도 지운다 — 위로 다시 불러올 때 이력이 다시 그린다.
    const d = boot(overrides, () => hist);
    const S = "dashboard:run-cap";
    const R_ = (c: string): any => d.run(c);
    R_(`activeThreadKey = '${S}'`);
    R_(ev("channel.message.out", t0, { threadKey: S, channel: "dashboard", text: RUN_TEXT, standalone: SID }));
    const before = R_(`renderedMsgKeys.has(msgKey(${t0}, 'assistant', '${SID}'))`);
    R_(`for (let i = 0; i < VT_MAX_ITEMS; i++) { const n = document.createElement('div'); n.dataset.ts = String(${t0} + 1000 + i); const it = vtMakeItem(n); vtItems.push(it); vtIndex.set(n, it); } vtCap();`);
    const after = R_(`({ key: renderedMsgKeys.has(msgKey(${t0}, 'assistant', '${SID}')), gone: !__walk().some((n) => String(n.textContent).includes(${JSON.stringify(RUN_TEXT)})) })`);
    out.push(assert("가상화 상한: 뗀 결과 말풍선의 식별자 키도 지운다", before === true && after.key === false && after.gone === true, { before, after }));
  });

  // ── 판정 함수: 라이브 payload·이력 행 두 모양 ───────────────────────────────────────
  await probe("helper table", () => {
    // 판정 원문(변이 주입 시 그 사본)을 따로 싣는다 — 이미 실린 전역 const 는 바꿔 끼울 수 없다.
    const src = overrides["util.js"] ?? dashSource("util.js");
    const line = (/const standaloneIdOf = [^\n]*\n/.exec(src)?.[0] ?? "") + (/const isStandaloneMessage = [^\n]*\n/.exec(src)?.[0] ?? "");
    const ctx: R = {};
    vm.createContext(ctx);
    vm.runInContext(`${line}\nthis.f = isStandaloneMessage; this.id = standaloneIdOf;`, ctx);
    const cases: Array<[R | null, string]> = [
      [{ standalone: SID }, SID], [{ data: { standalone: SID } }, SID],
      [{ standalone: true }, ""], [{ standalone: "" }, ""], [{ data: { standalone: 1 } }, ""], [{ text: RUN_TEXT }, ""], [{ data: null }, ""], [{}, ""], [null, ""],
    ];
    const got = cases.map(([x]) => [ctx.id(x), ctx.f(x)]);
    out.push(assert("독립 판정·식별자는 명시 표식(빈 값 아닌 문자열 `standalone`, 라이브·이력)만 — 문구·비슷한 값은 아니다", cases.every(([, want], i) => got[i]![0] === want && got[i]![1] === (want !== "")), got));
  });
  return out;
};

export const check: RegressionCheck = {
  name: "run-result-standalone",
  guards:
    "실행형 커맨드(`run:`)의 늦은 결과가 같은 대화의 다른 턴 답 확정 분기에 흡수돼 사라지고 그 답의 행 좌표·진행 표시·경과 시간을 바꾸던 것 — 이력에선 세그먼트 중복으로 버려지고 진행 턴 이어받기가 «답» 으로 세던 것",
  run: () => runStandalone(),
};
