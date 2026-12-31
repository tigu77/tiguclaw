/**
 * 회귀: **시각 순서와 저장 번호 순서가 달라도 모든 기록이 정확히 한 번 요약된다** (2026-12-26).
 *
 * 사고(개발돌쇠 12-26): 이력은 시각순으로 읽는데 «여기까지 접었다» 는 접은 마지막 행의 번호로 적었다. 두 순서가 엇갈린 자리에서 끊기면
 *  - 번호가 작은 행이 뒤에 남아 요약에도 원문에도 없게 됐다(9회 중 2회차에서 5행).
 *  - 번호가 큰 행이 이미 접혔는데 경계 위에 남아 다음 회차에 또 들어갔다(다른 날 9회 중 1행 + 6행).
 * 요약 LLM 만 가짜고 계획·루프·저장·다음 회차 조회는 전부 제품 코드다. 운영 본문은 쓰지 않는다 — 번호와 시각의 어긋남만 본떴다.
 * ★행 수로 비교하지 않는다(누락과 중복이 상쇄된다). 회차마다 «처리한 번호» 와 «아직 남은 번호» 를 집합으로 맞춘다.
 */
import { assert, type Assertion, type RegressionCheck } from "./_framework.js";

const SRC = "../../core/llm-runtime/adapters/openai-codex-oauth-history.js";
const CH = "http-bridge" as const;
const T0 = 1_760_000_000_000;

export const check: RegressionCheck = {
  name: "compaction-covers-every-row",
  guards: "시각과 저장 번호가 엇갈린 대화에서 어떤 기록은 요약에도 원문에도 없고 어떤 기록은 두 번 요약되던 것(12-26, 5행 누락·7행 중복)",
  run: async (): Promise<Assertion[]> => {
    const H = await import(SRC);
    const { initStore } = await import("../../store/sessions.js");
    const { appendTranscript, indexCodexTurn, loadThreadHistoryWithIds } = await import("../../store/memory.js");
    const { getThreadSummary } = await import("../../store/thread-summaries.js");
    initStore();
    const out: Assertion[] = [];

    interface Row { key: number; role: "user" | "assistant"; chars: number }
    let seq = 0;
    /**
     * 대화 하나 — `timeline` 은 **시각순으로 적은 저장 순번**(1 = 가장 먼저 저장). 저장은 순번대로 한다.
     *  홀수 = 사용자, 짝수 = 비서. 본문 첫머리의 `«k»` 로 요약 입력에 어느 행이 들었는지 읽는다.
     */
    const seed = (kind: string, timeline: number[], chars: (k: number) => number): { tk: string; idOf: Map<number, number>; add: (r: Row, ts: number) => void } => {
      const tk = `${kind}:covers-${++seq}`;
      const sid = `covers-sid-${seq}`;
      indexCodexTurn({ channel: CH, threadKey: tk, claudeSessionId: sid });
      const idOf = new Map<number, number>();
      const add = (r: Row, ts: number): void => {
        idOf.set(r.key, appendTranscript({ claudeSessionId: sid, role: r.role, content: `«${r.key}»`.padEnd(r.chars, "가"), ts })!);
      };
      const at = new Map(timeline.map((k, i) => [k, T0 + i * 60_000]));
      for (let k = 1; k <= timeline.length; k++) add({ key: k, role: k % 2 === 1 ? "user" : "assistant", chars: chars(k) }, at.get(k)!);
      return { tk, idOf, add };
    };
    const keysIn = (text: string): number[] => [...text.matchAll(/«(\d+)»/g)].map((m) => Number(m[1]));
    const left = (tk: string): number[] =>
      loadThreadHistoryWithIds(CH, tk, { after: getThreadSummary(tk)?.compactedThrough ?? 0 }).flatMap((t) => keysIn(t.content));

    interface Audit { passes: number[][]; twice: number[]; overlap: number[]; lost: number[] }
    /** 회차마다 처리한 것과 남은 것을 맞춘다 — 요약기가 불릴 때(앞 회차 저장 뒤)와 다 끝난 뒤에 본다. */
    const auditor = (s: { tk: string; idOf: Map<number, number> }, during?: (pass: number) => void) => {
      const a: Audit = { passes: [], twice: [], overlap: [], lost: [] };
      const done = new Set<number>();
      let pending: number[] = [];
      const settle = (): void => {
        for (const k of pending) { if (done.has(k)) a.twice.push(k); done.add(k); }
        pending = [];
        const rest = left(s.tk);
        a.overlap.push(...rest.filter((k) => done.has(k)));
        const known = new Set([...done, ...rest]);
        a.lost.push(...[...s.idOf.keys()].filter((k) => !known.has(k)));
      };
      let lastMark: number | undefined;
      const summarize = async (text: string, target: number): Promise<string> => {
        const mark = getThreadSummary(s.tk)?.compactedThrough ?? 0;
        // 같은 경계에서 또 불렸으면 같은 회차의 다음 조각이다.
        if (mark !== lastMark) { settle(); a.passes.push([]); lastMark = mark; during?.(a.passes.length); }
        const got = keysIn(text);
        pending.push(...got);
        a.passes[a.passes.length - 1]!.push(...got);
        return "요약".padEnd(Math.max(60, target), "약");
      };
      const finish = (): Audit => { settle(); return { ...a, twice: [...new Set(a.twice)], overlap: [...new Set(a.overlap)], lost: [...new Set(a.lost)] }; };
      return { summarize, finish };
    };
    const run = async (s: { tk: string; idOf: Map<number, number> }, o: { adapter?: string; budget?: object; during?: (pass: number) => void } = {}) => {
      const a = auditor(s, o.during);
      const h = await H.compactThreadHistory({
        channel: CH, threadKey: s.tk, provider: "covers", adapter: o.adapter ?? "codex", postTurn: true,
        budget: { instructionsChars: 0, promptChars: 0, ...o.budget }, summarize: a.summarize,
      });
      return { ...a.finish(), h };
    };
    const clean = (a: Audit): boolean => a.twice.length === 0 && a.overlap.length === 0 && a.lost.length === 0;
    const show = (a: Audit): object => ({ passes: a.passes, twice: a.twice, overlap: a.overlap, lost: a.lost });
    const seqTo = (from: number, to: number): number[] => Array.from({ length: to - from + 1 }, (_, i) => from + i);
    const inOrder = (xs: number[], timeline: number[]): boolean => xs.every((k, i) => i === 0 || timeline.indexOf(xs[i - 1]!) < timeline.indexOf(k));

    // ── ① 실제 사고의 엇갈림 ─────────────────────────────────────────────────────
    // 한 회차에 같은 크기 10행이 들어가게 맞춘다 — 종전 코드가 사고와 같은 자리에서 끊긴다.
    const TEN = Math.floor(H.CODEX_HISTORY_COMPACT_MAX_FOLD_CHARS / 10) - 10;
    const shapes: { name: string; timeline: number[] }[] = [
      // 1회차 끝이 13 → 그 뒤 10·11·12, 2회차 끝이 25 → 그 뒤 19·21 (30630 뒤 30625·30627·30628, 31008 뒤 31003·31005 의 모양).
      { name: "누락 3행 + 2행", timeline: [...seqTo(1, 9), 13, 10, 11, 12, 14, 15, 16, 17, 18, 20, 22, 23, 24, 25, 19, 21, ...seqTo(26, 80)] },
      // 1회차 끝 «10, 5, 6, 7, 8, 9» → 10 재포함(31361 의 모양), 2회차 끝 «14…19, 13» → 6행 재포함(32401…32416, 32402 의 모양).
      { name: "중복 1행 + 6행", timeline: [1, 2, 3, 4, 10, 5, 6, 7, 8, 9, 11, 12, 14, 15, 16, 17, 18, 19, 13, ...seqTo(20, 80)] },
    ];
    for (const { name, timeline } of shapes) {
      const s = seed("dashboard", timeline, () => TEN);
      const a = await run(s);
      const low = H.lowWaterMark(H.historyTriggerChars(0));
      const kept = left(s.tk);
      out.push(
        assert(`★실제 사고 모양(${name}): 회차마다 처리한 기록과 남은 기록이 겹치지 않고 합치면 전부다`, a.passes.length >= 3 && clean(a), show(a)),
        assert(`${name}: 한 회차 안의 글은 대화 순서대로다`, a.passes.length > 0 && a.passes.every((p) => inOrder(p, timeline)), a.passes),
        assert(`${name}: 최근 대화는 저수위만큼 원문으로 남는다(덜 남기지도 더 남기지도 않는다)`,
          JSON.stringify(kept) === JSON.stringify(timeline.slice(-kept.length)) && kept.length * TEN <= low && (kept.length + 2) * TEN > low, { kept, low }),
      );
    }

    // ── ② 세 어댑터가 같은 드라이버를 쓴다 — 작은 창(외부 실행기)까지 ─────────────────────────
    for (const [adapter, budget] of [["openai", { bounded: true, capChars: 60_000 }], ["executor", { bounded: true, capChars: 54_000, ratio: 0.6 }]] as const) {
      for (const { name, timeline } of shapes) {
        const a = await run(seed("dashboard", timeline, () => TEN), { adapter, budget });
        out.push(assert(`${adapter}(작은 창) · ${name}: 빠짐·겹침 0`, a.passes.length >= 2 && clean(a), show(a)));
      }
    }

    // ── ③ 접는 도중 옛 시각의 기록이 늦게 저장된다 ─────────────────────────────────────
    {
      const s = seed("dashboard", seqTo(1, 80), () => TEN);
      let added = 0;
      const a = await run(s, {
        during: (pass) => {
          if (pass > 2) return;
          // 이미 접힌 구간의 시각으로 새 행이 들어온다(늦은 적재).
          s.add({ key: 900 + pass, role: "assistant", chars: 200 }, T0 + 60_000 * pass + 1);
          added += 1;
        },
      });
      out.push(assert("★접는 도중 옛 시각으로 늦게 저장된 기록이 사라지지 않는다", added === 2 && clean(a) && left(s.tk).includes(901) && left(s.tk).includes(902), { a: show(a), left: left(s.tk) }));
      // 대화가 더 쌓여 다시 접힐 때도 정확히 한 번 들어간다.
      const base = T0 + 60_000 * 200;
      for (let k = 1001; k <= 1060; k++) s.add({ key: k, role: k % 2 === 1 ? "user" : "assistant", chars: TEN }, base + k);
      const before = new Set(left(s.tk));
      const b = await run({ tk: s.tk, idOf: new Map([...s.idOf].filter(([k]) => before.has(k))) });
      out.push(assert("늦게 저장된 기록은 다음에 접힐 때 한 번만 들어간다", clean(b) && b.passes.flat().filter((k) => k === 901 || k === 902).length === 2, show(b)));
    }

    // ── ④ 한 회차 예산보다 큰 답 — 엇갈린 자리에서도 바로 앞 질문과 함께, 시각순으로 ─────────────────
    // 저장은 1·2·3(짧은 질문)·4(아주 긴 답)·5·6…, 시각은 5·6 이 3·4 보다 앞선다. 질문과 답의 시각까지 뒤집힌 것도 본다.
    for (const { name, pair, big } of [
      { name: "10만 자 답", pair: [3, 4], big: 100_000 },
      { name: "10만 자 답 · 질문보다 이른 시각", pair: [4, 3], big: 100_000 },
      { name: "조각 요약 용량도 넘는 답 · 질문보다 이른 시각", pair: [4, 3], big: H.CODEX_HISTORY_COMPACT_MAX_FOLD_CHARS * 5 },
    ]) {
      const s = seed("dashboard", [1, 2, 5, 6, ...pair, ...seqTo(7, 80)], (k) => (k <= 2 ? 19_980 : k === 3 ? 30 : k === 4 ? big : 2_000));
      const a = await run(s);
      out.push(assert(`★예산보다 큰 답(${name})은 바로 앞 질문과 한 회차에 시각순으로 접히고 빠짐·겹침 0`,
        clean(a) && JSON.stringify(a.passes.find((p) => p.includes(4))) === JSON.stringify(pair), show(a)));
    }

    // ── ⑤ 최근 대화의 번호가 가장 작을 때(옛 기록이 뒤늦게 한꺼번에 저장됨) ─────────────────────
    {
      // 저장 1…20 이 가장 최근 대화, 21…80 은 그보다 옛 대화인데 나중에 저장됐다.
      const timeline = [...seqTo(21, 80), ...seqTo(1, 20)];
      const s = seed("dashboard", timeline, () => TEN);
      const a = await run(s);
      out.push(assert("★옛 기록이 뒤늦게 저장돼도 정리가 멈추지 않고, 가장 최근 문답은 원문으로 남는다",
        a.passes.length >= 1 && clean(a) && left(s.tk).includes(19) && left(s.tk).includes(20), show(a)));
    }

    // ── ⑥ 안전하게 끊을 자리가 아예 없으면 — 요약을 부르지 않고, 되풀이하지도 않는다 ─────────────────
    //  행이 적고 무거운 대화(최근 행 상한 30 이하)도 본다 — 멈춘 이유가 로그에 남아야 한다.
    for (const { total, size } of [{ total: 80, size: TEN }, { total: 20, size: 12_000 }]) {
      const timeline = [...seqTo(2, total), 1]; // 가장 먼저 저장된 행이 가장 최근 시각이다.
      const s = seed("dashboard", timeline, () => size);
      const warned: string[] = [];
      const warn = console.warn;
      console.warn = (...xs: unknown[]): void => { warned.push(xs.map(String).join(" ")); };
      let a: Audit, b: Audit;
      try { a = await run(s); b = await run(s); } finally { console.warn = warn; }
      const h = H.storedThreadHistory({ channel: CH, threadKey: s.tk, provider: "covers", adapter: "codex", budget: { instructionsChars: 0, promptChars: 0 }, summarize: async () => "" });
      const sent = H.historyForRequest(h, { threadKey: s.tk, fixedChars: 0, capChars: 200_000 }) as { turns: { content: string; clipped?: true }[]; summary: string };
      const cut = sent.turns.filter((t) => t.clipped === true).length;
      const keys = sent.turns.flatMap((t) => keysIn(t.content));
      out.push(
        assert(`★끊을 자리가 없으면(${total}행) 요약 호출 0회 — 다시 돌려도 0회이고 기록은 그대로 남는다`, a.passes.length === 0 && b.passes.length === 0 && clean(a) && clean(b) && left(s.tk).length === total, { a: show(a), left: left(s.tk).length }),
        assert(`${total}행: 멈춘 이유를 수치와 함께 한 번씩 남긴다`, warned.filter((w) => w.includes("접을 자리가 없다") && w.includes(`미요약 ${total}턴`)).length === 2, warned),
        assert(`${total}행: 그때도 답은 모든 행의 앞·뒤로 바로 나가고 줄인 것을 알린다`, keys.at(-1) === 1 && keys.length === total && inOrder(keys, timeline) && cut > 0 && cut < total && sent.summary.includes(H.droppedTurnsNote(0, cut)), { sent: keys.length, cut, summary: sent.summary }),
      );
      s.add({ key: 1001, role: "user", chars: TEN }, T0 + 60_000 * 200);
      s.add({ key: 1002, role: "assistant", chars: TEN }, T0 + 60_000 * 201);
      const c = await run(s);
      out.push(assert(`${total}행: 다음 문답이 쌓이면 다시 정리된다`, c.passes.length >= 1 && clean(c), show(c)));
    }

    // ── ⑦ 수동 `/compact` 도 같은 경계를 쓴다 ─────────────────────────────────────
    for (const { name, timeline } of [...shapes, { name: "옛 기록이 뒤늦게 저장됨", timeline: [...seqTo(41, 80), ...seqTo(1, 40)] }]) {
      const s = seed("dashboard", timeline, () => TEN);
      const a = auditor(s);
      H.setSummarizerPort(a.summarize);
      const results: { ok: boolean }[] = [];
      try {
        for (let i = 0; i < 3; i++) results.push(await H.compactThreadNow(CH, s.tk, "fake-model", "fake-token", undefined));
      } finally {
        H.setSummarizerPort(null);
      }
      const r = a.finish();
      out.push(assert(`★수동 /compact 세 번 · ${name}: 빠짐·겹침 0, 최근 문답은 원문`, results.every((x) => x.ok) && r.passes.length === 3 && clean(r) && timeline.slice(-2).every((k) => left(s.tk).includes(k)), { results, ...show(r) }));
    }
    {
      // 남기는 양은 «최근» 30행의 크기로 센다 — 앞은 가볍고 뒤가 무거운 보통 대화에서 최근 30행이 그대로 남아야 한다.
      const s = seed("dashboard", seqTo(1, 60), (k) => (k <= 30 ? 100 : 1_000));
      H.setSummarizerPort(async () => "요약".padEnd(200, "약"));
      try { await H.compactThreadNow(CH, s.tk, "fake-model", "fake-token", undefined); } finally { H.setSummarizerPort(null); }
      out.push(assert("★수동 /compact 는 크기가 고르지 않아도 최근 30행을 원문으로 남긴다", JSON.stringify(left(s.tk)) === JSON.stringify(seqTo(31, 60)), left(s.tk)));
    }
    return out;
  },
};
