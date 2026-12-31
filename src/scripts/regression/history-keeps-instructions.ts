/**
 * **요약이 밀려도 앞선 지시·정정·승인이 요청에 남는다** (2026-12-30, `docs/decisions/2026-12-30-history-keeps-instructions.md`).
 *
 * 사고: 하루 약 11만 자를 붙이는 대화에서 요약이 못 따라가는 동안, 이력 조립이 큰 행 하나에서 멈춰 그 앞을 전부 버렸다 — 세션 규칙·정정·승인이
 *  요약에도 원문에도 없는 요청이 나갔다(벤치 9회). 실제 조립(`buildTurnHistory`·`historyForRequest`·`assembleExecutorPrompt`)으로 본다. 모델 호출 0.
 */
import path from "node:path";
import { fileURLToPath } from "node:url";
import { assert, spawnWithin, type Assertion, type RegressionCheck } from "./_framework.js";

type Turn = { role: string; content: string; items?: unknown[]; said?: string[]; clipped?: true };

export const check: RegressionCheck = {
  name: "history-keeps-instructions",
  guards: "요약이 도는 동안 이어진 긴 입력에서 첫 지시·정정·승인이 요약에도 원문에도 없이 빠지던 것(12-29 벤치 9회) · 작업 중 추가 지시가 도구 기록과 함께 사라지거나(Codex) 저장조차 안 되던 것(OpenAI 호환)",
  run: async () => {
    const H = (await import("../../core/llm-runtime/adapters/openai-codex-oauth-history.js")) as any;
    const O = (await import("../../core/llm-runtime/adapters/openai-agents-sdk.js")) as any;
    const { assembleExecutorPrompt } = await import("../../core/llm-runtime/adapters/_executor-prompt.js");
    const { initStore } = await import("../../store/sessions.js");
    const { appendApiTurn, loadThreadHistoryWithIds } = await import("../../store/memory.js");
    const { recordTokenDensity } = await import("../../store/token-density.js");
    const { getThreadSummary } = await import("../../store/thread-summaries.js");
    const { getEventBus } = await import("../../core/eventbus.js");
    initStore();
    const run = Date.now();
    const out: Assertion[] = [];
    const trims: { threadKey: string; droppedTurns: number; clippedTurns: number; toolsOmittedTurns: number }[] = [];
    const unwatch = getEventBus().subscribe((e: { type: string; payload: unknown }) => { if (e.type === "llm.history_trimmed") trims.push(e.payload as never); });
    const trimOf = (tk: string) => trims.filter((t) => t.threadKey === tk).at(-1);
    /** `from` 뒤에 새로 나온 알림이 실제로 줄인 것과 같은가 — 줄인 것이 있으면 정확히 하나, 없으면 0. */
    const told = (tk: string, from: number, want: { dropped: number; clipped: number; tools?: number }): boolean => {
      const got = trims.slice(from).filter((t) => t.threadKey === tk);
      if (want.dropped + want.clipped + (want.tools ?? 0) === 0) return got.length === 0;
      return got.length === 1 && got[0]!.droppedTurns === want.dropped && got[0]!.clippedTurns === want.clipped && got[0]!.toolsOmittedTurns === (want.tools ?? 0);
    };
    const marksIn = (text: string): number => text.split("자 생략)…").length - 1;
    const miscounted: unknown[] = [];
    const quiet = console.warn;
    console.warn = () => {};
    try {
      // ① 연속 입력 — 요약이 붙잡힌 채(held) · 턴마다 한 회차씩만(progress). 벤치와 같은 모양(하루 약 11.7만 자).
      for (const mode of ["held", "progress"] as const) {
        const tk = `dashboard:regr-keeps-${mode}-${run}`;
        let gates: (() => void)[] = [];
        let asked = 0;
        const open = async (ms: number): Promise<void> => { const g = gates; gates = []; g.forEach((f) => f()); await new Promise((r) => setTimeout(r, ms)); };
        H.setSummarizerPort(async (_t: string, n: number) => { asked += 1; await new Promise<void>((r) => gates.push(r)); return `요약 ${"약".repeat(Math.max(100, Math.min(n, 3_000)))}`; });
        const marks: { id: number; text: string }[] = [];
        const bad: unknown[] = [];
        let trimmedTurns = 0;
        const request = async (text: string) => {
          recordTokenDensity(tk, 281_600, 100_000);
          let b = { summaryCount: 0, historyCount: 0 };
          const before = asked;
          const input = await H.buildTurnHistory({ threadKey: tk, channel: "http-bridge", provider: "codex-oauth" }, `맥락 ${text}`, [], "t", undefined, "gpt-6.3-astra", 29_500, undefined, (x: typeof b) => { b = x; });
          return { sent: JSON.stringify(input.slice(0, -1)), calls: asked - before, rows: b.historyCount };
        };
        for (let d = 1; d <= 11; d++) {
          const rule = d === 1 ? `첫지시-머리 ${"세션 전체 규칙. ".repeat(110)}첫지시-끝` : d === 5 ? "정정-5일부터 sev4 제외" : d === 6 ? "승인-a.txt 만 삭제 허용" : "";
          const text = d === 11 ? "마지막 정리" : `${rule}\n로그 ${d}\n${`[08:0${d % 10}] 줄 `.repeat(11_600)}\n꼬리지시-${d}.`;
          const wm = getThreadSummary(tk)?.compactedThrough ?? 0;
          const from = trims.length;
          const r = await request(text);
          const rows = loadThreadHistoryWithIds("http-bridge", tk, { after: wm }).length;
          const lost = marks.filter((m) => m.id > wm && !r.sent.includes(m.text)).map((m) => m.text);
          // 줄인 행 수는 보낸 글의 생략 표시로 따로 센다 — 이 대화는 행마다 글이 하나고 요약은 짧아 줄지 않는다.
          const clipped = marksIn(r.sent);
          if (clipped > 0) trimmedTurns += 1;
          if (lost.length > 0 || r.calls > 0 || r.rows !== rows || r.sent.length > 375_000 || !told(tk, from, { dropped: 0, clipped }) || r.sent.includes("길이 때문에") !== clipped > 0 || (clipped > 0 && !r.sent.includes(H.droppedTurnsNote(0, clipped)))) bad.push({ d, lost, calls: r.calls, rows: [r.rows, rows], size: r.sent.length, clipped, trims: trims.slice(from) });
          appendApiTurn({ channel: "http-bridge", threadKey: tk, claudeSessionId: `s-${tk}`, userContent: text, userSent: `맥락 ${text}`, assistantContent: `답 ${d}` });
          const id = loadThreadHistoryWithIds("http-bridge", tk, { after: 0 }).at(-2)!.id;
          if (d === 1) marks.push({ id, text: "첫지시-머리" }, { id, text: "첫지시-끝" });
          if (d === 5) marks.push({ id, text: "정정-5일부터 sev4 제외" });
          if (d === 6) marks.push({ id, text: "승인-a.txt 만 삭제 허용" });
          if (d < 11) marks.push({ id, text: `꼬리지시-${d}.` });
          void H.compactHistoryAfterTurn(tk);
          await new Promise((r2) => setTimeout(r2, 20));
          if (mode === "progress") await open(60);
        }
        out.push(assert(`★★요약이 ${mode === "held" ? "끝나지 않아도" : "한 회차씩만 진행돼도"} 미요약 행은 모두 실린다 — 첫 지시·정정·승인·꼬리 지시 누락 0 · 요약 대기 0회 · 상한 안 · 줄인 수를 모델에게 말한다`,
          bad.length === 0 && marks.length === 14 && trimmedTurns > 3, { bad, trimmedTurns }));
        for (let i = 0; i < 200 && (gates.length > 0 || i < 5); i++) await open(10);
        const done = setInterval(() => void open(0), 10);
        await H.settleThreadCompaction(tk);
        // 한 번에 접는 회차에 상한이 있다 — 밀린 것이 많으면 다음 답 뒤의 정리까지 돈다.
        await request("정리 중의 말");
        await H.compactHistoryAfterTurn(tk);
        clearInterval(done);
        const n = trims.length;
        const next = await request("다음 말");
        out.push(assert(`정리가 따라잡은 다음 요청은 줄임·알림 0(${mode})`, trims.length === n && !next.sent.includes("길이 때문에") && next.sent.includes("요약 약"), { size: next.sent.length, extra: trims.slice(n) }));
      }

      // ② 넘칠 때 한 행이 줄어드는 순서 — 작업 중 추가 지시는 도구 기록·긴 답과 함께 사라지지 않는다.
      const turn = (id: number, role: string, content: string, extra: object = {}) => ({ id, role, content, ...extra });
      const call = (id: string, n: number) => [{ type: "function_call", call_id: id, name: "Read", arguments: "{}" }, { type: "function_call_output", call_id: id, output: "결".repeat(n) }];
      const withItems = (items: unknown[]) => ({ items, itemsChars: H.turnItemsChars(items), foldItems: items.map((item, seq) => ({ seq, item })) });
      const ask = (tk: string, allTurns: unknown[], o: object, summary = ""): { turns: Turn[]; summary: string; sent: string; size: number } => {
        const from = trims.length;
        const r = H.historyForRequest({ allTurns, watermark: 0, summary }, { threadKey: tk, fixedChars: 0, ...o });
        const want = {
          dropped: allTurns.length - r.turns.length,
          clipped: r.turns.filter((t: Turn) => marksIn([t.content, ...(t.said ?? [])].join()) > 0).length + (marksIn(r.summary) > 0 ? 1 : 0),
          // 글까지 줄인 행은 «줄임» 으로만 센다(종전 계약) — 한 행을 두 번 세지 않는다.
          tools: r.turns.filter((t: Turn, i: number) => t.items === undefined && t.clipped !== true && ((allTurns.slice(allTurns.length - r.turns.length)[i] as Turn).items ?? []).some((it) => (it as { type: string }).type !== "message")).length,
        };
        if (!told(tk, from, want)) miscounted.push({ tk, want, got: trims.slice(from) });
        const input = H.buildCodexInputArray(r.turns, r.summary, { type: "message", role: "user", content: [] });
        return { ...r, sent: JSON.stringify(input), size: JSON.stringify(input.slice(0, -1)).length };
      };
      const steer = { type: "message", role: "user", text: "추가지시-b.txt 는 건드리지 마" };
      {
        const T = `dashboard:regr-keeps-tools-${run}`;
        const a = ask(T, [turn(1, "user", "첫 부탁"), turn(2, "assistant", "답하나", { ...withItems([...call("c1", 30_000), steer]), items: [...call("c1", 30_000), { ...steer, text: "추가지시-b…[앞부분만]" }] }), turn(3, "user", "둘째"), turn(4, "assistant", "답둘")], { capChars: 5_000, bounded: true });
        const B = `dashboard:regr-keeps-answer-${run}`;
        const b = ask(B, [turn(1, "user", "첫 부탁"), turn(2, "assistant", `긴답-머리${"답".repeat(40_000)}긴답-꼬리`, withItems([...call("c1", 100), steer])), turn(3, "user", "둘째"), turn(4, "assistant", "답둘")], { capChars: 5_000, bounded: true });
        out.push(assert("★도구 기록을 뺀 행도, 가운데를 줄인 행도 작업 중 추가 지시는 깎기 전 전문으로 남는다(기록 순서대로)",
          a.sent.includes(steer.text) && !a.sent.includes("결결") && a.sent.indexOf(steer.text) < a.sent.indexOf("답하나") && a.turns[1]!.items === undefined && a.turns[1]!.clipped === undefined
            && b.sent.includes(steer.text) && b.sent.includes("긴답-머리") && b.sent.includes("긴답-꼬리") && trimOf(B)?.clippedTurns === 1 && b.sent.includes("첫 부탁"), { a: a.sent.slice(0, 400), b: b.sent.length, t: [trimOf(T), trimOf(B)] }));
      }
      {
        const S = `dashboard:regr-keeps-sent-${run}`;
        const block = `<system-reminder>\n상황블록 ${"값 ".repeat(3_000)}\n</system-reminder>`;
        const s = ask(S, [turn(1, "user", "승인-이것만 지워", { sent: `${block}\n\n승인-이것만 지워` }), turn(2, "assistant", "네"), turn(3, "user", `${block}\n\n머리말${"말".repeat(9_000)}`), turn(4, "assistant", "답")], { capChars: 4_000, bounded: true });
        out.push(assert("★사용자 행이 줄 때 상황 블록부터 뗀다 — 발화는 전문이거나 앞·뒤, 블록 조각은 남지 않는다",
          s.turns.length === 4 && s.turns[0]!.content === "승인-이것만 지워" && s.turns[2]!.content.startsWith("머리말") && !/상황블록|system-reminder/.test(JSON.stringify(s.turns)), s.turns.map((t) => t.content.slice(0, 40))));
      }

      {
        // 추가 지시가 여럿인 행 — 메시지마다 틀을 세는 좁은 자리에서도 그 행과 앞선 행이 빠지지 않는다. 실제 지시엔 200자쯤 되는 머리말이 붙는다.
        const { STEERING_NOTE_PREFIX } = await import("../../core/steering.js");
        const said = [1, 2, 3, 4].map((k) => ({ ...steer, text: `${STEERING_NOTE_PREFIX}\n지시${k}-파일 ${k} 는 두세요.` }));
        const wide = Array.from({ length: 12 }, (_, i) => turn(i + 1, i % 2 === 0 ? "user" : "assistant", `머리${i} ${"긴".repeat(20_000)} 꼬리${i}.`, i === 5 ? withItems([...call("m", 9_000), ...said]) : {}));
        const many = ask(`dashboard:regr-keeps-many-${run}`, wide, { capChars: 200_000, historyRoom: 16_000 });
        const four = ask(`dashboard:regr-keeps-four-${run}`, wide.slice(4, 8), { capChars: 200_000, historyRoom: 4_600 });
        // 되살린 항목 안에 지시가 아주 많으면 메시지마다 늘어나는 모양까지 센다 — «다 들어간다» 로 읽고 상한을 넘기지 않는다.
        const crowd = [turn(1, "user", "부탁"), turn(2, "assistant", "답", withItems(Array.from({ length: 200 }, (_, k) => ({ ...steer, text: `지시${k}-`.padEnd(250, "글") }))))];
        const wire = [59_000, 60_000, 66_000].map((historyRoom) => ({ historyRoom, size: ask(`dashboard:regr-keeps-wire-${historyRoom}-${run}`, crowd, { capChars: 200_000, historyRoom }).size }));
        // 최소 몫의 합이 딱 들어가는 자리 — 가장 새 행의 지시가 많아도(짧은 것 12개) 전부 전문이고 앞선 행도 남는다.
        const dozen = Array.from({ length: 12 }, (_, k) => `지시${k}:`.padEnd(100, "글"));
        const newest = ask(`dashboard:regr-keeps-newest-${run}`, [turn(1, "user", "옛".repeat(9_000)), turn(2, "user", "앞".repeat(9_000)), turn(3, "assistant", "답".repeat(9_000), withItems([...call("w", 9_000), ...dozen.map((text) => ({ ...steer, text }))]))], { capChars: 200_000, historyRoom: 4_650 + 220 });
        // 틀조차 모자란 자리 — 오래된 지시부터 포기하고 가장 새 지시와 답은 남는다. 앞선 짧은 행도 남는다.
        const tight = ask(`dashboard:regr-keeps-tight-${run}`, [turn(1, "user", "승인"), turn(2, "assistant", "답".repeat(3_000), withItems([...call("z", 100), ...[1, 2, 3, 4, 5, 6].map((k) => ({ ...steer, text: `짧은지시${k}` }))]))], { capChars: 200_000, historyRoom: 1_000 });
        const all4 = (x: { sent: string }): boolean => [1, 2, 3, 4].every((k) => x.sent.split(`지시${k}-파일 ${k} 는 두세요.`).length === 2);
        out.push(assert("★한 턴에 추가 지시가 여럿이어도 — 요청 전체 상한 안에서 모든 행과 모든 지시가 한 번씩 남고, 틀조차 모자라면 오래된 지시부터 줄인다",
          many.turns.length === 12 && all4(many) && many.size <= 16_000 / 0.95 && four.turns.length === 4 && all4(four) && four.size <= 4_600 / 0.95
            && wire.every((x) => x.size <= x.historyRoom / 0.95) && newest.turns.length === 3 && dozen.every((d) => newest.sent.includes(d)) && tight.turns.length === 2 && tight.sent.includes("승인") && tight.sent.includes("짧은지시6") && !tight.sent.includes("짧은지시1") && tight.size <= 1_000 / 0.95,
          { wire, many: [many.turns.length, many.size], four: [four.turns.length, four.size], newest: [newest.turns.length, newest.size, dozen.filter((d) => newest.sent.includes(d)).length], tight: [tight.turns.length, tight.size, tight.sent] }));
      }
      {
        // 항목이 너무 많아 되살리기가 메시지까지 다 뺀 턴 — 추가 지시만 따로 싣는다. 되살린 항목에 있으면 다시 싣지 않는다.
        const store = (tk: string, items: unknown[]) => {
          appendApiTurn({ channel: "http-bridge", threadKey: tk, claudeSessionId: `s-${tk}`, userContent: "정리해줘", assistantContent: "정리했습니다", items: items as never });
          return H.storedThreadHistory({ channel: "http-bridge", threadKey: tk, provider: "codex-oauth", adapter: "codex", budget: { instructionsChars: 0, promptChars: 0 }, summarize: async () => "" }).allTurns;
        };
        const mids = Array.from({ length: 900 }, (_, i) => ({ type: "message", role: "assistant", text: `중간 ${i} ${"말".repeat(100)}` }));
        const goneTurns = store(`dashboard:regr-keeps-gone-${run}`, [steer, ...mids]);
        const gone = ask(`dashboard:regr-keeps-gone-${run}`, goneTurns, { capChars: 200_000 });
        const noteTurns = store(`dashboard:regr-keeps-note-${run}`, [...call("n", 10), steer, ...mids]);
        const note = ask(`dashboard:regr-keeps-note-${run}`, noteTurns, { capChars: 200_000 });
        const kept = ask(`dashboard:regr-keeps-once-${run}`, store(`dashboard:regr-keeps-once-${run}`, [...call("k", 10), steer]), { capChars: 200_000 });
        out.push(assert("★되살리기가 메시지까지 다 뺀 턴도 추가 지시는 한 번 실린다 — 되살린 항목에 있으면 겹치지 않는다",
          goneTurns[1].items.length === 0 && noteTurns[1].items.length === 1 && [gone, note, kept].every((x) => x.sent.split(steer.text).length === 2 && x.sent.indexOf(steer.text) < x.sent.indexOf("정리했습니다")),
          { items: [goneTurns[1].items.length, noteTurns[1].items.length], n: [gone, note, kept].map((x) => x.sent.split(steer.text).length - 1) }));
      }

      // ③ 작은 창·요청 전체 상한·좁은 자리 — 상한 안이고, 최소 몫이 들어가면 한 행도 안 빠진다.
      {
        const rows = Array.from({ length: 12 }, (_, i) => turn(i + 1, i % 2 === 0 ? "user" : "assistant", `머리${i} ${"긴".repeat(20_000)} 꼬리${i}.`));
        const all = (x: { sent: string }): boolean => rows.every((_, i) => x.sent.includes(`머리${i} `) && x.sent.includes(`꼬리${i}.`));
        const small = ask(`dashboard:regr-keeps-small-${run}`, rows, { capChars: 20_000, bounded: true }, `요약머리${"요".repeat(30_000)}요약꼬리`);
        const room = ask(`dashboard:regr-keeps-room-${run}`, rows, { capChars: 200_000, historyRoom: 16_000 });
        // 창을 모르는 모델(이력 상한 20만) + 지침 5만 + 붙여넣기 11.7만 + 저장된 요약 — 남는 자리가 좁다.
        const wide = ask(`dashboard:regr-keeps-wide-${run}`, rows, { capChars: 200_000, fixedChars: 167_000 }, `요약머리${"요".repeat(20_000)}요약꼬리`);
        out.push(assert("★작은 창·요청 전체 상한·긴 이번 입력에서도 12행 모두 앞·뒤가 실리고 상한 안이다",
          all(small) && small.summary.includes("요약꼬리") && small.turns.reduce((n, t) => n + t.content.length, small.summary.length) <= 20_000
            && all(room) && room.size <= 16_000 / 0.95 && all(wide) && wide.summary.includes("요약꼬리") && wide.turns.reduce((n, t) => n + t.content.length, wide.summary.length) <= 33_000,
          { small: small.size, room: room.size, wide: wide.size, n: [small, room, wide].map((x) => x.turns.length) }));
        // 턴 도중 두 번 이어 줄여도 — 매번 한계 안 · 남은 행의 앞·뒤와 안내가 있다.
        const R = `dashboard:regr-keeps-shrink-${run}`;
        const build = (historyRoom: number) => { const r = H.historyForRequest({ allTurns: rows, watermark: 0, summary: "" }, { threadKey: R, fixedChars: 0, capChars: 200_000, historyRoom }); return H.buildCodexInputArray(r.turns, r.summary, { type: "message", role: "user", content: [] }).slice(0, -1); };
        let builds = 0;
        // 조립할 때마다 그 조립의 알림이 정확히 하나 — 마지막 조립의 수는 돌려준 입력에서 따로 센 것과 같다.
        const step = (make: () => unknown[]): { items: unknown[]; size: number; told: boolean } => {
          const from = trims.length;
          builds = 0;
          const items = make();
          const text = JSON.stringify(items);
          const present = rows.filter((_, i) => text.includes(`머리${i} `)).length;
          const mine = trims.slice(from).filter((t) => t.threadKey === R);
          const clipped = marksIn(text);
          return { items, size: text.length, told: builds > 0 && mine.length === builds && told(R, trims.lastIndexOf(mine.at(-1)!), { dropped: 12 - present, clipped }) && text.includes(H.droppedTurnsNote(12 - present, clipped)) };
        };
        const counted = (room: number): unknown[] => { builds += 1; return build(room); };
        const first = step(() => counted(100_000));
        const shrink = H.historyShrinker(R, 100_000, counted);
        const one = step(() => shrink(first.items, 20_000));
        const two = step(() => shrink(one.items, 20_000));
        out.push(assert("★턴 도중 이어서 줄여도 매번 한계 안이고 12행의 앞·뒤가 남으며, 조립마다 알림이 정확히 하나이고 안내의 수가 실제 입력과 같다",
          one.size <= first.size - 20_000 && two.size <= one.size - 20_000 && all({ sent: JSON.stringify(two.items) }) && [first, one, two].every((x) => x.told), [first, one, two].map((x) => [x.size, x.told])));
        const edge = [-500, 0, 50, 300, 520, 700].map((historyRoom) => { const r = ask(`dashboard:regr-keeps-edge-${historyRoom}-${run}`, rows, { capChars: 200_000, historyRoom }); return { historyRoom, n: r.turns.length, chars: r.turns.reduce((n, t) => n + 130 + t.content.length, r.summary.length) }; });
        out.push(assert("자리가 없거나 아주 좁아도 던지지 않고 안내만 싣거나 최신 행부터 싣는다", edge.every((e) => e.historyRoom < 140 ? e.n === 0 : e.chars <= e.historyRoom) && edge.at(-1)!.n >= 2, edge));
      }

      // ④ 다 들어가면 글자까지 그대로 · 파생 스레드(요청 때 접고 온 것)는 종전 규칙.
      {
        const rows = [turn(1, "user", "하나", { sent: "맥락 하나" }), turn(2, "assistant", "답", withItems([...call("c", 50), steer])), turn(3, "user", "둘")];
        const n = trims.length;
        const fit = ask(`dashboard:regr-keeps-fit-${run}`, rows, { capChars: 200_000 }, "요약");
        const big = [turn(1, "user", "옛".repeat(90_000)), turn(2, "assistant", "큰".repeat(199_000)), turn(3, "user", "새말")];
        const derived = H.historyForRequest({ allTurns: big, watermark: 0, summary: "" }, { threadKey: `agent:regr-keeps-${run}`, fixedChars: 0, capChars: 200_000 }).turns as Turn[];
        out.push(assert("다 들어가면 보낸 그대로·도구 기록까지 되살리고 알림 0 · 추가 지시는 한 번 · 파생 스레드는 종전대로 안 들어가는 행에서 멈춘다",
          fit.sent.includes("맥락 하나") && fit.sent.includes("결결") && fit.sent.split(steer.text).length === 2 && fit.summary === "요약" && trims.length === n + 1 && derived.map((t) => t.content.length).join() === "199000,2", { fit: fit.summary, trims: trims.length - n, derived: derived.map((t) => t.content.length) }));
      }

      {
        // 파생 스레드(매니저 등) — 추가 지시는 종전대로 다 실은 뒤 남는 자리에만 더한다. 실리던 행을 밀어내지 않고, 보내지 않는 상한이 있으면 더하지 않는다.
        const at = (allTurns: unknown[], o: object) => {
          const D = `agent:regr-keeps-said-${run}`;
          const from = trims.length;
          const r = H.historyForRequest({ allTurns, watermark: 0, summary: "" }, { threadKey: D, fixedChars: 0, ...o }) as { turns: Turn[]; summary: string };
          return { shape: r.turns.map((t) => `${t.content.length}+${(t.said ?? []).join("").length}`).join(), summary: r.summary, trims: trims.slice(from) };
        };
        const loose = [turn(1, "user", "옛".repeat(4_000)), turn(2, "assistant", "답".repeat(4_000), { items: [steer], itemsChars: 0, said: [steer.text], foldItems: [{ seq: 0, item: steer }] }), turn(3, "user", "새말")];
        const n = steer.text.length;
        // 지시는 못 실어도 안내 한 문장은 들어가는 자리 — 모델에게도 말한다. 그 자리도 없으면 종전 입력 그대로다(상한을 넘기지 않는다).
        const long = loose.map((t) => (t.id === 2 ? { ...t, said: ["지".repeat(900)], foldItems: [{ seq: 0, item: { ...steer, text: "지".repeat(900) } }] } : t));
        const roomy = at(loose, { capChars: 8_002 + n }), told1 = at(long, { capChars: 8_002 + 400 }), full = at(loose, { capChars: 8_001 + n });
        const limits = [at(loose, { capChars: 8_002, bounded: true }), at(loose, { capChars: 90_000, bounded: true }), at(loose, { capChars: 90_000, historyRoom: 20_000 })];
        // Codex 처럼 되살리는 항목 안의 지시 — 도구 기록을 뺄 때도 앞선 행이 먼저다.
        const inItems = [turn(1, "user", "앞".repeat(500)), turn(2, "assistant", "답".repeat(400), withItems([...call("d", 3_000), { ...steer, text: "지".repeat(500) }])), turn(3, "user", "큰".repeat(199_000))];
        const tight = at(inItems, { capChars: 200_000 }), spare = at(inItems, { capChars: 200_400 });
        out.push(assert("★파생 스레드의 추가 지시는 종전대로 다 실은 뒤 남는 자리에만 — 앞선 행을 밀어내지 않고, 상한이 있는 요청은 종전 입력 그대로이며, 못 실은 것은 알린다",
          roomy.shape === `4000+0,4000+${n},2+0` && roomy.trims.length === 0 && [told1, full].every((x) => x.shape === "4000+0,4000+0,2+0" && x.trims[0]?.clippedTurns === 1) && told1.summary === H.droppedTurnsNote(0, 1) && full.summary === ""
            && limits.every((x) => x.shape === "4000+0,4000+0,2+0" && x.summary === "" && x.trims.length === 1 && x.trims[0]!.clippedTurns === 1)
            && tight.shape === "500+0,400+0,199000+0" && tight.trims[0]?.toolsOmittedTurns === 1 && spare.shape === "500+0,400+500,199000+0", { roomy, told1, full, limits, tight, spare }));
      }

      {
        // 파생 스레드에서 행이 이미 빠졌으면 그 안내의 자리도 남긴다 — 지시를 더한 입력은 안내까지 상한 안이고, 못 더하면 종전 입력 그대로다.
        const text = "지".repeat(600);
        const rows = [turn(1, "user", "앞".repeat(1_000)), turn(2, "assistant", "답".repeat(400), { items: [{ ...steer, text }], itemsChars: 0, said: [text], foldItems: [{ seq: 0, item: { ...steer, text } }] }), turn(3, "user", "큰".repeat(199_000))];
        const seen = Array.from({ length: 60 }, (_, k) => 199_400 + k * 16).map((capChars) => {
          const r = H.historyForRequest({ allTurns: rows, watermark: 0, summary: "" }, { threadKey: `agent:regr-keeps-drop-${run}`, fixedChars: 0, capChars }) as { turns: Turn[]; summary: string };
          const said = r.turns.reduce((n, t) => n + (t.said ?? []).join("").length, 0);
          return { capChars, n: r.turns.length, said, note: r.summary, chars: said + r.summary.length + r.turns.reduce((n, t) => n + t.content.length, 0) };
        });
        out.push(assert("★파생 스레드에서 앞선 행이 빠졌을 때도 지시를 더한 입력은 안내까지 상한 안이다 — 못 더하면 종전 입력 그대로거나 안내만 더한다",
          seen.every((x) => x.n === 2 && (x.chars <= x.capChars || (x.said === 0 && x.note === H.droppedTurnsNote(1)))) && seen[0]!.said === 0 && seen.at(-1)!.said === 600
            && seen.some((x) => x.note === H.droppedTurnsNote(1, 1)), seen.filter((x) => x.chars > x.capChars)));
      }

      // ⑤ OpenAI 호환 — 도구 기록은 되살리지 않지만 추가 지시는 싣는다(들어갈 때도, 줄 때도).
      {
        const tk = `dashboard:regr-keeps-openai-${run}`;
        appendApiTurn({ channel: "http-bridge", threadKey: tk, claudeSessionId: `s-${tk}`, userContent: "정리해줘", assistantContent: "정리했습니다", items: [...call("o1", 4_000), steer] as never });
        const stored = H.storedThreadHistory({ channel: "http-bridge", threadKey: tk, provider: "openai", adapter: "openai", budget: { instructionsChars: 0, promptChars: 0 }, summarize: async () => "" });
        const texts = (capChars: number): string[] => O.openAiHistoryItems(H.historyForRequest(stored, { threadKey: tk, fixedChars: 0, capChars, bounded: true }).turns).map((i: { role: string; content: { text: string }[] }) => `${i.role}:${i.content[0]!.text}`);
        const start = trims.length;
        const whole = texts(200_000);
        const plain = trims.length === start;
        const from = trims.length;
        // 답을 줄여야 하는 자리에서도 지시는 전문이고 순서가 같다.
        const long = H.storedThreadHistory({ channel: "http-bridge", threadKey: tk, provider: "openai", adapter: "openai", budget: { instructionsChars: 0, promptChars: 0 }, summarize: async () => "" });
        long.allTurns[1].content = `긴답-머리${"답".repeat(9_000)}긴답-꼬리`;
        const tight = O.openAiHistoryItems(H.historyForRequest(long, { threadKey: tk, fixedChars: 0, capChars: 2_000, bounded: true }).turns).map((i: { role: string; content: { text: string }[] }) => `${i.role}:${i.content[0]!.text}`) as string[];
        out.push(assert("★OpenAI 호환도 작업 중 추가 지시를 그 답 앞에 싣는다(들어갈 때도 줄일 때도) — 도구 기록은 안 싣고 뺐다고 알리지도 않으며, 요약 계획이 보는 크기는 종전 그대로 0이다",
          plain && whole.join("|") === `user:정리해줘|user:${steer.text}|assistant:정리했습니다` && stored.allTurns[1].itemsChars === 0
            && tight.length === 3 && tight[0] === "user:정리해줘" && tight[1] === `user:${steer.text}` && /^assistant:긴답-머리.*긴답-꼬리$/s.test(tight[2]!) && marksIn(tight[2]!) === 1 && told(tk, from, { dropped: 0, clipped: 1 }),
          { whole, tight: tight.map((t) => t.slice(0, 60)), items: stored.allTurns[1].itemsChars, trims: trims.slice(from) }));
      }
      {
        // 따로 싣는 지시도 이력 상한 안이다 — 딱 맞는 자리에서는 줄임 0, 한 글자 모자라면 줄인다.
        const big = { ...steer, text: "지".repeat(3_000) };
        const rows = [turn(1, "user", "부탁"), turn(2, "assistant", "답".repeat(3_000), { items: [big], itemsChars: 0, said: [big.text], foldItems: [{ seq: 0, item: big }] })];
        const at = (capChars: number) => { const x = ask(`dashboard:regr-keeps-count-${capChars}-${run}`, rows, { capChars, bounded: true }); return { chars: x.turns.reduce((n, t) => n + t.content.length + (t.said ?? []).join("").length, x.summary.length), clipped: x.turns.some((t) => t.clipped === true) }; };
        const [exact, short, small] = [at(6_002), at(6_001), at(3_500)];
        out.push(assert("★따로 싣는 추가 지시도 이력 상한에 센다(줄였다는 안내 한 문장까지)", exact!.chars === 6_002 && !exact!.clipped && short!.chars <= 6_001 && short!.clipped && small!.chars <= 3_500, [exact, short, small]));
      }
      {
        // 받은 턴 → 저장 → 다음 턴 입력을 실제 어댑터로 잇는다.
        const child = path.join(path.dirname(fileURLToPath(import.meta.url)), "_openai-steering-child.ts");
        const r = await spawnWithin(90_000, "openai-steering", ["--import", "tsx", child], { stdio: ["ignore", "pipe", "pipe"], env: process.env });
        const line = r.out.trim().split("\n").filter((l) => l.startsWith("{")).pop();
        const c = (line === undefined ? {} : JSON.parse(line)) as { kept?: { stored: string[]; input: string[] }; retry?: { first: string; calls: number; stored: string[] }; failed?: { failed: boolean; left: number; next: string; stored: string[] } };
        out.push(assert("★★OpenAI 호환이 직접 받은 추가 지시 — 받은 자리(도구 결과 뒤)에 한 번씩 저장되고 다음 턴 입력에 사용자의 말로 순서대로 실린다",
          c.kept?.stored.join() === "user 지시A,호출 c1,결과 c1,user 지시B,user 지시C,호출 c2,결과 c2,user 지시D"
            && c.kept.input.slice(0, -1).join() === "user:정리해줘,user:지시A,user:지시B,user:지시C,user:지시D,assistant:정리했습니다" && c.kept.input.at(-1)!.endsWith("다음 부탁"), c.kept ?? r.err.slice(-600)));
        out.push(assert("★도구 없이 다시 물은 턴도, 실패해 되돌린 뒤 다음 턴이 받은 지시도 정확히 한 번 저장된다",
          c.retry?.first === "도구없이" && c.retry.calls === 2 && c.retry.stored.join() === "user 지시A" && c.failed?.failed === true && c.failed.left === 1 && c.failed.next === "했습니다" && c.failed.stored.join() === "user 지시A", [c.retry, c.failed]));
      }

      // ⑥ 외부 실행기 — 바이트로 재는 조립도 같은 규칙. 글과 추가 지시가 도구 기록보다 먼저다.
      {
        const said = (id: number) => ({ foldItems: [{ seq: 0, item: { type: "message", role: "user", text: `추가지시-${id}.` } }, ...call(`x${id}`, 1_000).map((item, k) => ({ seq: k + 1, item }))] });
        const rows = Array.from({ length: 16 }, (_, i) => turn(i + 1, i % 2 === 0 ? "user" : "assistant", `머리${i} ${"긴".repeat(8_000)} 꼬리${i}.`, i % 2 === 1 ? said(i) : {}));
        const built = assembleExecutorPrompt({ current: "q", summary: `요약머리${"요".repeat(20_000)}요약꼬리`, turns: rows as never, promptBytes: 90_000 })!;
        // 행이 많아 4분의 1을 나누면 행마다 600바이트도 안 되는 자리 — 최소 몫(1,500바이트)만큼은 앞·뒤가 실린다.
        const many = Array.from({ length: 40 }, (_, i) => turn(i + 1, i % 2 === 0 ? "user" : "assistant", `머리${i} ${"긴".repeat(8_000)} 꼬리${i}.`));
        const crowded = assembleExecutorPrompt({ current: "q", summary: "", turns: many as never, promptBytes: 90_000 })!;
        // 한 턴에 추가 지시가 여럿이고 자리가 좁아도 지시는 전문, 앞선 행은 앞·뒤가 실린다.
        const saidMany = assembleExecutorPrompt({ current: "q", summary: "", turns: many.slice(0, 12).map((t, i) => (i === 5 ? { ...t, foldItems: Array.from({ length: 12 }, (_, k) => ({ seq: k, item: { type: "message", role: "user", text: `지시${k}-${"글".repeat(300)}-끝${k}.` } })) } : t)) as never, promptBytes: 36_000 })!;
        const recent = assembleExecutorPrompt({ current: "q", summary: "", turns: rows.slice(-2) as never, promptBytes: 40_000 })!;
        out.push(assert("★외부 실행기도 16행(좁으면 40행)의 앞·뒤와 추가 지시를 모두 싣고 한계 안이며, 앞선 행을 줄였는지 가른다",
          built.droppedTurns === 0 && rows.every((_, i) => built.text.includes(`머리${i} `) && built.text.includes(`꼬리${i}.`)) && [1, 3, 5, 7, 9, 11, 13, 15].every((i) => built.text.includes(`추가지시-${i}.`))
            && built.text.includes("요약꼬리") && crowded.droppedTurns === 0 && many.every((_, i) => crowded.text.includes(`머리${i} ${"긴".repeat(200)}`)) && Buffer.byteLength(crowded.text) <= 90_000 && Buffer.byteLength(built.text) <= 90_000 && built.olderClipped === true && built.text.includes(`(앞선 대화 ${built.clippedTurns}개는 길이 때문에`) && saidMany.droppedTurns === 0 && Array.from({ length: 12 }, (_, k) => k).every((k) => saidMany.text.includes(`지시${k}-${"글".repeat(300)}-끝${k}.`)) && saidMany.text.includes("머리0 ") && Buffer.byteLength(saidMany.text) <= 36_000 && recent.clippedTurns > 0 && recent.olderClipped === false,
          { said: [saidMany.droppedTurns, Buffer.byteLength(saidMany.text)], dropped: built.droppedTurns, clipped: built.clippedTurns, bytes: Buffer.byteLength(built.text), recent: [recent.clippedTurns, recent.olderClipped] }));
      }

      out.push(assert("★줄임 알림은 그 요청에서 실제로 줄인 수와 같다 — 줄인 것이 있으면 정확히 하나, 없으면 0", miscounted.length === 0, miscounted.slice(0, 3)));

      // ⑦ 나누는 규칙의 성질 — 무작위 크기 2천 벌.
      {
        const { fillNewestFirst } = await import("../../core/llm-runtime/adapters/_history-room.js");
        let seed = 12_345;
        const rnd = (n: number): number => (seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648) % n;
        const wrong: unknown[] = [];
        for (let k = 0; k < 2_000; k++) {
          const wants = Array.from({ length: rnd(14) }, () => (rnd(3) === 0 ? rnd(200) : rnd(60_000)));
          const room = rnd(80_000) - 500;
          const got = wants.map(() => -1);
          const least = wants.map(() => 500 + (rnd(4) === 0 ? rnd(4_000) : 0));
          fillNewestFirst(wants, room, { floors: least, latest: Math.floor(room / 4) }, (i, max) => { const used = Math.min(wants[i]!, Math.floor(max)); if (used <= 0 && wants[i]! > 0) return undefined; got[i] = used; return used; });
          const n = wants.length;
          const used = got.reduce((a, g) => a + Math.max(0, g), 0);
          const total = wants.reduce((a, b) => a + b, 0);
          const floors = wants.reduce((a, w, i) => a + Math.min(w, least[i]!), 0);
          if (used > Math.max(0, room) || (total <= room && got.join() !== wants.join()) || (total > room && floors <= room && got.some((g, i) => g < Math.min(wants[i]!, least[i]!)))
            || (n >= 2 && room >= 1_000 && floors <= room / 4 && got[n - 2]! < Math.min(wants[n - 2]!, Math.floor(room / 4)))
            || got.some((g, i) => g >= 0 && got.slice(i).some((x) => x < 0))) wrong.push({ wants, room, got });
        }
        out.push(assert("★자리 나누기: 상한을 넘지 않고 · 다 들어가면 그대로 · 최소 몫의 합이 들어가면 모든 행이 그만큼, 바로 앞 문답은 4분의 1까지 받고 · 빠지면 오래된 쪽부터", wrong.length === 0, wrong.slice(0, 2)));
        const seen: number[] = [];
        fillNewestFirst([9_000, 9_000, 9_000], 10_000, { floors: [500, 500, 500], latest: 2_500 }, (i, max) => { seen[i] = max; return i === 2 ? 100 : max; });
        out.push(assert("도구 기록을 빼 작아진 행이 남긴 몫은 앞선 행이 쓴다", seen[1] === 10_000 - 100 - 2_500, seen));
      }
    } finally {
      console.warn = quiet;
      unwatch();
      H.setSummarizerPort(null);
    }
    return out;
  },
};
