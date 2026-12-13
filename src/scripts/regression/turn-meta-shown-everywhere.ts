/**
 * 회귀: **실제로 보낸 추론 강도와 턴 비용이 실시간·기록·잡 카드에 같은 모양으로 뜬다** (2026-09-29).
 *
 * 요청(정태님): 채팅 카드·잡 카드의 모델 옆에 추론 등급도 · «코덱스 채팅 카드에 캐싱 정보가 아예 안 뜬다».
 *  뒤엣것의 원인: 비용 줄(입력·캐시 %·출력)은 도입부터 **실시간 turn_done 에만** 있었다 — 새로고침·다른 기기에서
 *  기록으로 다시 그린 카드엔 채우는 코드가 없었다. 그래서 답변 행(chat_log)에 강도·비용을 같이 남기고, 실시간과
 *  기록이 **같은 함수**(`modelWithEffort`·`costLine`)로 그린다.
 * ★강도는 어댑터가 **실제로 보낸 값**만 — 화면이 설정을 다시 읽어 계산하지 않는다(턴 도중 설정 변경·어댑터별 해석 차이).
 */
import { readFileSync } from "node:fs";
import vm from "node:vm";
import { assert, type Assertion, type RegressionCheck } from "./_framework.js";
import { internalTextHelpersSource } from "./_mini-dom.js";

const read = (file: string): string => readFileSync(new URL(`../../../${file}`, import.meta.url), "utf8");
const fn = (source: string, name: string): string => {
  const start = source.indexOf(`      const ${name} =`);
  const end = source.indexOf("\n      };", start);
  if (start < 0 || end < 0) throw Error(`missing function ${name}`);
  return source.slice(start, end + "\n      };".length);
};

export const check: RegressionCheck = {
  name: "turn-meta-shown-everywhere",
  guards:
    "추론 강도가 어디에도 안 보이던 것 + 턴 비용(캐시 %)이 실시간 카드에만 있어 새로고침·다른 기기에서 통째로 사라지던 것",
  run: async (): Promise<Assertion[]> => {
    const out: Assertion[] = [];

    // ① 턴 완료가 실제로 보낸 강도를 싣는다 — 가짜 어댑터로 runRegionA 를 태운다(모델 호출 0).
    const { __setAdapterForTest, runRegionA } = await import("../../core/llm-runtime/index.js");
    const { getEventBus } = await import("../../core/eventbus.js");
    const { initStore } = await import("../../store/sessions.js");
    initStore();
    const TK = `regr:turn-meta:${Date.now()}`;
    const done: Array<Record<string, unknown>> = [];
    const unsub = getEventBus().subscribe((e: { type: string; payload: Record<string, unknown> }) => {
      if (e.type === "llm.turn_done" && e.payload.threadKey === TK) done.push(e.payload);
    });
    let reasoning: string | undefined = "medium";
    const restore = __setAdapterForTest(async () => ({
      text: "답",
      model: "gpt-regr",
      ...(reasoning !== undefined ? { reasoning } : {}),
      usage: { inputTokens: 1000, outputTokens: 10, cachedTokens: 800 },
    }) as never);
    try {
      await runRegionA({ text: "probe", threadKey: TK, channel: "cli" as never }, { specs: [{ adapter: "codex-oauth", model: "gpt-regr", provider: "codex" }] });
      reasoning = undefined;
      await runRegionA({ text: "probe", threadKey: TK, channel: "cli" as never }, { specs: [{ adapter: "codex-oauth", model: "gpt-regr", provider: "codex" }] });
    } finally {
      restore();
      unsub();
    }
    out.push(
      assert(
        "★턴 완료가 어댑터가 실제로 보낸 강도를 싣는다 · 안 보냈으면 싣지 않는다(설정으로 추측하지 않는다)",
        done[0]?.reasoning === "medium" && done.length === 2 && !("reasoning" in done[1]!),
        done.map((d) => d.reasoning ?? "(없음)"),
      ),
    );

    // ② 답변 행에 강도·비용이 남고 기록 조회가 돌려준다 — 적재 구독을 실제로 태운다.
    const { startEventPersistence } = await import("../../core/event-persist.js");
    const { getRecentChatLog } = await import("../../store/chat-log.js");
    const bus = getEventBus();
    startEventPersistence(bus);
    const TK2 = `dashboard:regr-turn-meta-${Date.now()}`;
    const spend = { input: 158110, output: 313, cached: 109952, requests: 2 };
    bus.publish({ type: "channel.message.out", ts: Date.now(), payload: { channel: "http-bridge", threadKey: TK2, text: "답변", model: "gpt-6-sol", reasoning: "high", spend } });
    bus.publish({ type: "channel.message.out", ts: Date.now() + 1, payload: { channel: "http-bridge", threadKey: TK2, text: "옛 모양 답변", model: "gpt-6-sol" } });
    await new Promise((r) => setTimeout(r, 20));
    // ★개수로 단언하지 않는다 — 같은 러너의 다른 검사도 적재 구독을 켜서, 순서에 따라 행이 겹칠 수 있다.
    const rows = getRecentChatLog({ threadKey: TK2 });
    const withMeta = rows.find((r) => r.text === "답변");
    const legacy = rows.find((r) => r.text === "옛 모양 답변");
    out.push(
      assert(
        "★답변 행이 강도·비용을 남기고 기록 조회가 돌려준다(새로고침·다른 기기) · 없는 행은 키 자체가 없다",
        withMeta?.reasoning === "high" && withMeta?.spend?.cached === 109952 && withMeta?.spend?.requests === 2 &&
          legacy !== undefined && legacy.reasoning === undefined && legacy.spend === undefined,
        rows.map((r) => ({ reasoning: r.reasoning ?? null, spend: r.spend ?? null })),
      ),
    );

    // ③ 화면 — 실시간·기록·잡 카드가 같은 함수로 그린다. 실제 브라우저 함수 본문을 떼어 돌린다.
    const token = read("packages/dashboard/js/token-delta.js");
    const i18n = (k: string, v?: Record<string, unknown>): string => `${k}${v ? JSON.stringify(v) : ""}`;
    const historySrc = read("packages/dashboard/js/history-render.js");
    const drawerSrc = read("packages/dashboard/js/background-drawer.js");
    const cardByThread = new Map<string, unknown>();
    // 작은 DOM 대역 — 글자 + 자식(배지). `shown` 이 «모델 · 배지 글자» 로 읽는다(= modelWithEffort 문자열).
    class El {
      children: El[] = []; className = ""; title = ""; style: Record<string, string> = {};
      private t = "";
      get textContent(): string { return this.t; }
      set textContent(v: string) { this.t = v; this.children = []; }
      appendChild(c: El): El { this.children.push(c); return c; }
    }
    const el = (): El => new El();
    const shown = (e: unknown): string => {
      const x = e as El;
      return x.textContent + x.children.map((c) => ` · ${c.textContent}`).join("");
    };
    const ctx = vm.createContext({
      i18n, Number, Math, JSON, Object, String, cardByThread, Map, document: { createElement: () => el() }, renderedMsgKeys: new Set(), msgKey: (ts: number, r: string) => `${ts}|${r}`,
      // 버블 빌더의 입력만 본다 — 병합 결과가 **버블까지** 가는지(적대 검토 G4: 넘기는 단계를 되돌려도 초록이었다).
      renderedActivityKeys: new Set(), actKey: (...k: unknown[]) => k.join("|"), buildHistoryDiv: (e: unknown) => ({ ...(e as object), dataset: {} }), // 입력 그대로 + 빌더가 표식을 다는 자리(dataset).
    });
    vm.runInContext(
      [fn(token, "fmtTokens"), fn(token, "effortOf"), fn(token, "modelWithEffort"), fn(token, "renderModelLabel"), fn(token, "setTurnModel"), fn(token, "setTurnEffort"),
        fn(token, "turnMetaByThread") /* metaEffort 까지 같이 온다(한 줄 선언) */, fn(token, "setTurnMeta"), fn(token, "markTurnCardDone"), fn(token, "usageSummary"), fn(token, "setTurnCost"), fn(token, "costLine"),
        internalTextHelpersSource(false), fn(historySrc, "canonicalBodyFor"), fn(historySrc, "groupMergedItems"), fn(historySrc, "buildHistoryTextEl"), fn(drawerSrc, "setJobModel"),
        "globalThis.api = { modelWithEffort, setTurnModel, setTurnEffort, setTurnMeta, markTurnCardDone, setTurnCost, metaEffort, costLine, groupMergedItems, buildHistoryTextEl, setJobModel };"].join("\n"),
      ctx,
    );
    type Api = {
      modelWithEffort: (m: string, r?: string) => string;
      setTurnModel: (c: unknown, m?: string, r?: string) => void;
      setTurnEffort: (t: string, p: unknown) => void;
      setTurnMeta: (t: string, p: unknown) => void;
      markTurnCardDone: (t: string) => void;
      setTurnCost: (t: string, p: unknown) => void;
      metaEffort: (t: string, m: string) => string | undefined;
      costLine: (s: unknown, o?: unknown) => { text: string } | null;
      groupMergedItems: (e: unknown[], a: unknown[]) => Array<{ kind: string; act?: Record<string, unknown>; entry?: unknown; reasoning?: string }>;
      buildHistoryTextEl: (a: unknown) => Record<string, unknown>;
      setJobModel: (e: unknown, m?: string, r?: string, rm?: string) => void;
    };
    const api = (ctx as unknown as { api: Api }).api;
    const lbl = (m: string, r?: string): string => api.modelWithEffort(m, r);
    const card = { modelEl: el() };
    api.setTurnModel(card, "gpt-6-sol");                // 활동 이벤트(모델만)
    const a1 = shown(card.modelEl);
    api.setTurnModel(card, "gpt-6-sol", "high");        // turn_done(강도)
    const a2 = shown(card.modelEl);
    api.setTurnModel(card, "gpt-6-sol");                // 뒤늦은 활동 이벤트가 강도를 지우지 않는다
    const a3 = shown(card.modelEl);
    api.setTurnModel(card, "claude-opus-5");            // 모델이 바뀌면(폴백) 앞 모델의 강도를 물려받지 않는다
    const a4 = shown(card.modelEl);
    // ★«강도 기본» 은 어댑터가 «안 보냈다» 를 **명시**했을 때만 — 강도가 없는 것은 «모름»(옛 기록·새로고침 중 진행 턴·모델 미지정 턴)이라
    //  아무것도 안 붙인다(적대 검토: 종전엔 claude 모델이면 «기본» 이라 단언해, high 를 보낸 턴도 그렇게 보였다).
    const { REASONING_NOT_SENT } = await import("../../core/llm-runtime/turn-meta.js");
    api.setTurnModel(card, "claude-opus-5", REASONING_NOT_SENT);
    const a5 = shown(card.modelEl);
    const unknownOld = lbl("claude-opus-5-5");
    const hist = api.costLine(spend, { missingRequests: 0 });
    const histPartial = api.costLine(spend, { missingRequests: 1 });
    out.push(
      assert(
        "★모델 옆 강도: 턴 끝에 붙고, 뒤늦은 모델-only 이벤트가 안 지우고, 모델이 바뀌면 떨어진다 · «기본» 은 «안 보냄» 표식일 때만(없으면 모름 = 아무것도) · 기록 카드 비용 줄에 캐시 % (미보고면 «+», 캐시 말 안 함)",
        a1 === "gpt-6-sol" && a2 === lbl("gpt-6-sol", "high") && a3 === lbl("gpt-6-sol", "high") && a4 === "claude-opus-5" && unknownOld === "claude-opus-5-5" &&
          a5.includes("models.effort.default") && !a5.includes("models.effort.badge") &&
          a2.includes("models.effort.badge") &&
          hist !== null && hist.text.includes("tok.cacheRate") && histPartial !== null && histPartial.text.endsWith("+") && !histPartial.text.includes("tok.cacheRate"),
        { a1, a2, a3, a4, a5, unknownOld, hist: hist?.text, histPartial: histPartial?.text },
      ),
    );

    // ③-b ★기록 병합 — 스트리밍된 턴은 답이 세그먼트로 먼저 남고 답변 행은 중복으로 버려진다. 강도·비용은 **그 행**이
    //  싣으므로, 버리기 전에 세그먼트로 옮겨야 한다(적대 검토 P4 — 직접 렌더만 확인해서 놓쳤다).
    const units = api.groupMergedItems(
      [{ ts: 1000, role: "user", text: "질문", threadKey: "t" }, { ts: 1200, role: "assistant", text: "답", threadKey: "t", reasoning: "high", spend }],
      [{ ts: 1100, kind: "text", text: "답", threadKey: "t", seq: 1, model: "gpt-6-sol" }],
    );
    const textUnit = units.find((u) => u.kind === "text");
    // setTurnEffort 가 강도를 실제로 넘긴다.
    const liveCard = { modelEl: el() };
    cardByThread.set("t", liveCard);
    api.setTurnEffort("t", { model: "gpt-6-sol", reasoning: "xhigh" });
    out.push(
      assert(
        "★새로고침 병합: 스트리밍된 턴의 답 세그먼트가 답변 행의 강도·비용을 이어받는다(행은 여전히 중복으로 버려짐) · 실시간 turn_done 이 강도를 넘긴다",
        units.length === 2 && textUnit?.act?.reasoning === "high" && (textUnit?.act?.spend as { cached?: number } | undefined)?.cached === 109952 &&
          shown(liveCard.modelEl) === lbl("gpt-6-sol", "xhigh"),
        { units: units.map((u) => u.kind), act: textUnit?.act, live: shown(liveCard.modelEl) },
      ),
    );
    // ③-b2 ★버블까지 · 순서 · 한쪽만 — 병합 결과만 보면 버블로 넘기는 단계를 되돌려도 초록이었고(G4), 세그먼트 1개
    //  픽스처라 메타가 **첫** 세그먼트(도구 카드 위)에 붙는 변이도 살았다(G3). 강도만 있는 턴도 옮겨져야 한다(G2).
    const bubble = api.buildHistoryTextEl(textUnit?.act);
    const two = api.groupMergedItems(
      [{ ts: 2000, role: "user", text: "질문", threadKey: "t2" }, { ts: 2300, role: "assistant", text: "앞말 끝말", threadKey: "t2", reasoning: "low" }],
      [
        { ts: 2100, kind: "text", text: "앞말", threadKey: "t2", seq: 1, model: "gpt-6-sol" },
        { ts: 2150, kind: "tool", label: "Read", threadKey: "t2", seq: 2 },
        { ts: 2200, kind: "text", text: "끝말", threadKey: "t2", seq: 3, model: "gpt-6-sol" },
      ],
    );
    const segs = two.filter((u) => u.kind === "text");
    out.push(
      assert(
        "★새로고침 병합 → 버블: 강도·비용이 버블 입력까지 간다 · 세그먼트가 여럿이면 **마지막**(답)에만 붙는다 · 강도만 있는 턴도 옮겨진다",
        bubble.reasoning === "high" && (bubble.spend as { cached?: number } | undefined)?.cached === 109952 &&
          two.map((u) => u.kind).join(",") === "msg,text,turn,text" &&
          segs[0]?.act?.reasoning === undefined && segs[1]?.act?.reasoning === "low" && segs[1]?.act?.spend === undefined,
        { bubble: { reasoning: bubble.reasoning, spend: bubble.spend }, two: two.map((u) => [u.kind, u.act?.reasoning ?? null]) },
      ),
    );
    // ③-e ★턴 시작 «모델 · 강도» — 카드가 아직 없어도 들고 있다가, 카드가 모델을 달 때 **같은 모델이면** 붙인다.
    api.setTurnMeta("t3", { model: "gpt-6-sol", reasoning: "high" });
    const held = api.metaEffort("t3", "gpt-6-sol");
    const heldOther = api.metaEffort("t3", "gpt-6-terra");
    const card3 = { modelEl: el() };
    api.setTurnModel(card3, "gpt-6-sol", api.metaEffort("t3", "gpt-6-sol"));
    // ③-g ★끝난 앞 턴 카드는 다음 턴의 턴 시작 값으로 **안 바뀐다** — 새 카드는 첫 활동 때 생기므로 turn_meta 순간 맵의
    //  카드는 대개 끝난 앞 턴 것이다(적대 검토: 앞 카드가 «claude · 강도 기본» 으로 덮였다). 반대로 아직 열린 카드는 받는다.
    const prevCard = { modelEl: el(), closed: false };
    cardByThread.set("t5", prevCard);
    api.setTurnModel(prevCard, "gpt-6-sol", "high");
    const prevBefore = shown(prevCard.modelEl);
    prevCard.closed = true;
    api.setTurnMeta("t5", { model: "claude-opus-5-5" });
    const prevAfter = shown(prevCard.modelEl);
    const openCard = { modelEl: el(), closed: false };
    cardByThread.set("t6", openCard);
    api.setTurnMeta("t6", { model: "gpt-6-sol", reasoning: "medium" });
    const openShown = shown(openCard.modelEl);
    // ★폴백 시도 카드 — turn_error 는 카드를 닫지 않는다(폴백이 이어질 수 있다). 다음 어댑터의 turn_meta 가 그 카드에 붙으면
    //  codex 시도 카드가 «claude» 라벨을 단 채 남는다(적대 검토 — claude 는 seq 를 새로 시작해 자기 카드를 따로 만든다).
    const failedCard = { modelEl: el(), closed: false };
    cardByThread.set("t7", failedCard);
    api.setTurnModel(failedCard, "gpt-6-sol", "high");
    const failedBefore = shown(failedCard.modelEl);
    api.markTurnCardDone("t7"); // turn_error
    api.setTurnMeta("t7", { model: "claude-opus-5-5", reasoning: "default" });
    const failedAfter = shown(failedCard.modelEl);
    const fallbackHeld = api.metaEffort("t7", "claude-opus-5-5");
    out.push(assert("★끝난 앞 턴 카드의 모델·강도는 다음 턴 시작 값으로 안 바뀐다 · 열린 카드는 받는다 · 폴백 전 실패한 시도 카드도 안 바뀌고 값은 새 카드 몫으로 남는다",
      prevBefore.includes("gpt-6-sol") && prevAfter === prevBefore && !prevAfter.includes("claude") && openShown.includes("gpt-6-sol") &&
        failedAfter === failedBefore && failedBefore.includes("gpt-6-sol") && fallbackHeld === "default",
      { prevBefore, prevAfter, openShown, failedBefore, failedAfter, fallbackHeld }));
    // ③-i ★조용한 턴(델타·활동 0 — 카드를 안 만든다)의 turn_done 이 **끝난 앞 턴 카드**의 강도·비용을 덮지 않는다 · 자기 턴 카드는 받는다
    //  (적대 검토 F5). sse 는 값을 붙인 **뒤에** «끝났다» 를 단다.
    {
      const quiet = { modelEl: el(), costEl: el(), closed: false };
      cardByThread.set("t8", quiet);
      api.setTurnEffort("t8", { model: "gpt-6-sol", reasoning: "high" }); // 자기 턴의 turn_done
      api.setTurnCost("t8", { spend });
      api.markTurnCardDone("t8");
      const ownLabel = shown(quiet.modelEl), ownCost = quiet.costEl.textContent;
      api.setTurnEffort("t8", { model: "claude-opus-5-5", reasoning: "default" }); // 다음 조용한 턴의 turn_done
      api.setTurnCost("t8", { spend: { ...spend, input: 1, output: 1, cached: 0, requests: 1 } });
      out.push(assert("★조용한 다음 턴의 turn_done 은 끝난 앞 카드의 모델·강도·비용을 안 바꾼다 · 자기 턴 카드는 받는다",
        ownLabel.includes("gpt-6-sol") && ownLabel.includes("models.effort.badge") && ownCost !== "" &&
          shown(quiet.modelEl) === ownLabel && quiet.costEl.textContent === ownCost,
        { ownLabel, after: shown(quiet.modelEl), ownCost, afterCost: quiet.costEl.textContent }));
      const sseSrc = read("packages/dashboard/js/sse.js");
      const order = /setTurnEffort\(tk, ev\.payload \|\| \{\}\);[\s\S]{0,300}markTurnCardDone\(tk\);/.test(sseSrc) &&
        !/markTurnCardDone\(tk\);[\s\S]{0,300}setTurnEffort\(tk, ev\.payload/.test(sseSrc);
      const resets = (token.match(/card\.attemptEnded = false;/g) ?? []).length;
      out.push(assert("배선: turn_done 은 값을 붙인 뒤 «끝났다» 를 단다 · 새 내용이 붙는 세 자리(델타·텍스트·도구)가 표시를 푼다(폴백이 같은 카드에 이어 쓸 때)",
        order && resets === 3, { order, resets }));
    }
    // ③-f ★기록 도구 카드 — 같은 턴 답변 행의 강도를 **짝 모델 카드에만**, 다음 턴 카드엔 안 넘긴다.
    const tu = api.groupMergedItems(
      [
        { ts: 3000, role: "user", text: "q1", threadKey: "t4" },
        { ts: 3300, role: "assistant", text: "a1", threadKey: "t4", model: "gpt-6-sol", reasoning: "low" },
        { ts: 3400, role: "user", text: "q2", threadKey: "t4" }, // 이 턴은 답 없이 끝났다(오류 등)
        { ts: 3600, role: "user", text: "q3", threadKey: "t4" },
        { ts: 3900, role: "assistant", text: "a3", threadKey: "t4", model: "gpt-6-sol", reasoning: "high" },
      ],
      [
        { ts: 3100, kind: "tool", label: "Read", threadKey: "t4", seq: 1, model: "gpt-6-sol" },
        { ts: 3150, kind: "tool", label: "Read", threadKey: "t4-other", seq: 1, model: "gpt-6-sol" },
        { ts: 3500, kind: "tool", label: "Read", threadKey: "t4", seq: 1, model: "gpt-6-sol" },
        { ts: 3700, kind: "tool", label: "Read", threadKey: "t4", seq: 1, model: "gpt-6-sol" },
      ],
    );
    const turns = tu.filter((u) => u.kind === "turn");
    out.push(assert(
      "★턴 시작 강도: 카드 전에도 들고 있다 · 같은 모델이면 붙는다 · 기록 도구 카드는 같은 턴·같은 스레드·짝 모델일 때만 강도를 받는다",
      held === "high" && heldOther === undefined && shown(card3.modelEl) === lbl("gpt-6-sol", "high") &&
        turns.length === 4 && turns[0]?.reasoning === "low" && turns[1]?.reasoning === undefined &&
          turns[2]?.reasoning === undefined && turns[3]?.reasoning === "high",
      { held, heldOther, card3: shown(card3.modelEl), turns: turns.map((u) => u.reasoning ?? null) },
    ));
    // ③-g 턴 시작 알림 — 강도가 없으면 필드를 안 싣고(«보내지 않음»), 내부 호출·빈 모델은 안 낸다.
    const { publishTurnMeta } = await import("../../core/llm-runtime/turn-meta.js");
    const metas: Array<Record<string, unknown>> = [];
    const unsubMeta = getEventBus().subscribe((e: { type: string; payload: Record<string, unknown> }) => {
      if (e.type === "llm.turn_meta" && String(e.payload.threadKey).startsWith("regr:meta")) metas.push(e.payload);
    });
    publishTurnMeta({ threadKey: "regr:meta:1", adapter: "codex", model: "gpt-6-sol", reasoning: "low" });
    publishTurnMeta({ threadKey: "regr:meta:2", adapter: "claude", model: "claude-opus-5", reasoning: undefined });
    publishTurnMeta({ threadKey: "regr:meta:3", internal: true, adapter: "codex", model: "gpt-6-sol", reasoning: "low" });
    publishTurnMeta({ threadKey: "regr:meta:4", adapter: "codex", model: "", reasoning: "low" });
    unsubMeta();
    out.push(assert(
      "턴 시작 알림: 강도가 있으면 싣고 없으면 필드 없음 · 내부 호출·빈 모델은 안 낸다",
      metas.length === 2 && metas[0]?.reasoning === "low" && !("reasoning" in (metas[1] ?? {})) && metas[1]?.model === "claude-opus-5",
      metas,
    ));
    // ③-h ★요청 쪽 — «안 보냄» 표식은 화면·기록에만. 요청 `effort` 로 새면 강도를 안 정한 모든 Claude 턴이 "default" 를 보내
    //  거부된다(적대 검토 G3: 지키는 게 정규식 하나라 `effort: e ?? shownEffort` 변이가 전체 스위트를 통과했다). 가짜 SDK 로 실제로 돌린다.
    {
      const { runClaude, withFakeClaudeQuery } = await import("../../core/llm-runtime/adapters/claude-agent-sdk.js");
      const seen: Array<Record<string, unknown>> = [];
      const fake = ((args: { prompt: unknown; options?: Record<string, unknown> }) => {
        seen.push(args.options ?? {});
        const it = typeof args.prompt === "string" ? undefined : (args.prompt as AsyncIterable<unknown>)[Symbol.asyncIterator]();
        return (async function* () {
          if (it !== undefined) await it.next();
          yield { type: "system", subtype: "init", session_id: "sess-eff", model: "claude-opus-5-5" };
          yield { type: "result", subtype: "success", is_error: false, result: "ok", num_turns: 1, session_id: "sess-eff", modelUsage: {}, usage: { input_tokens: 1, output_tokens: 1 } };
        })();
      }) as never;
      const prevKey = process.env.ANTHROPIC_API_KEY;
      process.env.ANTHROPIC_API_KEY = "regression-fake-key";
      const effMetas: Array<Record<string, unknown>> = [];
      const unsubEff = getEventBus().subscribe((e: { type: string; payload: Record<string, unknown> }) => {
        if (e.type === "llm.turn_meta" && String(e.payload.threadKey).startsWith("regr:effort-req")) effMetas.push(e.payload);
      });
      const outs: Array<{ reasoning?: string }> = [];
      let effErr = "";
      try {
        await withFakeClaudeQuery(fake, async () => {
          outs.push(await runClaude({ text: "q", threadKey: "regr:effort-req:1", channel: "cli", model: "claude-opus-5-5" } as never) as { reasoning?: string });
          outs.push(await runClaude({ text: "q", threadKey: "regr:effort-req:2", channel: "cli", model: "claude-opus-5-5", reasoning: "high" } as never) as { reasoning?: string });
        });
      } catch (e) { effErr = String(e).slice(0, 200); } finally {
        unsubEff();
        if (prevKey === undefined) delete process.env.ANTHROPIC_API_KEY; else process.env.ANTHROPIC_API_KEY = prevKey;
      }
      out.push(assert(
        "★요청에는 보낸 강도만(안 정했으면 effort 키 없음 · high 면 high) — «안 보냄» 표식은 출력·턴 시작 알림에만",
        effErr === "" && seen.length === 2 && !("effort" in seen[0]!) && seen[1]!.effort === "high" &&
          outs[0]?.reasoning === REASONING_NOT_SENT && outs[1]?.reasoning === "high" &&
          effMetas.map((m) => m.reasoning).join(",") === `${REASONING_NOT_SENT},high`,
        { effErr, effort: seen.map((o) => o.effort ?? null), outs: outs.map((o) => o.reasoning ?? null), metas: effMetas.map((m) => m.reasoning ?? null) },
      ));
    }
    // ③-c ★잡 카드 — 강도는 그 강도를 보낸 모델과 짝일 때만(폴백 뒤 다른 모델에 안 붙음) · 합계가 먼저 와도 쥐고 있다 · 강도 없는 턴이면 떨어진다.
    const badge = (): El => { const b = el(); b.style.display = "none"; return b; };
    const j1 = { modelBadgeEl: badge() };
    api.setJobModel(j1, "gpt-6-sol");
    api.setJobModel(j1, undefined, "high", "gpt-6-sol");
    const jA = shown(j1.modelBadgeEl);
    api.setJobModel(j1, "claude-opus-5"); // 잡 안 폴백
    const jB = shown(j1.modelBadgeEl);
    const j2 = { modelBadgeEl: badge() };
    api.setJobModel(j2, undefined, "medium", "gpt-6-sol"); // 합계가 모델보다 먼저(하이드레이션)
    api.setJobModel(j2, "gpt-6-sol");
    const jC = shown(j2.modelBadgeEl);
    api.setJobModel(j2, undefined, "", undefined); // 다음 턴은 강도를 안 보냈다
    const jD = shown(j2.modelBadgeEl);
    out.push(
      assert(
        "★잡 카드: 강도는 보낸 모델과 짝일 때만 · 폴백 뒤 다른 모델엔 안 붙음 · 합계가 먼저 와도 유지 · 강도 없는 턴이면 떨어짐",
        jA === lbl("gpt-6-sol", "high") && jB === lbl("claude-opus-5") && jC === lbl("gpt-6-sol", "medium") && jD === "gpt-6-sol",
        { jA, jB, jC, jD },
      ),
    );

    // ③-d ★잡 합계가 강도와 **그 강도를 보낸 모델**을 짝으로 든다 — 짝 모델이 빠지면 화면은 «아무 모델과 짝» 으로 읽어
    //  폴백 뒤 다른 모델에 강도가 붙던 결함이 되살아난다(적대 검토 G3: 서버는 정규식만 보고 있었다).
    const wj = await import("../../core/worker-jobs.js");
    const jobId = wj.registerJob({ kind: "worker", channel: "dashboard", channelUserId: "u", task: "t", label: "강도 짝", threadKey: `dashboard:${TK}` });
    const jobTk = `worker:${jobId}`;
    wj.recordJobTurnUsage({ threadKey: jobTk, model: "gpt-6-sol", reasoning: "high" });
    const u1 = { ...wj.getJob(jobId)?.usage };
    wj.recordJobTurnUsage({ threadKey: jobTk, model: "claude-opus-5" });
    const u2 = { ...wj.getJob(jobId)?.usage };
    out.push(
      assert(
        "★잡 합계: 강도는 보낸 모델과 짝으로 남고 · 강도 없는 턴이면 둘 다 떨어진다",
        u1.reasoning === "high" && u1.reasoningModel === "gpt-6-sol" && u2.reasoning === undefined && u2.reasoningModel === undefined,
        { u1: [u1.reasoning, u1.reasoningModel], u2: [u2.reasoning, u2.reasoningModel] },
      ),
    );

    // ④ 배선 — 세 어댑터가 **요청에 실은 같은 변수**를 출력에 싣는다 · 답변 이벤트·기록 카드·잡 카드가 그걸 쓴다.
    const codex = read("src/core/llm-runtime/adapters/openai-codex-oauth.ts");
    const claude = read("src/core/llm-runtime/adapters/claude-agent-sdk.ts");
    const openai = read("src/core/llm-runtime/adapters/openai-agents-sdk.ts");
    const entry = read("src/index.ts");
    const history = read("packages/dashboard/js/history-render.js");
    const drawer = read("packages/dashboard/js/background-drawer.js");
    const sse = read("packages/dashboard/js/sse.js");
    const jobs = read("src/core/worker-jobs.ts");
    const wired = {
      // 식 전체를 대조한다 — 조건을 `false ?` 로 바꾼 변이가 부분 문자열 대조를 통과했다(적대 검토 G3).
      codex: /body\.reasoning = \{ effort: turnReasoning \}/.test(codex) &&
        (codex.match(/\.\.\.\(turnReasoning !== undefined \? \{ reasoning: turnReasoning \} : \{\}\)/g) ?? []).length === 2,
      // 요청엔 보낸 값만(`effort`), 화면·기록엔 «안 보냄» 을 명시한 값 — 둘이 섞이면 SDK 에 "default" 가 가거나 «기본» 이 다시 «모름» 을 덮는다.
      claude: /const e = claudeEffort;/.test(claude) && /const shownEffort = claudeEffort \?\? REASONING_NOT_SENT;/.test(claude) &&
        /publishTurnMeta\(\{[^}]*reasoning: shownEffort \}\)/.test(claude) && (claude.match(/\n\s+reasoning: shownEffort,/g) ?? []).length === 2,
      openai: (openai.match(/\.\.\.\(reasoningEffort !== undefined \? \{ reasoning: reasoningEffort \} : \{\}\)/g) ?? []).length === 2,
      // 답 이벤트는 `deliverTurnReply`(2026-11-01 진입점에서 옮김) — 진입점은 그 함수를 부른다.
      outEvent: /deliverTurnReply\(\{/.test(entry) && /\.\.\.\(typeof out\.reasoning === "string" && out\.reasoning !== "" \? \{ reasoning: out\.reasoning \} : \{\}\)/.test(read("src/core/entry/reply-command.ts")) &&
        /const spend = turnSpend\(out\.usage\);\s*if \(spend === undefined\) return \{\};\s*const missing = out\.usage\?\.unreportedRequests;\s*return \{ spend: \{ \.\.\.spend, \.\.\.\(typeof missing === "number" && missing > 0 \? \{ unreportedRequests: missing \} : \{\}\) \} \};/.test(read("src/core/entry/reply-command.ts")),
      router: /\.\.\.\(typeof out\.reasoning === "string" && out\.reasoning !== "" \? \{ reasoning: out\.reasoning \} : \{\}\),\s*\.\.\.\(out\.usage !== undefined \? \{ usage: out\.usage \} : \{\}\),/.test(read("src/core/router.ts")),
      history: /renderModelLabel\(mEl, entry\.model\.trim\(\), entry\.reasoning\)/.test(history) &&
        /buildHistoryTurnEl\(u\.acts, u\.reasoning\)/.test(history) && /renderModelLabel\(modelEl, mLast, reasoning\)/.test(history) &&
        /if \(isOut && entry\.spend\) \{\s*const line = costLine\(entry\.spend,[\s\S]{0,200}if \(line !== null\) \{[\s\S]{0,300}head\.appendChild\(cEl\);/.test(history),
      live: /setTurnEffort\(tk, ev\.payload \|\| \{\}\);/.test(sse) &&
        /if \(ev\.type === "llm\.turn_meta"\) \{[\s\S]{0,160}setTurnMeta\(tk, ev\.payload\); handleJobTurnMeta\(ev\.payload, ev\.ts\);/.test(sse),
      // 턴 시작 알림은 **보낼 변수 그대로** — 세 어댑터가 같은 함수로.
      turnMeta: /publishTurnMeta\(\{[^}]*adapter: "codex", model, reasoning: turnReasoning \}\)/.test(codex) &&
        /publishTurnMeta\(\{[^}]*adapter: "claude", model: input\.model, reasoning: shownEffort \}\)/.test(claude) &&
        /publishTurnMeta\(\{[^}]*adapter: "openai", model: input\.model, reasoning: reasoningEffort \}\)/.test(openai),
      job: /u\.reasoning = payload\.reasoning;[\s\S]{0,200}u\.reasoningModel = payload\.model;[\s\S]{0,200}\} else \{\s*delete u\.reasoning;\s*delete u\.reasoningModel;/.test(jobs) &&
        // 잡 카드 강도의 원천은 턴 경계 하나(`applyJobEffort` — 실시간 턴 시작 · 서버 스냅샷 `effort`) · 합계(`usage`)로는 안 정한다(2026-12-13 — `bg-job-effort-kept`)
        /if \(p\.effort && typeof p\.effort === "object"\) applyJobEffort\(entry, p\.effort\.model, p\.effort\.reasoning, p\.effort\.at\);/.test(drawer) &&
        /applyJobEffort\(entry, p\.model, p\.reasoning, ts\);/.test(drawer) && !/setJobModel\(entry, undefined, typeof u\.reasoning/.test(drawer),
    };
    out.push(assert("★세 어댑터·답변 이벤트·기록 카드·실시간·잡 카드가 같은 값과 같은 함수를 쓴다", Object.values(wired).every(Boolean), wired));
    return out;
  },
};
