/**
 * 회귀: **사용자의 대화는 답이 먼저다 — 요청은 요약을 기다리지 않는다** (2026-10-15 회사돌쇠 · 2026-12-25 집 윈도우).
 *
 * 사고: 짧은 메시지에 준비 404초(회사 RPG 세션, 들어가는 요청을 저수위까지 접음) · Claude → Gemini 로 바꾼 첫 답 앞에서 545초(넘치는 요청을
 *  들어갈 때까지 접고 재압축). 처방: 요청은 저장된 요약 + 들어가는 최근 대화로 바로 답하고, 빠진 것은 모델(요약 끝 한 문장)과 사용자
 *  (`llm.history_trimmed`)에게 알리고, 정리는 답한 뒤 접기가 한다. 접기가 잠금을 쥐고 도는 중에도 기다리지 않는다.
 * ★파생 스레드(답한 뒤 접기가 없다)는 종전대로 요청 때 접고 보낸다.
 *
 * 요약 LLM 만 가짜(포트)이고 계획·루프·판정·저장은 전부 제품 코드다. 실제 조립(`buildTurnHistory`)으로 부른다.
 */
import { assert, type Assertion, type RegressionCheck } from "./_framework.js";

const SRC = "../../core/llm-runtime/adapters/openai-codex-oauth-history.js";

export const check: RegressionCheck = {
  name: "compaction-answer-first",
  guards:
    "이미 창에 들어가는 요청을 붙들고 답 앞에서 저수위까지 여러 패스 접고 누적 요약을 재압축해 짧은 메시지에 수 분을 기다리던 것(회사돌쇠 10-15, 준비 404초) · 모델을 바꾼 첫 요청이 답 앞에서 요약을 545초 기다리던 것(집 윈도우 12-25) — 요약 호출·잠금 대기 0, 빠지면 모델과 사용자에게 알린다",
  run: async (): Promise<Assertion[]> => {
    const H = await import(SRC);
    const { initStore } = await import("../../store/sessions.js");
    const { appendTranscript, indexCodexTurn, loadThreadHistoryWithIds } = await import("../../store/memory.js");
    const { getThreadSummary, clearThreadSummary, upsertThreadSummary } = await import("../../store/thread-summaries.js");
    initStore();
    const run = Date.now();
    let ts = 1_760_000_000_000;
    const PER = 3_750; // 한 턴 글자 — 한 패스가 10턴 남짓을 접는다
    const PROMPT = "현재 턴 프롬프트";

    // 가짜 요약기 — 호출 수와 «붙잡기» (첫 패스 도중 요청을 줄 세운다).
    let calls = 0;
    const summaryLen = 400; // 요약 한 번이 돌려주는 길이
    let holdNext = false;
    let entered: () => void = () => {};
    let release: () => void = () => {};
    const hold = (): Promise<void> => {
      holdNext = true;
      return new Promise<void>((r) => (entered = r));
    };
    H.setSummarizerPort(async (_text: string, target: number) => {
      calls += 1;
      if (holdNext) {
        holdNext = false;
        entered();
        await new Promise<void>((r) => (release = r));
      }
      return `요약${calls}:` + "약".repeat(Math.max(0, Math.min(target, summaryLen) - 6));
    });

    const keyOf = (name: string, derived = false): string => `${derived ? "agent:" : "dashboard:"}regr-answer-first-${name}-${run}`;
    const addTurns = (tk: string, n: number): void => {
      indexCodexTurn({ channel: "http-bridge", threadKey: tk, claudeSessionId: `${tk}-sid` });
      for (let i = 0; i < n; i++) {
        appendTranscript({ claudeSessionId: `${tk}-sid`, role: i % 2 === 0 ? "user" : "assistant", content: `턴${i}@${ts}:` + "가".repeat(PER), ts: (ts += 60_000) });
      }
    };
    /** 실제 조립 — 조립된 이력 턴 수(요약·현재 턴 제외)와 보낸 글 전체를 함께 돌려준다. */
    const request = async (tk: string, prompt = PROMPT): Promise<{ history: number; unsummarized: number; sent: string }> => {
      let history = -1;
      const input = await H.buildTurnHistory({ threadKey: tk, channel: "http-bridge", provider: "codex-oauth" }, prompt, [], "fake-token", undefined, "fake-model", 0, undefined,
        (b: { historyCount: number }) => { history = b.historyCount; });
      const wm = getThreadSummary(tk)?.compactedThrough ?? 0;
      return { history, unsummarized: loadThreadHistoryWithIds("http-bridge", tk, { after: wm }).length, sent: JSON.stringify(input) };
    };
    const { getEventBus } = await import("../../core/eventbus.js");
    const trims: { threadKey: string; droppedTurns: number; clippedTurns: number }[] = [];
    const unwatch = getEventBus().subscribe((e: { type: string; payload: unknown }) => {
      if (e.type === "llm.history_trimmed") trims.push(e.payload as never);
    });
    const trimsOf = (tk: string) => trims.filter((t) => t.threadKey === tk);
    /** 빠지거나 줄인 수를 모델에게 그대로 말했나 — 사용자에게 알린 수(마지막 이벤트)와 같아야 한다. 요약을 줄인 한 곳은 요약 안의 표시로 말한다. */
    const noted = (r: { history: number; unsummarized: number; sent: string }, tk: string): boolean => {
      const t = trimsOf(tk).at(-1);
      return t !== undefined && t.droppedTurns === r.unsummarized - r.history && r.sent.includes(H.droppedTurnsNote(t.droppedTurns, t.clippedTurns));
    };
    /** 다음 요청이 지금 상태 그대로 창에 들어가는가 — 제품 판정 그대로(전제 확인용). */
    const fitsNow = (tk: string): boolean => {
      const wm = getThreadSummary(tk)?.compactedThrough ?? 0;
      const turns = loadThreadHistoryWithIds("http-bridge", tk, { after: wm }).map((t: { id: number; role: string; content: string }) => t);
      return H.historyFitsCap(turns, wm, PROMPT.length + (getThreadSummary(tk)?.summary.length ?? 0) + H.FOLDED_TOOL_INDEX_MAX_CHARS, 200_000);
    };

    const out: Assertion[] = [];
    try {
      // ① 들어가는데 요약 기준(고수위)은 넘은 요청 — 요청 때 요약 0회 · 버린 턴 0 · 답한 뒤 접기가 정리한다.
      {
        const A = keyOf("fits");
        clearThreadSummary("http-bridge", A);
        addTurns(A, 44); // 44 × 3.75K ≈ 165K — 기준(15만) 위, 상한(20만) 아래
        const above = H.historyTriggerChars(H.historyFixedChars(0, PROMPT.length), 200_000) < 44 * PER;
        const fitsBefore = fitsNow(A);
        calls = 0;
        // 요청 구간의 압축 알림 — 접지 않았으면 «압축 중» 도 띄우지 않는다(시작만 내고 끝이 없으면 답하는 내내 ⏳ 가 남는다 · 재검토 G4).
        const alerts: string[] = [];
        const unsub = getEventBus().subscribe((e: { type: string; payload: { threadKey?: string } }) => {
          if ((e.type === "llm.compacting" || e.type === "llm.compacted") && e.payload.threadKey === A) alerts.push(e.type);
        });
        let r = { history: -1, unsummarized: -1, sent: "" };
        try { r = await request(A); } finally { unsub(); }
        const fg = calls;
        calls = 0;
        await H.compactHistoryAfterTurn(A);
        const after = calls;
        out.push(assert(
          "★★들어가는 요청은 요약 기준을 넘었어도 답 앞에서 접지 않는다(요약 0회 · 미요약 턴 전부 실림) — 정리는 답한 뒤 접기가 한다",
          above && fitsBefore && fg === 0 && alerts.length === 0 && r.history === r.unsummarized && r.unsummarized === 44 && after > 0,
          { above, fitsBefore, alerts, foregroundCalls: fg, history: r.history, unsummarized: r.unsummarized, postTurnCalls: after },
        ));
      }

      // ② 답한 뒤 접기가 잠금을 쥐고 도는 중에 온 다음 메시지 — 기다리지 않고 지금 저장된 것으로 답한다(접기는 끊기지 않고 이어진다).
      {
        const B = keyOf("during");
        clearThreadSummary("http-bridge", B);
        addTurns(B, 66); // ≈ 248K — 상한 위
        await request(B); // 설정이 기억된다(답한 뒤 접기의 재료)
        calls = 0;
        const gate = hold();
        const bg = H.compactHistoryAfterTurn(B);
        await gate;
        const r = await Promise.race([request(B), new Promise<null>((ok) => setTimeout(() => ok(null), 3_000))]);
        const duringCalls = calls;
        release();
        await bg;
        out.push(assert(
          "★★접기가 도는 중에 온 다음 메시지도 기다리지 않는다(접기를 붙잡아 둔 채 조립이 끝난다 · 요청이 부른 요약 0) · 접기는 양보로 끊기지 않는다",
          r !== null && duringCalls === 1 && r.history > 0 && calls > 1,
          { waited: r === null, duringCalls, history: r?.history, unsummarized: r?.unsummarized, afterRelease: calls },
        ));
      }

      // ③ 넘치는 요청 — 요약 0회로 바로, 최근 것부터 싣고 모델·사용자에게 알린다. 답한 뒤 접기가 끝나면 다음 요청은 빠짐 0. 파생 스레드는 종전대로 접고 보낸다.
      {
        const M = keyOf("over");
        const D = keyOf("over", true);
        for (const tk of [M, D]) { clearThreadSummary("http-bridge", tk); addTurns(tk, 66); }
        calls = 0;
        const m = await request(M);
        const mCalls = calls;
        const told = trimsOf(M);
        const newest = loadThreadHistoryWithIds("http-bridge", M).at(-1)!.content.slice(0, 20);
        await H.compactHistoryAfterTurn(M);
        const next = await request(M);
        calls = 0;
        const d = await request(D);
        out.push(assert(
          "★★넘치는 요청도 요약 0회로 바로 답한다 — 모든 행이 실리되 앞선 긴 행은 앞·뒤만, 줄인 수를 모델과 사용자에게 알린다",
          mCalls === 0 && m.history === m.unsummarized && m.sent.includes(newest) && m.sent.length - 90 * (m.history + 2) <= 200_500 && noted(m, M) && told.length === 1 && told[0]!.clippedTurns > 0,
          { mCalls, history: m.history, unsummarized: m.unsummarized, told },
        ));
        out.push(assert("★답한 뒤 접기가 끝나면 다음 요청은 빠짐 0 · 알림 0(모델 문장도 없음)",
          next.history === next.unsummarized && trimsOf(M).length === 1 && !next.sent.includes("길이 때문에"), { history: next.history, unsummarized: next.unsummarized }));
        out.push(assert("파생 스레드(답한 뒤 접기가 없다)는 종전대로 요청 때 접고 보낸다 — 버린 턴 0",
          calls > 0 && d.history === d.unsummarized && trimsOf(D).length === 0, { calls, history: d.history, unsummarized: d.unsummarized }));
      }

      // ④ 누적 요약이 요약 상한(2만)을 넘었지만 요청은 들어간다 — 답 앞 재압축 0 · 요약 그대로. 답한 뒤 접기가 줄인다.
      //  대조: 파생 스레드는 종전대로 요청 때 재압축한다.
      {
        const S = keyOf("recompact");
        const SD = keyOf("recompact", true);
        const cap = H.summaryCapChars(200_000) as number;
        const big = [0, 1, 2].map((i) => `구간${i}:` + "요".repeat(Math.ceil(cap / 2))).join(H.SUMMARY_SECTION_SEP);
        const seedSummary = (tk: string): void => {
          clearThreadSummary("http-bridge", tk);
          addTurns(tk, 4);
          const rows = loadThreadHistoryWithIds("http-bridge", tk);
          upsertThreadSummary({ threadKey: tk, summary: big, compactedThrough: rows[1]!.id });
        };
        seedSummary(S);
        seedSummary(SD);
        calls = 0;
        await request(S);
        const fg = calls;
        const kept = getThreadSummary(S)?.summary.length ?? 0;
        calls = 0;
        await H.compactHistoryAfterTurn(S);
        const post = calls;
        const shrunk = getThreadSummary(S)?.summary.length ?? 0;
        calls = 0;
        await request(SD);
        const derived = calls;
        out.push(assert(
          "★요약이 상한을 넘어도 요청이 들어가면 답 앞에서 재압축하지 않는다(요약 그대로) · 답한 뒤 접기가 줄인다 · 파생 스레드는 종전대로 요청 때 줄인다",
          big.length > cap && fg === 0 && kept === big.length && post > 0 && shrunk < kept && derived > 0,
          { summary: big.length, cap, foregroundCalls: fg, kept, postTurnCalls: post, shrunk, derivedCalls: derived },
        ));
      }

      // ⑤ 요약 때문에·이번 프롬프트 때문에 넘치는 요청 — 판정이 둘 다 센다(안 세면 창을 넘긴 채 보낸다).
      {
        const T = keyOf("summary-tips");
        clearThreadSummary("http-bridge", T);
        addTurns(T, 2);
        upsertThreadSummary({ threadKey: T, summary: "요".repeat(30_000), compactedThrough: loadThreadHistoryWithIds("http-bridge", T)[1]!.id });
        addTurns(T, 46); // 원문 ≈ 173K — 요약(30K)을 더해야 넘친다
        const P = keyOf("prompt-tips");
        clearThreadSummary("http-bridge", P);
        addTurns(P, 37); // 원문 ≈ 140K — 프롬프트 7만 자를 더해야 넘친다
        const shortFits = fitsNow(P);
        calls = 0;
        const t = await request(T);
        const p = await request(P, "붙여넣기 " + "로".repeat(70_000));
        out.push(assert("★요약·이번 프롬프트 때문에 넘쳐도 요약 0회로 바로 답하고 빠진 것을 알린다(판정이 둘 다 센다)",
          shortFits && calls === 0 && [T, P].every((tk) => trimsOf(tk)[0]!.clippedTurns > 0) && noted(t, T) && noted(p, P),
          { shortFits, calls, t: [t.history, t.unsummarized], p: [p.history, p.unsummarized] }));
      }

      // ⑥ 작은 창(bounded) — 사용자 대화는 거절하지 않고 최근 것부터 · 요약이 최신 턴을 밀어내지 않는다 · 혼자 넘는 최신 턴은 앞·뒤를 남긴다 · 파생은 종전 거절.
      {
        const turn = (id: number, content: string) => ({ id, role: id % 2 === 1 ? "user" : "assistant", content });
        const opt = (tk: string, capChars: number) => ({ threadKey: tk, fixedChars: 500, capChars, bounded: true });
        const S = keyOf("bounded");
        const stored = { allTurns: [turn(1, "옛".repeat(3_000)), turn(2, "중".repeat(900)), turn(3, "최신질문")], watermark: 0, summary: "요약머리" + "요".repeat(6_000) + "요약꼬리" };
        const b = H.historyForRequest(stored, opt(S, 5_000));
        const size = b.summary.length + b.turns.reduce((n: number, x: { content: string }) => n + x.content.length, 0);
        out.push(assert("★작은 창: 거절하지 않고 최근 턴부터 싣는다 · 요약은 앞·뒤를 남기고 줄어 최신 턴을 밀어내지 않는다 · 한계 안",
          b.turns.length === 3 && b.turns[0].content.startsWith("옛") && b.turns[2].content === "최신질문" && b.summary.startsWith("요약머리") && b.summary.includes("요약꼬리") && b.summary.includes("앞선 대화 1개는") && size + 500 <= 5_000,
          { turns: b.turns.length, summary: b.summary.length, size }));
        const L = keyOf("bounded-one");
        const one = H.historyForRequest({ allTurns: [turn(1, "앞" + "가".repeat(20_000) + "뒤")], watermark: 0, summary: "" }, opt(L, 5_000));
        out.push(assert("★혼자 자리를 넘는 최신 턴은 버리지 않고 앞·뒤를 남긴다 · 생략도 사용자에게 알린다",
          one.turns.length === 1 && one.turns[0].content.startsWith("앞") && one.turns[0].content.endsWith("뒤") && one.turns[0].content.length <= 4_500 && trimsOf(L)[0]?.clippedTurns === 1,
          { len: one.turns[0]?.content.length, trims: trimsOf(L) }));
        let refused = "";
        try { H.historyForRequest(stored, opt(keyOf("bounded", true), 5_000)); } catch (e) { refused = String(e); }
        const fit = H.historyForRequest({ ...stored, summary: "짧은 요약" }, opt(keyOf("bounded", true), 9_000));
        out.push(assert("파생 스레드는 작은 창에서 안 들어가면 종전처럼 보내지 않는다 · 들어가면 그대로",
          refused.includes("Cannot fit required history") && fit.turns.length === 3 && fit.summary === "짧은 요약", { refused, fit: fit.turns.length }));
        // 작은 창이 아니면 상한은 안전 여유다 — 아주 긴 붙여넣기가 자리를 어디까지 쓰든 요약과 바로 앞 문답이 함께 실린다(넘는 양은 요약 상한 2만 자까지).
        const near = { allTurns: [turn(1, "옛".repeat(6_000)), turn(2, "중".repeat(6_000)), turn(3, "직전질문"), turn(4, "직전답")], watermark: 0, summary: "요약머리" + "요".repeat(19_990) + "요약꼬리" };
        const soft = [150_000, 170_000, 178_000, 182_000, 185_000, 199_990, 200_500, 260_000].map((fixedChars) => {
          const r = H.historyForRequest(near, { threadKey: keyOf(`soft-${fixedChars}`), fixedChars, capChars: 200_000 });
          return { fixedChars, turns: r.turns.map((x: { content: string }) => x.content.slice(0, 4)), summary: r.summary.length, ends: r.summary.startsWith("요약머리") && r.summary.includes("요약꼬리"),
            size: r.summary.length + r.turns.reduce((n: number, x: { content: string }) => n + x.content.length, 0) };
        });
        out.push(assert("★보통 창에서 긴 붙여넣기가 자리를 얼마나 쓰든 요약의 앞·뒤와 바로 앞 문답이 함께 실리고 · 넘는 양은 묶여 있다",
          soft.every((x) => x.ends && x.turns.slice(-2).join() === "직전질문,직전답" && x.size <= Math.max(200_000 - x.fixedChars, 20_100)) && soft.every((x) => x.turns.length === 4), soft));
        // 직전 문답 중 하나가 아주 길어도 둘 다 받는다 — 긴 것은 앞·뒤를 남긴다(외부 실행기와 같은 약속).
        const big = "머리" + "붙".repeat(250_000) + "꼬리";
        const pair = [[big, "짧은답"], ["짧은질문", big], [big, big]].flatMap(([q, a]) => [[200_000, false], [30_000, true]].map(([capChars, bounded]) => {
          const r = H.historyForRequest({ allTurns: [turn(1, "옛말"), turn(2, "옛답"), turn(3, q!), turn(4, a!)], watermark: 0, summary: "요".repeat(300) }, { threadKey: keyOf(`pair-${capChars}-${q!.length}-${a!.length}`), fixedChars: 1_000, capChars: capChars as number, bounded: bounded as boolean });
          const last2 = r.turns.slice(-2).map((x: { content: string }) => x.content);
          return last2.length === 2 && [q!, a!].every((s, i) => last2[i] === s || (last2[i]!.startsWith("머리") && last2[i]!.endsWith("꼬리"))) && last2.join("").length <= (capChars as number);
        }));
        out.push(assert("★바로 앞 질문이나 답이 아주 길어도 둘 다 앞·뒤가 실린다", pair.length === 6 && pair.every(Boolean), pair));
        // 요약만 줄었을 때 — 원문은 다 실렸어도 알린다 · 요약은 남는 자리를 다 쓴다.
        const K = keyOf("summary-only");
        const only = H.historyForRequest({ allTurns: [turn(1, "질문"), turn(2, "답")], watermark: 0, summary: "요".repeat(9_000) }, opt(K, 5_000));
        out.push(assert("★요약만 줄어도 사용자에게 알린다 · 최근 글이 짧으면 요약이 남는 자리를 쓴다", only.turns.length === 2 && trimsOf(K).length === 1 && trimsOf(K)[0]!.clippedTurns === 1 && only.summary.length > 4_000, { summary: only.summary.length, trims: trimsOf(K) }));
        // 답 전에 접는 것은 기다리는 사람이 없는 대화뿐이고, 어댑터를 가리지 않는다.
        const folds: Record<string, number> = {};
        for (const [tk, adapter] of [...["codex", "openai", "plugin:x"].map((a) => ["dashboard", a]), ...["worker", "agent", "scheduler", "endpoint", "gateway", "plugin"].map((k) => [k, "codex"])] as [string, string][]) {
          const threadKey = `${tk}:regr-answer-first-who-${adapter}-${run}`;
          addTurns(threadKey, 66);
          let asked = 0;
          await H.compactThreadHistory({ channel: "http-bridge", threadKey, provider: `who-${tk}-${adapter}`, adapter, budget: { instructionsChars: 0, promptChars: 0 }, summarize: async () => { asked += 1; return `요약 ${"정리했다 ".repeat(30)}`; } });
          folds[`${tk}/${adapter}`] = asked;
        }
        out.push(assert("★사용자 대화는 어느 어댑터든 답 전에 요약하지 않고, 파생 대화는 종류를 가리지 않고 종전처럼 먼저 접는다",
          Object.entries(folds).every(([k, v]) => k.startsWith("dashboard/") ? v === 0 : v > 0), folds));
        const emoji = [0, 1, 2, 3].map((n) => H.historyForRequest({ allTurns: [turn(1, "가".repeat(n) + "😀".repeat(9_000))], watermark: 0, summary: "" }, opt(keyOf(`emoji-${n}`), 5_000)).turns[0].content as string);
        out.push(assert("가운데를 뺄 때 이모지를 반으로 자르지 않는다", emoji.every((s) => s.includes("생략") && !/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(s)), emoji.map((s) => s.length)));
      }

      // ⑦ 그래도 잘리면 **남긴다** — 종전 창 안전망은 조용히 버렸다(버린 턴은 요약에도 원문에도 없어 모델이 못 본다). 아주 긴 붙여넣기는
      //  설계상 원문을 영구히 접지 않고(요약 기준의 프롬프트 몫 상한) 그 요청에서만 옛 턴이 빠진다 — 그 빈도를 이 줄로 잰다.
      {
        const Q = keyOf("drop-logged");
        clearThreadSummary("http-bridge", Q);
        addTurns(Q, 10);
        const warns: string[] = [];
        const realWarn = console.warn;
        console.warn = (...a: unknown[]): void => { warns.push(a.map(String).join(" ")); };
        let r = { history: -1, unsummarized: -1, sent: "" };
        try {
          r = await request(Q, "붙여넣기 " + "로".repeat(185_000));
        } finally {
          console.warn = realWarn;
        }
        const line = warns.find((w) => w.includes("창 안전망이 이력을 잘랐다")) ?? "";
        const cut = trimsOf(Q)[0]?.clippedTurns ?? 0;
        out.push(assert(
          "★창 안전망이 이력을 줄이면 버린 수·줄인 수와 threadKey 를 로그에 남긴다(조용한 손실 금지)",
          cut > 0 && line.includes(`${r.unsummarized - r.history}턴 버림`) && line.includes(`${cut}곳 가운데 생략`) && line.includes(`threadKey=${Q}`),
          { cut, line },
        ));
      }

      // ⑧ **경계 훑기 — 접힌 도구 목록이 실제로 붙는 대화** (재검토 G1·G2·G3). 보내는 요약 뒤엔 접힌 긴 도구 결과 목록이 붙는데, 목록이 빈
      //  픽스처로는 판정이 그 몫을 빼먹어도 초록이었다. 1천 자 간격으로 훑어 **어느 크기에서도** 한계를 넘기지 않고, 빠졌으면 반드시 알린다.
      {
        const { appendApiTurn } = await import("../../store/memory.js");
        const call = (id: string, args: unknown) => ({ type: "function_call" as const, call_id: id, name: "Read", arguments: JSON.stringify(args) });
        const res = (id: string, output: string) => ({ type: "function_call_output" as const, call_id: id, output });
        const S0 = 6_000;
        const rows: { k: number; calls: number; cut: number; index: number; told: boolean; size: number }[] = [];
        for (let k = 0; k < 56; k++) {
          const W = keyOf(`edge-${k}`);
          clearThreadSummary("http-bridge", W);
          for (let i = 0; i < 30; i++) {
            appendApiTurn({ channel: "http-bridge", threadKey: W, claudeSessionId: `${W}-tools`, userContent: "질문", assistantContent: "답",
              items: [call(`c${i}`, { path: `docs/file-${i}-${"x".repeat(60)}.md` }), res(`c${i}`, "결과 " + "나".repeat(H.FOLD_TOOL_OUTPUT_HEAD + 300))] });
          }
          const folded = loadThreadHistoryWithIds("http-bridge", W);
          upsertThreadSummary({ threadKey: W, summary: "요".repeat(S0), compactedThrough: folded[folded.length - 1]!.id });
          const index = H.foldedToolIndex("http-bridge", W, folded[folded.length - 1]!.id).length;
          // 경계 바로 아래(약 8천 자 여유)에서 시작해 1천 자씩 — 원문 한 턴 1천 자 남짓
          const base = Math.floor((200_000 - PROMPT.length - S0 - index - 8_000) / 1_020);
          indexCodexTurn({ channel: "http-bridge", threadKey: W, claudeSessionId: `${W}-sid` });
          for (let i = 0; i < base + k; i++) {
            appendTranscript({ claudeSessionId: `${W}-sid`, role: i % 2 === 0 ? "user" : "assistant", content: `e${i}:` + "다".repeat(1_000), ts: (ts += 60_000) });
          }
          calls = 0;
          const r = await request(W);
          const cut = r.unsummarized - r.history + (trimsOf(W)[0]?.clippedTurns ?? 0);
          // 메시지 틀(약 90자)을 뺀 실제 글자.
          rows.push({ k, calls, cut, index, told: trimsOf(W).length === 1 && noted(r, W), size: r.sent.length - 90 * (r.history + 2) });
        }
        const wrong = rows.filter((x) => x.calls !== 0 || (x.cut > 0) !== x.told || x.size > 201_000);
        out.push(assert(
          "★접힌 도구 목록이 붙는 대화의 경계 근처 어느 크기에서도 요약 0회 · 상한 안 · 빠졌을 때만 알린다 · 훑기가 «전부» 와 «일부» 를 둘 다 지났다",
          rows[0]!.index > 0 && wrong.length === 0 && rows[0]!.cut === 0 && rows.at(-1)!.cut > 0,
          { index: rows[0]!.index, wrong, firstCut: rows.find((x) => x.cut > 0)?.k },
        ));
      }
    } finally {
      unwatch();
      H.setSummarizerPort(null);
    }
    return out;
  },
};
