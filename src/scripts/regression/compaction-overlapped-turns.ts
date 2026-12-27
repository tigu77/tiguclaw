/**
 * 회귀: **정리가 도는 동안 끝난 턴들의 후속 판단이 사라지지 않는다** (2026-12-26).
 *
 * 사고(개발돌쇠 12-26): 답한 뒤 정리가 5분 넘게 도는 동안 답이 3번 더 끝났다. 그 턴들은 «이미 돌고 있다» 는 이유로 자기 요약 설정만 버리고
 *  돌아갔고, 도는 정리는 시작할 때 읽은 이력만 접었다. 끝난 뒤 다시 볼 사람이 없어 미요약 원문이 다음 턴까지 쌓였다.
 * 요약 호출만 가짜(턴마다 이름표가 달렸다 — 누구의 설정으로 불렀는지 본다)고 판단·루프·잠금·저장은 전부 제품 코드다.
 */
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { assert, assertIsolated, type Assertion, type RegressionCheck } from "./_framework.js";

const CH = "http-bridge" as const;
const PER = 4_000;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export const check: RegressionCheck = {
  name: "compaction-overlapped-turns",
  guards:
    "정리 도중 끝난 턴의 후속 정리 판단이 사라지던 것(12-26, 겹친 답 3건) — 여러 턴은 한 건으로 · 필요 없으면 요약 0회 · 실패·쿨다운·취소 뒤 즉시 재시도 금지 · 대화를 비우거나 모델을 바꾼 뒤 옛 설정 금지",
  run: async (): Promise<Assertion[]> => {
    assertIsolated();
    const H = await import("../../core/llm-runtime/adapters/openai-codex-oauth-history.js");
    const { __summarizerCooldownPortForTest: realCooldown, __setAdapterForTest, runRegionA } = await import("../../core/llm-runtime/index.js");
    const { route } = await import("../../core/router.js");
    const { watchSessionModel } = await import("../../core/session-model-selection.js");
    const { initStore, setSessionModelOverride, setSessionModelProfile } = await import("../../store/sessions.js");
    const { appendTranscript, indexCodexTurn, loadThreadHistoryWithIds } = await import("../../store/memory.js");
    const { getThreadSummary, upsertThreadSummary } = await import("../../store/thread-summaries.js");
    const { resetThreadContext } = await import("../../store/thread-reset.js");
    initStore();
    const out: Assertion[] = [];
    // 모델 선택은 설정 파일이 정한다 — 프로필 셋을 두고, 바꾸는 검사 뒤엔 되돌린다.
    const settings = path.join(process.env.TIGUCLAW_HOME!, "settings.json");
    const before = existsSync(settings) ? readFileSync(settings, "utf8") : undefined;
    const models = (def = "main", main = ["codex:m1"]) =>
      writeFileSync(settings, JSON.stringify({ models: { default: def, profiles: { main: { pool: main }, other: { pool: ["codex:m2"] }, mixed: { pool: ["codex:m1", "anthropic:c1"] } } } }));
    models();
    let seq = 0;
    let ts = Date.now() - 100_000_000;
    const logs: string[] = [];
    const real = { log: console.log, warn: console.warn };
    console.log = (...a: unknown[]) => { logs.push(a.map(String).join(" ")); };
    console.warn = (...a: unknown[]) => { logs.push(a.map(String).join(" ")); };

    type Reply = "ok" | "short" | "long" | Error;
    /** 대화 하나와 그 요약기 — `who` 는 부른 턴의 이름표, `keys` 는 접은 기록 번호. */
    const talk = (budget: object = { bounded: true, capChars: 60_000 }) => {
      const tk = `dashboard:regr-overlap-${++seq}`;
      const sid = `regr-overlap-sid-${seq}`;
      indexCodexTurn({ channel: CH, threadKey: tk, claudeSessionId: sid });
      const calls: { who: string; keys: number[] }[] = [];
      let key = 0, inFlight = 0, maxInFlight = 0;
      let gate: { entered: () => void; open: Promise<void> } | undefined;
      let reply: (who: string, nth: number) => Reply = () => "ok";
      const summarize = (who: string) => async (text: string, target: number): Promise<string> => {
        calls.push({ who, keys: [...text.matchAll(/«(\d+)»/g)].map((m) => Number(m[1])) });
        const mine = reply(who, calls.length);
        maxInFlight = Math.max(maxInFlight, (inFlight += 1));
        try {
          const g = gate;
          if (g !== undefined) { gate = undefined; g.entered(); await g.open; }
          await sleep(0);
          if (mine instanceof Error) throw mine;
          return mine === "short" ? "짧다" : mine === "long" ? "길".repeat(200_000) : "요약".padEnd(Math.max(60, Math.min(target, 600)), "약");
        } finally { inFlight -= 1; }
      };
      let unchanged: (() => boolean) | undefined;
      const provider = `p-${tk}`;
      const t = {
        tk, calls, provider,
        add: (n: number, chars = PER): void => {
          for (let i = 0; i < n; i++) appendTranscript({ claudeSessionId: sid, role: key % 2 === 0 ? "user" : "assistant", content: `«${++key}»`.padEnd(chars, "가"), ts: (ts += 1_000) });
        },
        /** 턴 시작 — 라우터가 이때 모델 선택을 읽는다. */
        begin: (): void => { unchanged = watchSessionModel(CH, tk); },
        /** 요청 조립 — 이 턴의 설정이 적힌다. */
        assemble: (who: string, signal?: AbortSignal, capFor?: () => number) =>
          H.compactThreadHistory({ channel: CH, threadKey: tk, provider, adapter: "codex", signal, capFor, budget: { instructionsChars: 0, promptChars: 0, ...budget }, summarize: summarize(who) }),
        ask: (who: string, signal?: AbortSignal) => { t.begin(); return t.assemble(who, signal); },
        /** 턴 끝 — `by` 는 답한 모델의 쿨다운 키. */
        end: (by = provider) => H.compactHistoryAfterTurn(tk, { provider: by, modelUnchanged: unchanged }),
        /** 한 턴 — 요청하고, 기록 `n` 개가 쌓인 채 끝난다. */
        turn: async (who: string, n: number, chars?: number): Promise<{ job: Promise<void> | undefined }> => { await t.ask(who); t.add(n, chars); return { job: t.end() }; },
        /** 다음 요약 호출을 붙잡는다. */
        hold: () => {
          let entered: () => void = () => {}, release: () => void = () => {};
          const at = new Promise<void>((r) => (entered = r));
          gate = { entered, open: new Promise<void>((r) => (release = r)) };
          return { at: Promise.race([at.then(() => true), sleep(5_000).then(() => false)]), release: () => release() };
        },
        reply: (f: typeof reply) => { reply = f; },
        left: (): number[] => loadThreadHistoryWithIds(CH, tk, { after: getThreadSummary(tk)?.compactedThrough ?? 0 }).flatMap((r) => [...r.content.matchAll(/«(\d+)»/g)].map((m) => Number(m[1]))),
        by: (who: string) => calls.filter((c) => c.who === who).length,
        whos: () => [...new Set(calls.map((c) => c.who))].join(","),
        max: () => maxInFlight,
        rows: () => key,
        /** 후속 판단 로그 — 실제로 판단한 것과 하지 않은 것. */
        judged: () => logs.filter((l) => l.includes("후속 판단 — 최신 상태로") && l.endsWith(`threadKey=${tk}`)).length,
        skipped: () => logs.filter((l) => l.includes("후속 판단 — 안 함") && l.endsWith(`threadKey=${tk}`)).length,
      };
      return t;
    };
    type Talk = ReturnType<typeof talk>;
    /** 첫 턴이 크게 쌓고 끝나 정리가 돌기 시작한다 — 첫 요약 호출에서 멈춰 있다. */
    const running = async (t: Talk, n = 30) => {
      const g = t.hold();
      const { job } = await t.turn("t0", n);
      return { job, held: await g.at, release: g.release };
    };
    const HIGH = H.historyHighWaterChars({ instructionsChars: 0, promptChars: 0, bounded: true, capChars: 60_000 });
    const show = (t: Talk): object => ({ calls: t.calls, left: t.left(), judged: t.judged(), skipped: t.skipped(), max: t.max() });

    try {
      // ① 겹친 세 턴 — 하나로 합쳐 마지막 설정으로, 끝난 뒤 한 번. 도는 동안의 요청은 기다리지 않는다.
      {
        const t = talk();
        const a = await running(t);
        const during: string[] = [];
        for (const who of ["t1", "t2", "t3"]) {
          const before = t.calls.length;
          const got = await Promise.race([t.ask(who).then(() => "답"), sleep(2_000).then(() => "대기")]);
          t.add(10);
          during.push(`${got}/${t.calls.length - before}/${t.end() === undefined ? "합침" : "따로"}`);
        }
        a.release();
        await a.job;
        const all = t.calls.flatMap((c) => c.keys);
        const left = t.left();
        out.push(
          assert("★정리 도중 끝난 세 턴은 하나로 합쳐져, 끝난 뒤 마지막 턴의 설정으로 한 번 더 정리한다", a.held && t.whos() === "t0,t3" && t.judged() === 1 && t.skipped() === 0, show(t)),
          assert("★그 정리가 도는 동안 저장된 기록까지 정리 기준 아래로 내려간다", left.length > 0 && left.length * PER <= HIGH, { left, HIGH }),
          assert("이어진 정리까지 모든 기록이 정확히 한 번 들어가고 요약 호출이 겹치지 않는다",
            new Set(all).size === all.length && all.length + left.length === t.rows() && left.every((k) => !all.includes(k)) && t.max() === 1, { all, left, max: t.max() }),
          assert("★정리 도중의 요청은 요약도 잠금도 기다리지 않는다", during.every((d) => d === "답/0/합침"), during),
        );
      }
      // ② 추가 정리가 필요 없으면 판단만 하고 모델을 부르지 않는다.
      {
        const t = talk();
        const a = await running(t);
        for (const who of ["t1", "t2"]) await t.turn(who, 2, 50);
        a.release();
        await a.job;
        out.push(assert("★끝난 뒤 추가 정리가 필요 없으면 판단만 하고 요약 호출은 0회다", a.held && t.whos() === "t0" && t.judged() === 1, show(t)));
      }
      // ③ 겹친 턴이 없으면 지금과 같다 — 목표에 못 미친 채 끝나도 스스로 이어 가지 않는다(회차 상한 그대로).
      {
        const t = talk();
        const a = await running(t, 260);
        a.release();
        await a.job;
        const passes = t.calls.length;
        out.push(assert("★겹친 턴이 없으면 회차 상한에서 끝내고 스스로 다음을 예약하지 않는다", t.left().length * PER > HIGH && passes <= H.CODEX_COMPACT_MAX_PASSES * 3 + H.CODEX_SUMMARY_RECOMPACT_MAX_PASSES * 4 && t.judged() === 0, { passes, left: t.left().length, judged: t.judged() }));
      }
      // 겹치지 않은 첫 정리는 종전 그대로 — Codex 가 조립하고 실패해 Claude 가 답해도 한 번 정리한다(2026-10-15).
      {
        const t = talk();
        await t.ask("t0");
        t.add(30);
        await t.end("anthropic");
        out.push(assert("겹친 정리가 없으면 다른 모델이 답했어도 조립한 설정으로 한 번 정리한다", t.by("t0") > 0 && t.judged() === 0 && t.skipped() === 0, show(t)));
      }
      // ④ 이어서 정리하는 중에 또 턴이 끝나면 그것도 한 번 — 다시 돌게 하는 것은 새로 끝난 턴뿐이다.
      {
        const t = talk();
        const a = await running(t);
        await t.turn("t1", 20);
        // t1 의 첫 호출을 붙잡으려면 t0 의 남은 호출을 지나야 한다.
        let g: ReturnType<Talk["hold"]> | undefined;
        const seen = new Promise<void>((r) => t.reply((who) => { if (who === "t1" && g === undefined) { g = t.hold(); r(); } return "ok"; }));
        a.release();
        await Promise.race([seen, sleep(5_000)]);
        const inSecond = await (g?.at ?? Promise.resolve(false));
        await t.turn("t2", 20);
        g?.release();
        await a.job;
        const n = t.calls.length;
        await sleep(20);
        out.push(assert("★이어진 정리 도중 끝난 턴도 그다음 한 번으로 이어지고, 새 턴이 없으면 거기서 끝난다", inSecond && t.whos() === "t0,t1,t2" && t.judged() === 2 && t.calls.length === n && t.max() === 1, show(t)));
      }
      // ⑤ 실패·취소·쿨다운·재압축 실패로 끝나면 곧바로 이어 가지 않고, 다음 턴이 끝날 때 판단한다.
      const abort = Object.assign(new Error("This operation was aborted"), { name: "AbortError" });
      for (const [name, err] of [["실패", new Error("합성 503")], ["취소", abort]] as const) {
        const t = talk();
        t.reply((who) => (who === "t0" ? err : "ok"));
        const a = await running(t);
        await t.turn("t1", 20);
        a.release();
        await a.job;
        const right = { t1: t.by("t1"), skipped: t.skipped(), judged: t.judged() };
        const { job } = await t.turn("t2", 2);
        await job;
        out.push(assert(`★정리가 ${name}로 끝나면 모아 둔 턴으로 즉시 다시 부르지 않고, 다음 턴이 끝날 때 정리한다`, a.held && right.t1 === 0 && right.judged === 0 && right.skipped === 1 && t.by("t2") > 0, { right, whos: t.whos() }));
      }
      {
        const t = talk();
        let cooling = false;
        H.setSummarizerCooldownPort({ remainingMs: (k) => (cooling && k === `p-${t.tk}` ? 60_000 : 0), register: () => {} });
        try {
          const a = await running(t);
          await t.turn("t1", 20);
          cooling = true; // 첫 회차는 성공하고 둘째 회차 앞에서 쿨다운이 걸린다
          a.release();
          await a.job;
          out.push(assert("★정리 도중 쿨다운이 걸리면 이어 판단하지 않는다(쿨다운 안내도 한 번)", a.held && t.by("t0") === 1 && t.by("t1") === 0 && t.judged() === 0 && t.skipped() === 1, show(t)));
        } finally { H.setSummarizerCooldownPort(realCooldown); }
      }
      for (const [name, bad] of [["실패", new Error("합성 재압축 실패")], ["안 줄어듦", "long"]] as const) {
        const t = talk({ bounded: false });
        upsertThreadSummary({ threadKey: t.tk, summary: Array.from({ length: 20 }, () => "요".repeat(4_000)).join(H.SUMMARY_SECTION_SEP), compactedThrough: 1 });
        t.reply((who) => (who === "t0" ? bad : "ok"));
        const g = t.hold();
        const { job } = await t.turn("t0", 2, 50); // 접을 원문은 없고 누적 요약만 상한을 넘는다
        await g.at;
        await t.turn("t1", 2, 50);
        g.release();
        await job;
        out.push(assert(`★누적 요약 재압축이 못 끝나면(${name}) 곧바로 이어 부르지 않는다`, t.by("t0") === 1 && t.by("t1") === 0 && t.judged() === 0 && t.skipped() === 1, show(t)));
      }
      // 정리를 멈추는 나머지 출구 — 짧은 요약으로만 끝남 · 드라이버가 던짐 · 재압축 쿨다운 · 작은 창에서 재압축 결과를 못 씀.
      {
        const t = talk();
        t.reply((who) => (who === "t0" ? "short" : "ok"));
        const a = await running(t);
        await t.turn("t1", 20);
        a.release();
        await a.job;
        out.push(assert("★너무 짧은 요약만 받고 끝난 정리도 곧바로 이어 부르지 않는다", t.by("t0") > 0 && t.by("t1") === 0 && t.judged() === 0 && t.skipped() === 1, show(t)));
      }
      {
        const t = talk();
        await t.assemble("t0", undefined, () => { throw new Error("합성 상한 계산 실패"); });
        t.add(30);
        let job: Promise<void> | undefined;
        try { job = t.end(); } catch { job = undefined; } // 저장 직후 호출자에게 던지면 안 된다
        void t.ask("t1"); // 같은 박자 안에서 — 상한 계산은 잠금 전에 던져 정리가 곧 끝난다
        const joined = t.end() === undefined;
        await job;
        out.push(assert("★정리가 예외로 끝나도 데몬은 살고, 곧바로 이어 부르지 않는다", job !== undefined && joined && t.calls.length === 0 && t.judged() === 0 && t.skipped() === 1, { ...show(t), joined }));
      }
      const sections = (n: number, each: number): string => Array.from({ length: n }, () => "요".repeat(each)).join(H.SUMMARY_SECTION_SEP);
      {
        const t = talk({ bounded: false });
        let cooling = false;
        H.setSummarizerCooldownPort({ remainingMs: (k) => (cooling && k === t.provider ? 60_000 : 0), register: () => {} });
        try {
          upsertThreadSummary({ threadKey: t.tk, summary: sections(20, 4_000), compactedThrough: 1 });
          const manual = { free: (): void => {} };
          const lock = H.withThreadCompactionLock(t.tk, () => new Promise<void>((r) => (manual.free = r)));
          const { job } = await t.turn("t0", 2, 50);
          await t.turn("t1", 2, 50);
          cooling = true;
          await sleep(0);
          manual.free();
          await lock;
          await job;
          out.push(assert("★누적 요약 재압축이 쿨다운에 막혀도 곧바로 이어 판단하지 않는다", t.calls.length === 0 && t.judged() === 0 && t.skipped() === 1, show(t)));
        } finally { H.setSummarizerCooldownPort(realCooldown); }
      }
      {
        const t = talk({ bounded: true, capChars: 20_000 });
        upsertThreadSummary({ threadKey: t.tk, summary: sections(20, 4_000), compactedThrough: 1 });
        t.reply((who) => (who === "t0" ? "short" : "ok"));
        const g = t.hold();
        const { job } = await t.turn("t0", 2, 50);
        await g.at;
        await t.turn("t1", 2, 50);
        g.release();
        await job;
        out.push(assert("★작은 창에서 재압축 결과를 못 쓰고 끝나도 곧바로 이어 부르지 않는다", t.by("t0") > 0 && t.by("t1") === 0 && t.judged() === 0 && t.skipped() === 1, show(t)));
      }
      // ⑥ 너무 짧은 요약이 한 번 거절돼도 같은 정리가 성공으로 끝났으면 후속 판단은 살아 있다.
      {
        const t = talk();
        t.reply((_who, nth) => (nth === 1 ? "short" : "ok"));
        const a = await running(t);
        await t.turn("t1", 20);
        a.release();
        await a.job;
        out.push(assert("거절된 회차 뒤에 성공한 정리는 «실패로 끝남» 이 아니다 — 후속 판단이 이어진다", t.by("t0") > 1 && t.by("t1") > 0 && t.judged() === 1, show(t)));
      }
      // ⑦ /clear — 옛 설정을 버린다. 비운 뒤 끝난 새 턴은 정상으로 판단한다.
      {
        const t = talk();
        const a = await running(t);
        await t.turn("t1", 20);
        await sleep(2);
        resetThreadContext(CH, t.tk);
        a.release();
        await a.job;
        out.push(assert("★정리 도중 대화를 비우면 모아 둔 옛 설정을 쓰지 않고 지운 요약도 되살리지 않는다", a.held && t.by("t0") === 1 && t.by("t1") === 0 && t.judged() === 0 && t.skipped() === 1 && getThreadSummary(t.tk) === undefined, show(t)));
      }
      {
        const t = talk();
        const a = await running(t);
        await t.turn("t1", 4);
        const old = t.rows();
        resetThreadContext(CH, t.tk, (ts += 1_000));
        await t.turn("t2", 30);
        a.release();
        await a.job;
        const folded = t.calls.filter((c) => c.who === "t2").flatMap((c) => c.keys);
        out.push(assert("★비운 뒤 끝난 새 턴은 그 턴의 설정으로 새 대화만 정리한다", t.whos() === "t0,t2" && t.judged() === 1 && folded.length > 0 && folded.every((k) => k > old), show(t)));
      }
      {
        const t = talk();
        const a = await running(t);
        await t.ask("t1"); // 비우기 전에 조립한 요청이
        resetThreadContext(CH, t.tk, (ts += 1_000));
        t.add(30); // 비운 뒤에 끝났다
        t.end();
        a.release();
        await a.job;
        out.push(assert("비우기 전에 시작해 비운 뒤 끝난 턴의 설정도 쓰지 않는다", t.by("t1") === 0 && t.skipped() === 1, show(t)));
      }
      // ⑧ 모델 전환 — 직접 지정·프로필을 바꿨거나, 이력을 조립하지 않는 모델(Claude)이 답했으면 앞 모델의 설정으로 돌아가지 않는다.
      const switches: [string, (t: Talk) => Promise<void> | void][] = [
        ["모델을 직접 지정", (t) => setSessionModelOverride(CH, t.tk, "anthropic:claude-opus-5-6", "command")],
        ["대화 프로필을 바꿈", (t) => setSessionModelProfile(CH, t.tk, "other", "dashboard")],
        ["Claude 가 답함", (t) => { t.end(); }],
        ["취소된 요청이 끝남", async (t) => { const ac = new AbortController(); await t.ask("t9", ac.signal); ac.abort(); t.end(); }],
        ["앞 후보가 조립하고 실패해 Claude 가 답함", async (t) => { await t.ask("t9"); t.end("anthropic"); }],
        ["기본 프로필을 바꿈", () => models("other")],
        ["쓰던 프로필의 내용을 바꿈", () => models("main", ["codex:m3"])],
        ["턴 시작 뒤 조립 전에 모델을 바꿈", async (t) => { t.begin(); setSessionModelOverride(CH, t.tk, "anthropic:claude-opus-5-6", "command"); await t.assemble("t9"); t.end(); }],
      ];
      for (const [name, change] of switches) {
        const t = talk();
        const a = await running(t);
        await t.turn("t1", 20);
        await change(t);
        a.release();
        await a.job;
        models();
        out.push(assert(`★정리 도중 ${name} — 앞 모델의 설정으로 이어 정리하지 않는다`, a.held && t.by("t0") > 0 && t.whos() === "t0" && t.judged() === 0, show(t)));
      }
      {
        const t = talk();
        const a = await running(t);
        await t.turn("t1", 4);
        setSessionModelOverride(CH, t.tk, "codex:m9", "command");
        await t.turn("t2", 20);
        a.release();
        await a.job;
        out.push(assert("모델을 바꾼 뒤 끝난 턴은 새 모델의 설정으로 정리한다", t.whos() === "t0,t2" && t.judged() === 1, show(t)));
      }
      // ⑨ /compact 와 겹침 — 양보하고, 그 뒤에 최신 상태로 판단한다. 기다리는 사이 모델을 바꾸면 하지 않는다.
      for (const switched of [false, true]) {
        const t = talk();
        const a = await running(t);
        await t.turn("t1", 20);
        let free: () => void = () => {};
        const order: string[] = [];
        const manual = H.withThreadCompactionLock(t.tk, async () => { order.push(`m@${t.whos()}`); await new Promise<void>((r) => (free = r)); order.push(`m끝@${t.whos()}`); });
        a.release();
        await sleep(50);
        if (switched) setSessionModelOverride(CH, t.tk, "anthropic:claude-opus-5-6", "command");
        const settled = { v: false };
        const settling = H.settleThreadCompaction(t.tk).then(() => { settled.v = true; });
        await sleep(20);
        const early = settled.v;
        free();
        await manual;
        await settling;
        const atSettle = t.calls.length;
        await a.job;
        out.push(
          switched
            ? assert("★/compact 뒤에서 기다리는 사이 모델을 바꾸면 옛 설정으로 정리하지 않는다", order.length === 2 && t.by("t0") === 1 && t.by("t1") === 0 && t.skipped() === 1, { ...show(t), order })
            : assert("★/compact 가 줄을 서면 양보하고, 끝난 뒤에 모아 둔 한 건으로 판단한다 · 정리가 다 끝나기를 기다리는 쪽은 그것까지 기다린다",
                order.join("|") === "m@t0|m끝@t0" && t.by("t0") === 1 && t.by("t1") > 0 && t.max() === 1 && !early && atSettle === t.calls.length, { ...show(t), order, early, atSettle }),
        );
      }
      // 실제 `/compact` 가 실패하거나 도중에 멈추면 모아 둔 한 건도 곧바로 부르지 않는다. 줄 서다 취소한 것은 요약을 부르지 않았으니 실패가 아니다.
      for (const [name, port, dropped] of [
        ["요약 실패", async () => { throw new Error("합성 503"); }, true],
        ["짧은 요약", async () => "짧다", true],
        ["실행 중 취소", "abort", true],
        ["성공", async () => "수동 요약".padEnd(600, "약"), false],
        ["줄 서다 취소", "queued-abort", false],
      ] as [string, "abort" | "queued-abort" | (() => Promise<string>), boolean][]) {
        const t = talk();
        const ac = new AbortController();
        let manualCalls = 0;
        H.setSummarizerPort(async () => {
          manualCalls += 1;
          if (typeof port === "function") return port();
          ac.abort();
          throw abort;
        });
        try {
          const a = await running(t);
          await t.turn("t1", 20);
          const manual = H.compactThreadNow(CH, t.tk, "fake-model", "fake-token", undefined, undefined, ac.signal).catch(() => undefined);
          if (port === "queued-abort") ac.abort();
          a.release();
          await manual;
          await a.job;
          out.push(assert(`★/compact 가 ${name}(으)로 끝나면 모아 둔 한 건은 ${dropped ? "곧바로 부르지 않는다" : "최신 상태로 판단한다"}`,
            (manualCalls === 0) === (port === "queued-abort") &&
              (dropped ? t.by("t1") === 0 && t.skipped() === 1 && t.judged() === 0 : t.by("t1") > 0 && t.judged() === 1), { ...show(t), manualCalls }));
        } finally { H.setSummarizerPort(null); }
      }
      // `/compact` 뒤에서 기다리는 사이 더 새 턴이 끝나면 그 턴의 설정으로 한 번만.
      {
        const t = talk();
        const a = await running(t);
        await t.turn("t1", 10);
        let free: () => void = () => {};
        const manual = H.withThreadCompactionLock(t.tk, () => new Promise<void>((r) => (free = r)));
        a.release();
        await sleep(50);
        await t.turn("t2", 10);
        free();
        await manual;
        await a.job;
        out.push(assert("★/compact 뒤에서 기다리는 사이 턴이 또 끝나면 마지막 턴의 설정으로 한 번만 정리한다", t.by("t1") === 0 && t.by("t2") > 0 && t.judged() === 1 && t.max() === 1, show(t)));
      }
      // 그 사이 끝난 턴에 쓸 설정이 없어도(Claude 가 답함 · 취소됨) 앞 턴의 설정으로 돌아가지 않는다.
      for (const [name, last] of [
        ["Claude 가 답하면", async (t) => { t.begin(); t.end("anthropic"); }],
        ["앞 후보가 조립하고 실패해 Claude 가 답하면", async (t) => { await t.ask("t2"); t.end("anthropic"); }],
        ["취소된 요청이 끝나면", async (t) => { const ac = new AbortController(); await t.ask("t2", ac.signal); ac.abort(); t.end(); }],
      ] as [string, (t: Talk) => Promise<void>][]) {
        const t = talk();
        const a = await running(t);
        await t.turn("t1", 20);
        let free: () => void = () => {};
        const manual = H.withThreadCompactionLock(t.tk, () => new Promise<void>((r) => (free = r)));
        a.release();
        await sleep(50);
        await last(t);
        free();
        await manual;
        await a.job;
        out.push(assert(`★/compact 뒤에서 기다리는 사이 ${name} 앞 턴의 설정으로 정리하지 않는다`, a.held && t.whos() === "t0" && t.judged() === 0 && t.skipped() === 1, show(t)));
      }
      // 앞 회차가 실패한 뒤 다음 회차(접기 · 누적 요약 재압축) 도중 대화를 비워도 «실패» 가 남는다 — 비운 뒤 끝난 턴으로 곧바로 다시 부르지 않는다.
      for (const [name, first, recompact] of [["짧은 요약이 거절된 뒤 다음 접기", "short", false], ["접기가 실패한 뒤 재압축", new Error("합성 503"), true]] as [string, Reply, boolean][]) {
        const t = talk();
        if (recompact) upsertThreadSummary({ threadKey: t.tk, summary: sections(20, 4_000), compactedThrough: 1 });
        let g: ReturnType<Talk["hold"]> | undefined;
        const second = new Promise<void>((r) => t.reply((_who, nth) => { if (nth === 1) return first; if (g === undefined) { g = t.hold(); r(); } return "ok"; }));
        const { job } = await t.turn("t0", 30);
        await Promise.race([second, sleep(5_000)]);
        const held = await (g?.at ?? Promise.resolve(false));
        resetThreadContext(CH, t.tk, (ts += 1_000));
        await t.turn("t1", 30);
        g?.release();
        await job;
        out.push(assert(`★${name} 도중 대화를 비워도 실패가 우선한다 — 새 턴으로 곧바로 이어 부르지 않는다`, held && t.whos() === "t0" && t.judged() === 0 && t.skipped() === 1, show(t)));
      }
      // 실제 라우터·공통 경로로 — 가짜는 어댑터뿐이다. 답한 모델과 턴 시작 때의 모델 선택이 정리까지 닿는다.
      for (const [name, answeredBy, change, want, direct] of [
        ["Codex 가 답함", "codex-oauth", undefined, 1],
        ["Codex 가 조립하고 실패해 Claude 가 답함", "claude", undefined, 0],
        ["턴이 도는 중 기본 프로필을 바꿈", "codex-oauth", () => models("other"), 0],
        ["턴이 도는 중 이 대화의 모델을 직접 지정", "codex-oauth", (tk) => setSessionModelOverride(CH, tk, "codex:m9", "command"), 0],
        ["라우터 없이 도는 턴(파일 감시)이 끝남", "codex-oauth", undefined, 1, true],
        ["라우터 없이 도는 턴(파일 감시) 중 기본 프로필을 바꿈", "codex-oauth", () => models("other"), 0, true],
      ] as [string, string, ((tk: string) => void) | undefined, number, boolean?][]) {
        models("mixed");
        const t = talk();
        const asked: string[] = [];
        const undo = __setAdapterForTest(async (adapter, input) => {
          asked.push(adapter);
          if (adapter !== "claude") {
            change?.(t.tk);
            await H.compactThreadHistory({ channel: input.sessionChannel ?? input.channel!, threadKey: input.threadKey!, provider: input.provider ?? adapter, adapter: "codex", budget: { instructionsChars: 0, promptChars: 0, bounded: true, capChars: 60_000 },
              summarize: async (_text, target) => { t.calls.push({ who: "route", keys: [] }); return "요약".padEnd(Math.max(60, Math.min(target, 600)), "약"); } });
          }
          if (adapter !== answeredBy) throw new Error("합성 503 server_is_overloaded");
          return { text: "끝", model: "m", sessionId: `regr-overlap-sid-${seq}` } as never;
        });
        try {
          const a = await running(t);
          t.add(20);
          if (direct === true) await runRegionA({ channel: CH, threadKey: t.tk, text: "이어서", cwd: process.cwd() });
          else await route({ channel: "http-bridge", channelUserId: "u", threadKey: t.tk, text: "이어서", receivedAt: Date.now(), reply: async () => {} } as never, { session: { explicitSessionId: t.tk } } as never);
          a.release();
          await a.job;
          out.push(assert(`★실제 라우터·공통 경로: 정리 도중 ${name} — 후속 정리 ${want === 1 ? "한 번" : "없음"}`, asked.at(-1) === answeredBy && t.judged() === want && (t.by("route") > 0) === (want === 1), { asked, ...show(t) }));
        } finally { undo(); models(); }
      }
      // ⑩ 두 정리 사이의 빈틈 — 기다리는 쪽이 이어진 정리 전에 풀리지 않는다.
      {
        const t = talk();
        const a = await running(t);
        await t.turn("t1", 20);
        const settling = H.settleThreadCompaction(t.tk).then(() => t.calls.length);
        a.release();
        const at = await settling;
        await a.job;
        out.push(assert("★정리가 다 끝나기를 기다리면 이어진 정리까지 끝난 뒤에 풀린다", t.by("t1") > 0 && at === t.calls.length, { at, total: t.calls.length }));
      }
    } finally {
      if (before === undefined) rmSync(settings, { force: true }); else writeFileSync(settings, before);
      console.log = real.log;
      console.warn = real.warn;
      H.setSummarizerCooldownPort(realCooldown);
    }
    return out;
  },
};
