/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * 회귀: **턴 밖 잡 통지(독립 출력 표식)는 대시보드에서 그 대화 턴의 답으로 흡수되지 않는다** (2026-12-15 정태님 «새로고침하니까 에러 난거 보인다»).
 *
 * 사고(합성 재현, `docs/decisions/2026-12-15-background-failure-notice-delivery.md` §2): 매니저 실패 raw 통지·한도 안내가 표식 없이 발행돼
 *  `renderChannelMessage` 가 닫힌 카드(텍스트 조각을 낸 턴)에선 글을 버리고 직전 답의 답글 좌표만 덮었고, 열린 카드에선 진행 말풍선을 그 글로 바꿨다.
 * 고침은 서버가 기존 «독립 출력» 계약(`standalone`)을 다는 것 — 이 검사는 그 표식(`outbound:<ts>:<n>`)을 단 송신 이벤트가 대시보드 제품 js(VM+미니 DOM)에서
 *  ①닫힌 카드: 새 말풍선 1개 · 직전 답 좌표 불변 · 새로고침도 1개 ②열린 카드: 진행 말풍선·작업 중 표시 불변 · 진짜 답 1개 · 새로고침과 같은 글 집합인지 본다.
 *  대조로 **표식 없는 같은 글**이 흡수되는 것(재현 조건)을 같이 잰다.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import { assert, assertIsolated, type Assertion, type RegressionCheck } from "./_framework.js";
import { internalTextHelpersSource, makeDomContext } from "./_mini-dom.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "../../..");
const src = (rel: string): string => readFileSync(path.join(ROOT, rel), "utf8");
const section = (s: string, start: string, end: string | null): string => {
  const a = s.indexOf(start);
  if (a < 0) throw new Error(`제품 경계 없음: ${start}`);
  if (end === null) return s.slice(a);
  const b = s.indexOf(end, a + start.length);
  if (b < 0) throw new Error(`제품 경계 없음: ${end}`);
  return s.slice(a, b);
};

/** 대시보드 한 화면 — 제품 js 를 새 VM 에 싣는다. */
const screen = (tk: string) => {
  const counters = { done: 0 };
  const vtItems: Array<{ node: any }> = [];
  const vtIndex = new Map<any, number>();
  const { ctx, document } = makeDomContext({
    setInterval: () => 0, setTimeout: () => 0, clearTimeout() {}, requestAnimationFrame: () => 0,
    firstEvent: false, evCount: 0, currentView: "chat", showOverview() {},
    fmtTime: () => "12:00", i18n: (k: string) => k, currentLocale: () => "en",
    handleActivityLiveEvent() {}, typeClass: () => "t-other", applyFilter() {}, LOG_SINK_MAX: 50,
    isEndpointThread: () => false, activeThreadKey: tk, pendingQueued: [] as unknown[],
    isActiveThread: (k: string) => k === tk,
    bumpUnread() {}, markTurnActive() {}, markTurnDone: () => { counters.done += 1; }, scheduleErrClear() {}, cancelErrClear() {},
    handleWorkerActivity: () => false, activityByStep: new Map(), stepKey: (x: string, y: unknown) => `${x}|${String(y)}`,
    annotateToolDuration() {}, skillStepInfo: () => null, setTurnPhase() {}, ADAPTERS: ["claude", "codex", "openai"],
    vtItems, vtIndex,
    vtAppend: (n: any) => { vtItems.push({ node: n }); vtIndex.set(n, vtItems.length - 1); },
    vtPrependOlder: (ns: any[]) => { vtItems.unshift(...ns.map((n) => ({ node: n }))); vtIndex.clear(); vtItems.forEach((it, i) => vtIndex.set(it.node, i)); },
    vtOwns: () => false, vtReposition() {},
    setChatBody: (n: any, t: string) => { n.textContent = String(t ?? ""); },
    localChatCount: 0, refreshChatEmpty() {}, scrollChatToNewest() {}, assistantName: "tiguclaw",
    vtClear() {}, cardByThread: new Map(), setOldestCursor() {}, scheduleRelayout() {},
    makeCardCaret: () => document.createElement("span"), buildChannelBadge: () => null,
    renderLocalChat() {}, cancelQueuedBubble() {}, fmtElapsed: () => "",
    buildActivityLine: () => document.createElement("div"),
    chatKindBuilders: new Map(), renderedPromptOptionKeys: new Set(),
  });
  ctx.evCountEl = document.createElement("span");
  ctx.logSink = document.createElement("div");
  vm.createContext(ctx);
  const run = <T>(code: string): T => vm.runInContext(code, ctx) as T;
  const hist = src("packages/dashboard/js/history-render.js");
  const virt = src("packages/dashboard/js/virtualization.js");
  run(section(src("packages/dashboard/js/chat-core.js"), "      const renderedMsgKeys = new Set();", "      /**\n       * 빈 채팅 자리에"));
  run(section(virt, "      const vtTsOf =", "      // 하단 재-pin"));
  run(section(virt, "      const confirmTurnGroupTs =", "      // 과거 배치"));
  run(section(virt, "      const vtCursorFromNodes = (nodes) => {", "      const vtCap = () => {"));
  run(section(virt, "      const agentOfThread = (thread) => {", "      // delta-only 턴"));
  run(section(virt, "      const createDeltaGroup = (p, ts, adapter, thread) => {", "      // 진행(타이핑) 버블을"));
  run(section(virt, "      const ensureReplyBubble = (card, ts) => {", "\n\n"));
  run(section(virt, "      const vtNearestTo = (ts, items) => {", "      window.vtScrollToTs = async"));
  run(section(hist, "      const buildHistoryDiv = (entry) => {", "      // ── 페이지네이션 상태"));
  run(internalTextHelpersSource(false));
  run(src("packages/dashboard/js/token-delta.js"));
  run(section(src("packages/dashboard/js/channel-hints.js"), "      const renderChannelMessage = (ev, ts) => {", null));
  run(src("packages/dashboard/js/sse.js"));
  const renderEvent = run<(e: unknown) => void>("renderEvent");
  const textOf = (node: any): string =>
    [node, ...node.querySelectorAll(".chat-message")].filter((n: any) => n.classList?.contains("chat-message")).map((n: any) => String(n.textContent ?? "")).join("|");
  return {
    /** 검색 결과 이동이 고른 항목의 글(`searchHitPick` — 제품 함수) · 대조용 종전 «가장 가까운 줄»(`vtNearestTo`). */
    searchLands: (ref: { id?: number; ts: number }): string => { ctx.__ref = ref; const it = run<any>("searchHitPick(__ref)(vtItems)"); return it ? textOf(it.node) : "(없음)"; },
    /** 페이지 당기기 판정(`jumpToMessageTs` covered — `pick(vtItems, true) !== null`)이 보는 **원래 반환값**이 정확히 null 인가. */
    strongIsNull: (ref: { id?: number; ts: number }): boolean => { ctx.__ref = ref; return run<boolean>("searchHitPick(__ref)(vtItems, true) === null"); },
    nearestLands: (ts: number): string => { ctx.__ts = ts; const it = run<any>("vtNearestTo(__ts, vtItems)"); return it ? textOf(it.node) : "(없음)"; },
    ev: (e: unknown) => renderEvent(e),
    /** `markTurnDone` 호출 수 — 작업 중 표시를 끈 횟수(sse.js). */
    doneCalls: (): number => counters.done,
    /** 그 대화 카드의 마지막 텍스트 말풍선(직전 답)의 답글 좌표(`data-rowts`) — 없으면 null. */
    rowTs: (): string | null => (ctx.cardByThread as Map<string, any>).get(tk)?.lastTextBubble?.dataset?.rowts ?? null,
    history: (entries: unknown[], activities: unknown[]) => { ctx.__e = entries; ctx.__a = activities; run("renderHistoryBatch(__e, __a, false)"); },
    /** 화면에 보이는 글 — 말풍선 본문(`.chat-message`) 전부, 화면 순서. */
    texts: (): string[] =>
      vtItems.flatMap((it) => [it.node, ...it.node.querySelectorAll(".chat-message")])
        .filter((n) => n.classList?.contains("chat-message"))
        .map((n) => String(n.textContent ?? "")),
  };
};


const NOTICE = "⚠️ 백그라운드 작업 'bg'이(가) 실패했습니다.";
const SID = "outbound:1797000000000:7";

export const check: RegressionCheck = {
  name: "job-notice-not-turn-answer",
  guards:
    "매니저 실패 raw 통지·한도 안내가 대시보드에서 그 대화의 닫힌 턴 카드에 흡수돼 실시간 0번(새로고침 후에만 보임)·직전 답 답글 좌표 오염, 열린 턴의 진행 말풍선을 덮고 작업 중 표시를 끄던 것",
  run: async (): Promise<Assertion[]> => {
    assertIsolated();
    const out: Assertion[] = [];
    const tU = 1_797_000_000_000;
    const turn = (s: ReturnType<typeof screen>, tk: string, at: number, q: string, a: string | null) => {
      s.ev({ type: "channel.message.in", ts: at, payload: { threadKey: tk, text: q } });
      s.ev({ type: "llm.delta", ts: at + 99, payload: { threadKey: tk, adapter: "openai", delta: a ?? "부분" } });
      if (a !== null) {
        s.ev({ type: "llm.activity", ts: at + 100, payload: { threadKey: tk, adapter: "openai", kind: "text", seq: 0, label: "text", detail: "", text: a } });
        s.ev({ type: "channel.message.out", ts: at + 200, payload: { threadKey: tk, text: a } });
      }
    };
    const actsOf = (tk: string, at: number, a: string) => [{ ts: at + 100, threadKey: tk, adapter: "openai", kind: "text", seq: 0, label: "text", detail: "", text: a }];

    // ① 닫힌 카드 — 앞 턴이 끝난 뒤 통지
    for (const marked of [true, false]) {
      const tk = `dashboard:jnta-closed-${marked ? "m" : "u"}`;
      const live = screen(tk);
      turn(live, tk, tU, "질문", "답");
      const before = live.rowTs();
      live.ev({ type: "channel.message.out", ts: tU + 5000, payload: { threadKey: tk, text: NOTICE, ...(marked ? { standalone: SID } : {}) } });
      const lv = live.texts();
      const after = live.rowTs();
      const refresh = screen(tk);
      refresh.history([
        { id: 1, ts: tU, role: "user", text: "질문", threadKey: tk },
        { id: 2, ts: tU + 200, role: "assistant", text: "답", threadKey: tk },
        { id: 3, ts: tU + 5000, role: "assistant", text: NOTICE, threadKey: tk, ...(marked ? { data: { standalone: SID } } : {}) },
      ], actsOf(tk, tU, "답"));
      const rf = refresh.texts();
      if (marked) {
        out.push(assert(
          "★표식 단 통지 — 닫힌 카드(텍스트 조각 낸 턴) 뒤에 실시간 새 말풍선 1개 · 직전 답의 답글 좌표 불변 · 새로고침도 같은 글",
          JSON.stringify(lv) === JSON.stringify(["질문", "답", NOTICE]) && before !== null && after === before && JSON.stringify(rf) === JSON.stringify(lv),
          { live: lv, refresh: rf, rowts: [before, after] },
        ));
      } else {
        out.push(assert(
          "재현 조건 — 표식 없는 같은 글은 닫힌 카드에 흡수된다(실시간에 없고 직전 답 좌표가 통지 시각으로 바뀜)",
          !lv.includes(NOTICE) && after !== before && rf.includes(NOTICE),
          { live: lv, refresh: rf, rowts: [before, after] },
        ));
      }
    }

    // ② 열린 카드 — 다른 턴이 스트리밍 중일 때 통지
    for (const marked of [true, false]) {
      const tk = `dashboard:jnta-open-${marked ? "m" : "u"}`;
      const live = screen(tk);
      turn(live, tk, tU, "질문2", null); // 진행 말풍선 «부분», 아직 답 없음
      const doneBefore = live.doneCalls();
      live.ev({ type: "channel.message.out", ts: tU + 3000, payload: { threadKey: tk, text: NOTICE, ...(marked ? { standalone: SID } : {}) } });
      const mid = live.texts();
      const doneByNotice = live.doneCalls() - doneBefore;
      live.ev({ type: "llm.activity", ts: tU + 4000, payload: { threadKey: tk, adapter: "openai", kind: "text", seq: 0, label: "text", detail: "", text: "최종답" } });
      live.ev({ type: "channel.message.out", ts: tU + 4100, payload: { threadKey: tk, text: "최종답" } });
      const lv = live.texts();
      const refresh = screen(tk);
      refresh.history([
        { id: 1, ts: tU, role: "user", text: "질문2", threadKey: tk },
        { id: 2, ts: tU + 3000, role: "assistant", text: NOTICE, threadKey: tk, ...(marked ? { data: { standalone: SID } } : {}) },
        { id: 3, ts: tU + 4100, role: "assistant", text: "최종답", threadKey: tk },
      ], actsOf(tk, tU + 3900, "최종답"));
      const rf = refresh.texts();
      const count = (xs: string[], t: string): number => xs.filter((x) => x === t).length;
      if (marked) {
        out.push(assert(
          "★표식 단 통지 — 열린 턴의 진행 말풍선(«부분»)을 덮지 않고 작업 중 표시도 안 끈다 · 통지 1개 · 이후 진짜 답 1개 · 새로고침도 각 1개",
          mid.includes("부분") && count(mid, NOTICE) === 1 && doneByNotice === 0 &&
            count(lv, NOTICE) === 1 && count(lv, "최종답") === 1 && !lv.includes("부분") &&
            count(rf, NOTICE) === 1 && count(rf, "최종답") === 1,
          { mid, doneByNotice, live: lv, refresh: rf },
        ));
      } else {
        out.push(assert(
          "재현 조건 — 표식 없는 같은 글은 진행 말풍선을 덮고 작업 중 표시를 끈다",
          !mid.includes("부분") && doneByNotice > 0,
          { mid, doneByNotice },
        ));
      }
    }
    return out;
  },
};
