/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * 회귀: **답 끝에 붙은 런타임 안내는 대시보드 실시간·새로고침 모두에서 정확히 한 번 보인다** (2026-12-11, GPT R1 F1 · R2).
 *
 * 사고(코드 근거, `docs/decisions/2026-12-11-openai-tools-unsupported-honesty.md`): 도구 미지원 모델이 도구 없이 답하면 퍼사드가 답 끝에
 *  «도구 없이 만들었습니다» 안내를 붙인다. 그런데 대시보드 실시간 완료는 세그먼트를 낸 턴이면 답 행을 통째로 버려 **안내가 0번** 보였고,
 *  기록 행 상한(5만 자)은 본문 끝의 안내를 잘랐다. 고침 = 기록에선 본문 행과 **시스템 통지 행**(독립 출력)으로 가른다(`deliverTurnReply`) —
 *  채널 답은 본문+안내 한 덩어리 그대로.
 * 재는 것: ① 서버 — 실제 `deliverTurnReply` → 버스 → `event-persist` → chat_log(격리 자식 `_runtime-notice-child.ts`): 채널 답 안내 1회 ·
 *  본문 행엔 안내 없음 · 통지 행 1개(독립 출력·안 읽음 배지 없음) · 상한 꽉 찬 본문 · 빈 본문 · 뒤에 다른 꼬리 · 안내 없는 답은 종전 그대로.
 *  ② 화면 — 그 자식이 **실제로 낸 송신 이벤트**를 대시보드 제품 js(VM+미니 DOM)의 실시간 경로에, **실제로 저장된 행**을 새로고침 경로에 먹여
 *  두 화면 모두 답 본문 한 번 + 안내 한 번인지(세그먼트로 끝난 턴 · 텍스트→도구→완료 턴 · 세그먼트와 같은 ms — 시계 고정).
 *  ③ 소비처 좌표(GPT R3·R4) — 두 행의 순서·시각·id · 시각→행 조회 · 갈라내기 상한 · 검색 결과 이동(`searchHitPick`)이 각자 그 행에 내려앉는가.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import { assert, assertIsolated, spawnWithin, type Assertion, type RegressionCheck } from "./_framework.js";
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

type Out = { ts: number; payload: Record<string, any> };
type Row = Record<string, any>;
type Brief = { text: string; len: number; notices: number };
type Case = { sent: Brief[]; outs: Out[]; rows: Row[]; exact: Array<number | null>; turnRowId: number | null; segTs: number | null };

/** 대시보드 한 화면 — 제품 js 를 새 VM 에 싣는다. */
const screen = (tk: string) => {
  const vtItems: Array<{ node: any }> = [];
  const vtIndex = new Map<any, number>();
  const { ctx, document } = makeDomContext({
    setInterval: () => 0, setTimeout: () => 0, clearTimeout() {}, requestAnimationFrame: () => 0,
    firstEvent: false, evCount: 0, currentView: "chat", showOverview() {},
    fmtTime: () => "12:00", i18n: (k: string) => k, currentLocale: () => "en",
    handleActivityLiveEvent() {}, typeClass: () => "t-other", applyFilter() {}, LOG_SINK_MAX: 50,
    isEndpointThread: () => false, activeThreadKey: tk, pendingQueued: [] as unknown[],
    isActiveThread: (k: string) => k === tk,
    bumpUnread() {}, markTurnActive() {}, markTurnDone() {}, scheduleErrClear() {}, cancelErrClear() {},
    handleWorkerActivity: () => false, activityByStep: new Map(), stepKey: (x: string, y: unknown) => `${x}|${String(y)}`,
    annotateToolDuration() {}, skillStepInfo: () => null, setTurnPhase() {}, ADAPTERS: ["claude", "codex", "openai"],
    vtItems, vtIndex,
    vtAppend: (n: any) => { vtItems.push({ node: n }); vtIndex.set(n, vtItems.length - 1); },
    vtPrependOlder: (ns: any[]) => { vtItems.unshift(...ns.map((n) => ({ node: n }))); vtIndex.clear(); vtItems.forEach((it, i) => vtIndex.set(it.node, i)); },
    vtOwns: () => false, vtReposition() {},
    setChatBody: (n: any, t: string) => { n.textContent = String(t ?? ""); },
    localChatCount: 0, refreshChatEmpty() {}, scrollChatToNewest() {}, assistantName: "tiguclaw",
    vtClear() {}, cardByThread: new Map(), setOldestCursor() {}, scheduleRelayout() {},
    makeCardCaret: () => document.createElement("span"), buildChannelBadge: () => null, paintAdapterBadge() {},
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
  run(section(virt, "      const stepBlocks =", "      const buildDiffBlock =")); // 이력 스텝(history-render)이 부르는 블록 접기·입력 붙이기(`hasInput`) 원문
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
    history: (entries: unknown[], activities: unknown[]) => { ctx.__e = entries; ctx.__a = activities; run("renderHistoryBatch(__e, __a, false)"); },
    /** 화면에 보이는 글 — 말풍선 본문(`.chat-message`) 전부, 화면 순서. */
    texts: (): string[] =>
      vtItems.flatMap((it) => [it.node, ...it.node.querySelectorAll(".chat-message")])
        .filter((n) => n.classList?.contains("chat-message"))
        .map((n) => String(n.textContent ?? "")),
  };
};

const child = async (): Promise<Record<string, any>> => {
  const r = await spawnWithin(60_000, "runtime-notice", ["--import", "tsx", path.join(HERE, "_runtime-notice-child.ts")], {
    stdio: ["ignore", "pipe", "pipe"],
    env: process.env,
  });
  if (r.timedOut) return { outcome: "timeout" };
  const line = r.out.trim().split("\n").filter((l) => l.startsWith("{")).pop();
  try {
    return line === undefined ? { outcome: "no-output", err: r.err.slice(-300) } : JSON.parse(line);
  } catch {
    return { outcome: "bad-json" };
  }
};

export const check: RegressionCheck = {
  name: "runtime-notice-shown-once",
  guards:
    "답 끝에 붙은 런타임 안내(도구 없이 답했다)가 대시보드 실시간 화면에선 0번 보이고(세그먼트 낸 턴의 답 행을 버림) 5만 자 상한에선 잘리던 것",
  run: async (): Promise<Assertion[]> => {
    assertIsolated();
    const out: Assertion[] = [];
    const c = await child();
    if (c.outcome !== "ok") return [assert("자식이 시나리오를 끝까지 돌았다", false, JSON.stringify(c).slice(0, 400))];
    const N: string = c.notice;
    const R = c.result as Record<string, Case>;
    const noticeRows = (k: Case): Row[] => k.rows.filter((r) => r.notice === true);
    const answerRows = (k: Case): Row[] => k.rows.filter((r) => r.notice !== true);
    const show = (k: Case): string => JSON.stringify({ sent: k.sent, rows: k.rows.map((r) => ({ text: String(r.text).slice(0, 60), len: r.len, notices: r.notices, notice: r.notice, data: r.data })) });

    // ① 서버 — 채널 답·저장 행.
    const a = R.notice!;
    out.push(assert(
      "★채널 답엔 본문+안내 한 덩어리(안내 1회) · 기록엔 본문 행(안내 없음, 턴 표식 그대로) + 통지 행 1개(독립 출력 · 안 읽음 배지 없음)",
      a.sent.length === 1 && a.sent[0]!.notices === 1 &&
        answerRows(a).length === 1 && answerRows(a)[0]!.text === "답" && answerRows(a)[0]!.turnId === "turn-1" &&
        noticeRows(a).length === 1 && noticeRows(a)[0]!.text === N && typeof noticeRows(a)[0]!.data?.standalone === "string" &&
        a.outs.length === 2 && a.outs[0]!.payload.notice === true && a.outs[0]!.payload.unread === false,
      show(a)));
    out.push(assert(
      "★두 행의 좌표가 갈린다 — 통지 행이 답 행보다 먼저·이른 시각 · 시각으로 찾으면 각자 자기 행(실시간 답글·검색 이동) · 갈라내기 상한(턴 표식 행 id)이 안내 행을 포함",
      a.rows.length === 2 && a.rows[0]!.notice === true && a.rows[0]!.ts < a.rows[1]!.ts && a.rows[0]!.id < a.rows[1]!.id &&
        JSON.stringify(a.exact) === JSON.stringify(a.rows.map((r) => r.id)) &&
        a.turnRowId === a.rows[1]!.id && a.rows[0]!.id < a.turnRowId!,
      JSON.stringify({ rows: a.rows.map((r) => ({ id: r.id, ts: r.ts, notice: r.notice })), exact: a.exact, turnRowId: a.turnRowId })));
    const long = R.long!;
    out.push(assert(
      "★본문이 기록 상한(5만 자)에 꽉 차도 안내는 통지 행으로 한 번 남는다",
      answerRows(long).length === 1 && answerRows(long)[0]!.len === 50_000 && answerRows(long)[0]!.notices === 0 &&
        noticeRows(long).length === 1 && noticeRows(long)[0]!.text === N && long.sent[0]!.notices === 1,
      show(long)));
    const empty = R["empty-body"]!;
    out.push(assert(
      "모델 답이 비었으면 가르지 않는다 — 안내가 곧 답 행 하나",
      empty.rows.length === 1 && empty.rows[0]!.text === N && empty.rows[0]!.notice !== true,
      show(empty)));
    const after = R["fallback-after"]!;
    out.push(assert(
      "안내 뒤에 다른 꼬리(모델 폴백 고지)가 있어도 — 안내만 통지 행으로, 나머지 꼬리는 본문 행에",
      answerRows(after).length === 1 && answerRows(after)[0]!.text === "답\n\n⚠️ fallback" && noticeRows(after).length === 1,
      show(after)));
    const plain = R.plain!;
    out.push(assert(
      "대조 — 안내 표식이 없는 답은 종전 그대로(행 하나 · 글자 그대로 · 통지 행 없음)",
      plain.rows.length === 1 && plain.rows[0]!.text === `답\n\n${N}` && plain.outs.length === 1,
      show(plain)));

    // ② 화면 — 자식이 실제로 낸 송신 이벤트(실시간)와 실제로 저장된 행(새로고침).
    const paint = (k: Case, tk: string, steps: Array<{ text: string } | { tool: string }>, segAt?: number) => {
      const tOut = k.outs.find((o) => o.payload.notice !== true)!.ts;
      const tU = tOut - 1000;
      const acts: Row[] = steps.map((st, i) => {
        const ts = segAt !== undefined && i === steps.length - 1 ? segAt : tU + 100 + i * 10;
        return "text" in st
          ? { ts, threadKey: tk, adapter: "openai", kind: "text", seq: i, label: "text", detail: "", text: st.text }
          : { ts, threadKey: tk, adapter: "openai", kind: "tool", seq: i, label: st.tool, detail: "" };
      });
      const live = screen(tk);
      live.ev({ type: "channel.message.in", ts: tU, payload: { threadKey: tk, text: "질문" } });
      for (const x of acts) {
        if (x.kind === "text") live.ev({ type: "llm.delta", ts: x.ts - 1, payload: { threadKey: tk, adapter: "openai", delta: x.text } });
        const { ts, ...p } = x;
        live.ev({ type: "llm.activity", ts, payload: p });
      }
      for (const o of k.outs) live.ev({ type: "channel.message.out", ts: o.ts, payload: o.payload });
      const refresh = screen(tk);
      refresh.history([{ id: 0, ts: tU, role: "user", text: "질문", threadKey: tk }, ...k.rows], acts);
      return { live, refresh };
    };
    const want = JSON.stringify(["질문", "답", N]);
    for (const t of [
      { name: "세그먼트로 끝난 턴", steps: [{ text: "답" }] },
      { name: "텍스트→도구→완료 턴", steps: [{ text: "답" }, { tool: "Bash" }] },
    ] as Array<{ name: string; steps: Array<{ text: string } | { tool: string }> }>) {
      const { live, refresh } = paint(a, "dashboard:runtime-notice-notice", t.steps);
      const lv = JSON.stringify(live.texts());
      const rf = JSON.stringify(refresh.texts());
      out.push(assert(`★${t.name} — 실시간·새로고침 모두 답 한 번 + 안내 한 번`, lv === want && rf === want, `실시간 ${lv} · 새로고침 ${rf} · 기대 ${want}`));
    }

    // ④ 마지막 세그먼트와 같은 ms(시계 고정) — 통지가 세그먼트보다 뒤 시각이라 새로고침에서도 답 아래(GPT R4).
    const tie = R.tie!;
    {
      const { live, refresh } = paint(tie, "dashboard:runtime-notice-tie", [{ text: "답" }], tie.segTs ?? undefined);
      const nt = noticeRows(tie)[0]?.ts;
      const at = answerRows(tie)[0]?.ts;
      const lv = JSON.stringify(live.texts());
      const rf = JSON.stringify(refresh.texts());
      out.push(assert(
        "★세그먼트와 같은 ms 에 전달돼도 — 세그먼트 < 통지 < 답 행 시각 · 실시간·새로고침 모두 답 다음 안내",
        tie.segTs !== null && nt > tie.segTs && at > nt && lv === want && rf === want,
        `seg ${tie.segTs} · 통지 ${nt} · 답 ${at} · 실시간 ${lv} · 새로고침 ${rf}`,
      ));
    }

    // ② 검색 결과 이동 — 행 id(새로고침 화면)·행 시각(실시간 화면)으로 그 행에 내려앉는다. 종전 «가장 가까운 줄» 은 답을 누르면 통지에 내려앉았다.
    {
      const { live, refresh } = paint(a, "dashboard:runtime-notice-notice", [{ text: "답" }]);
      const ans = answerRows(a)[0]!;
      const note = noticeRows(a)[0]!;
      const got = {
        refreshAnswer: refresh.searchLands({ id: ans.id, ts: ans.ts }),
        refreshNotice: refresh.searchLands({ id: note.id, ts: note.ts }),
        liveAnswer: live.searchLands({ id: ans.id, ts: ans.ts }),
        liveNotice: live.searchLands({ id: note.id, ts: note.ts }),
        nearestAnswer: refresh.nearestLands(ans.ts),
        // 그 행이 아직 안 그려졌다(다음 페이지) — 페이지 당기기 판정(strongOnly)은 «못 찾음» 이어야 더 당긴다(`jumpToMessageTs` covered). 최종 착지만 가장 가까운 줄로.
        absentStrongIsNull: refresh.strongIsNull({ id: 999_999, ts: ans.ts }),
        absentFinal: refresh.searchLands({ id: 999_999, ts: ans.ts }),
      };
      out.push(assert(
        "★검색 결과 이동 — 답을 누르면 답 말풍선, 안내를 누르면 안내(실시간·새로고침) · 대조: 시각만으로는 답을 눌러도 안내에 내려앉는다 · 그 행이 아직 없으면 페이지 당기기 판정은 «못 찾음»(최종 착지만 가장 가까운 줄)",
        got.refreshAnswer === "답" && got.refreshNotice === N && got.liveAnswer === "답" && got.liveNotice === N && got.nearestAnswer === N &&
          got.absentStrongIsNull === true && got.absentFinal !== "(없음)",
        JSON.stringify(got),
      ));
    }
    return out;
  },
};
