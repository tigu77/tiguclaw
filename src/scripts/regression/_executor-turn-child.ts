/** `executor-turn` 의 자식 — 등록 창구, 폴백·재실행 금지, 추가 지시, 취소·끄기, 기록, 사용량(설계 검증 1~4·6·7·9). */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import {
  builtinCalls, check, db, done, events, exec, logs, mock, registry, rt, run, serviceStops, setFake, sleep, until, use, wire, writeMockPlugin,
} from "./_executor-harness.js";
import type { ExecutorFailure, ExecutorResult } from "../../core/llm-runtime/executor-registry.js";
import { createSteeringChannel, UserCancelledError, type SteeringInput } from "../../core/steering.js";
import { translate } from "../../core/i18n.js";
import { TurnTimeoutError } from "../../core/llm-runtime/turn-timeout.js";
import { failureNoticeOf } from "../../core/llm-runtime/partial-failure.js";
import { getCooldownRow } from "../../store/cooldowns.js";
import { resumeAtOf } from "../../core/llm-runtime/resume-signal.js";
import { isAuthRejected, isRateLimited, isModelOverloaded } from "../../core/llm-runtime/rate-limit.js";

const EX = "regr-exec";
const oneUnknown = translate("srv.executor.steerUnknown", { n: 1 });
const both = [rt.parseModelSpecList("ex:m1,anthropic:fallback")];
const solo = [rt.parseModelSpecList("ex:m1")];
const pools = [rt.parseModelSpecList("ex:m1"), rt.parseModelSpecList("anthropic:base")];
const fail = (f: Partial<ExecutorFailure> & { reason: ExecutorFailure["reason"] }): ExecutorFailure => ({ ok: false, detail: "", ...f });
const sources = (): string => {
  const h = createHash("sha256");
  for (const f of ["core/llm-runtime/index.ts", "core/plugins/wire.ts", "core/llm-runtime/executor-registry.ts", "core/llm-runtime/adapters/plugin-executor.ts"]) {
    h.update(readFileSync(new URL(`../../${f}`, import.meta.url)));
  }
  return h.digest("hex");
};

// ── 1. 등록 창구 ──────────────────────────────────────────────────────────────
{
  const before = sources();
  const missing = await run({ text: "hi" }, { chain: solo });
  check("1 플러그인이 없으면 «꺼짐» 으로 거부한다(기본 모델로 조용히 안 간다)", missing.error?.name === "ExecutorUnavailableError" && builtinCalls.length === 0, { e: missing.error?.message, builtinCalls });
  check("1 접두사 없는 오타는 지금처럼 거부된다", rt.parseModelSpec("nope:m") === null, rt.parseModelSpec("nope:m"));

  writeMockPlugin("regr-undeclared", {});
  use("regr-undeclared", mock());
  const und = await wire("regr-undeclared");
  check("1 `needs.executor` 선언 없이는 등록하지 않는다", !registry.isExecutorRegistered("plugin:regr-undeclared") && und.skipped.some((s) => s.capability === "executor"), und.skipped);

  writeMockPlugin(EX);
  writeMockPlugin("regr-exec-2");
  const a = use(EX, mock({ send: async () => ({ ok: true, text: "첫째" }) }));
  const b = use("regr-exec-2", mock({ send: async () => ({ ok: true, text: "둘째" }) }));
  const stops = serviceStops.length;
  const w1 = await wire(EX, false);
  const blocked = await run({ text: "hi" }, { chain: solo });
  check("9 회귀 모드에서 주입하지 않은 실행기는 `open` 0회", a.opens.length === 0 && blocked.error !== undefined, { opens: a.opens.length, e: blocked.error?.message });
  await w1.dispose();
  const one = await wire(EX);
  const two = await wire("regr-exec-2");
  const r1 = await run({ text: "hi" }, { chain: solo });
  const r2 = await run({ text: "hi" }, { chain: [rt.parseModelSpecList("ex2:m2")] });
  check("1 두 실행기를 붙이면 각자 답한다", r1.out?.text === "첫째" && r2.out?.text === "둘째" && b.opens[0]?.model === "m2", { a: r1.out?.text ?? r1.error?.message, b: r2.out?.text ?? r2.error?.message });
  check("6 정상 턴은 `close` 1회", a.closes === 1 && b.closes === 1, { a: a.closes, b: b.closes });
  await two.dispose();
  const off = await run({ text: "hi" }, { chain: [rt.parseModelSpecList("ex2:m2")] });
  check("1 떼면 «꺼짐» 이고 다른 실행기는 그대로다", off.error?.name === "ExecutorUnavailableError" && registry.isExecutorRegistered("plugin:regr-exec"), off.error?.message);
  check("1 종료 목록도 붙이고 뗀 만큼만 바뀐다", serviceStops.length === stops + 1, serviceStops.map((s) => s.name));
  await one.dispose();
  await wire(EX);
  check("1 붙이고 떼는 동안 본체 파일 변경 0", sources() === before, "");
}

// ── 2. 실패 표 — `open` / `send` × 이유 ─────────────────────────────────────────
{
  const poison = "429 quota exceeded rate limit; 401 invalid x-api-key; model not found; overloaded";
  const future = Date.now() + 3_600_000;
  const cases: { n: string; f: ExecutorFailure; nextPool: boolean; cool: boolean }[] = [
    { n: "unavailable", f: fail({ reason: "unavailable", detail: poison, hint: "agy 를 업데이트하세요" }), nextPool: true, cool: false },
    { n: "auth", f: fail({ reason: "auth", detail: poison }), nextPool: true, cool: false },
    { n: "limit+시각", f: fail({ reason: "limit", detail: poison, resetAtMs: future }), nextPool: false, cool: true },
    { n: "limit 시각 없음", f: fail({ reason: "limit", detail: poison }), nextPool: false, cool: false },
    { n: "limit 지난 시각", f: fail({ reason: "limit", detail: poison, resetAtMs: Date.now() - 1000 }), nextPool: false, cool: false },
    { n: "failed", f: fail({ reason: "failed", detail: poison }), nextPool: false, cool: false },
  ];
  /** 쿨다운은 «남은 시간» 으로 다시 재서 몇 ms 어긋날 수 있다. */
  const near = (at: number | undefined): boolean => at !== undefined && Math.abs(at - future) < 2_000;
  for (const c of cases) {
    for (const phase of ["open", "send"] as const) {
      const go = async (chain: typeof solo) => {
        rt.clearCooldowns();
        builtinCalls.length = 0;
        const m = use(EX, mock(phase === "open" ? { open: async () => c.f } : { send: async () => c.f }));
        const r = await run({ text: "질문", threadKey: `dashboard:t2-${c.n}-${phase}` }, { chain });
        return { m, r, builtin: [...builtinCalls], cool: getCooldownRow("ex", Date.now())?.untilTs };
      };
      const same = await go(both);
      const wantFallback = phase === "open";
      check(`2 ${c.n}·${phase}: 같은 풀 다음 후보 ${wantFallback ? "1회" : "0회"}`,
        same.builtin.length === (wantFallback ? 1 : 0) && same.m.sends.length === (phase === "open" ? 0 : 1) && (wantFallback ? same.r.out?.text === "builtin" : same.r.error !== undefined),
        { builtin: same.builtin, sends: same.m.sends.length, e: same.r.error?.message, t: same.r.out?.text });
      const alone = await go(solo);
      check(`2 ${c.n}·${phase}: 쿨다운 ${c.cool ? "= 상대가 준 시각" : "없음"}`, c.cool ? near(alone.cool) && near(resumeAtOf(alone.r.error)) : alone.cool === undefined && resumeAtOf(alone.r.error) === undefined, { cool: alone.cool, resume: resumeAtOf(alone.r.error), future });
      const text = alone.r.error?.message ?? "";
      check(`2 ${c.n}·${phase}: 상대 원문이 오류에 안 실린다`, text !== "" && !/quota|x-api-key|not found|overloaded/i.test(text) && (c.cool || !(isRateLimited(text) || isAuthRejected(text) || isModelOverloaded(text))), text);
      const next = await go(pools);
      const wantPool = phase === "open" && c.nextPool;
      check(`2 ${c.n}·${phase}: 다음 풀 ${wantPool ? "1회 + 고지 + 지정 해제 신호" : "0회"}`,
        wantPool ? next.builtin.length === 1 && next.r.out?.modelOverrideRejected !== undefined && next.r.out.text !== "builtin" : next.builtin.length === 0 && next.r.error !== undefined,
        { builtin: next.builtin, text: next.r.out?.text, e: next.r.error?.message });
    }
  }
  rt.clearCooldowns();
  const hint = await (async () => { use(EX, mock({ open: async () => cases[0]!.f })); return run({ text: "q" }, { chain: solo }); })();
  check("2 해결 방법(hint)이 오류 문장에 보인다", hint.error?.message.includes("agy 를 업데이트하세요") === true, hint.error?.message);
  const threw = use(EX, mock({ send: async () => { throw new Error("socket hang up 429"); } }));
  const rt1 = await run({ text: "q" }, { chain: both });
  check("3 `send` 가 던져도 전체 시도 1회 · 다른 후보 0회", threw.sends.length === 1 && threw.opens.length === 1 && rt1.error !== undefined && !/429/.test(rt1.error.message), { s: threw.sends.length, e: rt1.error?.message });
  const back = exec.setExecutorTimersForTest({ openMs: 60, graceMs: 60 });
  builtinCalls.length = 0;
  const slow = use(EX, mock({ open: async (o) => { await new Promise((r) => o.signal.addEventListener("abort", r, { once: true })); return fail({ reason: "failed" }); } }));
  const t = await run({ text: "q" }, { chain: both });
  check("2 `open` 시한 초과 → 같은 풀 다음 후보", t.out?.text === "builtin" && slow.sends.length === 0, { t: t.out?.text, e: t.error?.message });
  const t2 = await run({ text: "q" }, { chain: pools });
  check("2 `open` 시한 초과는 다음 풀로 안 간다", t2.error !== undefined && builtinCalls.length === 1, { e: t2.error?.message, builtinCalls });
  back();
}

// ── 3. 추가 지시 ──────────────────────────────────────────────────────────────
const steerMsg = (text: string): SteeringInput => ({ text, raw: text, ts: Date.now() });
{
  const scenario = async (o: {
    steer?: Parameters<typeof mock>[0] extends infer T ? NonNullable<T extends { steer?: infer S } ? S : never> : never;
    msgs: string[]; send?: (m: { steers: unknown[] }) => Promise<ExecutorResult>; limits?: { promptBytes: number; systemBytes: number };
  }) => {
    const ch = createSteeringChannel();
    const m = use(EX, mock({
      ...(o.steer !== undefined ? { steer: o.steer } : {}),
      ...(o.limits !== undefined ? { limits: o.limits } : {}),
      send: async (_p, _o, seen) => {
        for (const t of o.msgs) ch.push(steerMsg(t));
        return o.send !== undefined ? o.send(seen) : (await until(() => seen.steers.length > 0, 400), await sleep(40), { ok: true, text: "답" });
      },
    }));
    const r = await run({ text: "원 요청", steering: ch, threadKey: "dashboard:t3" }, { chain: solo });
    ch.close();
    return { m, r, left: ch.drain().map((s) => s.text) };
  };
  const ok = await scenario({ steer: async () => "sent", msgs: ["하나", "둘"], send: async (s) => (await until(() => s.steers.length === 2), { ok: true, text: "답" }) });
  check("3 정상 지시는 한 건씩 넘어가고 되살리지 않는다", ok.m.steers.length === 2 && ok.left.length === 0 && ok.m.steers[0]!.text.startsWith("추가 지시:") && ok.r.out?.text === "답", { n: ok.m.steers.length, left: ok.left, t: ok.r.out?.text });
  const none = await scenario({ msgs: ["하나"] });
  check("3 `steer` 가 없으면 꺼내지 않아 새 턴으로 정확히 1회", none.left.join() === "하나", none.left);
  const bad = await scenario({ steer: async () => { throw new Error("pipe closed"); }, msgs: ["하나", "둘"] });
  check("3 첫 건 실패: 되살리기 0회 + 안내, 둘째만 새 턴으로 1회", bad.m.steers.length === 1 && bad.left.join() === "둘" && bad.r.out?.text.includes(oneUnknown) === true, { steers: bad.m.steers.length, left: bad.left, t: bad.r.out?.text });
  const ended = await scenario({ steer: async () => "ended", msgs: ["하나"] });
  check("3 `ended` 는 넘기지 않은 것이라 새 턴으로 1회 · 안내 없음", ended.left.join() === "하나" && ended.r.out?.text === "답", { left: ended.left, t: ended.r.out?.text });
  const late = await scenario({ steer: async () => { await sleep(120); return "ended"; }, msgs: ["하나"], send: async (s) => (await until(() => s.steers.length === 1), { ok: true, text: "답" }) });
  check("3 늦은 `ended` 도 새 턴으로 1회", late.left.join() === "하나" && late.r.out?.text === "답", { left: late.left, t: late.r.out?.text });
  const back = exec.setExecutorTimersForTest({ steerMs: 40 });
  const stuck = await scenario({ steer: async () => { await sleep(200); return "sent"; }, msgs: ["하나"], send: async (s) => (await until(() => s.steers.length === 1), { ok: true, text: "답" }) });
  back();
  check("3 `steer` 가 끝나기 전에 턴이 성공하면 안내가 나간다", stuck.r.out?.text.includes(oneUnknown) === true && stuck.left.length === 0, { t: stuck.r.out?.text, left: stuck.left });
  const big = "가".repeat(70_000);
  const huge = await scenario({ steer: async () => "sent", msgs: ["짧은 것", big, "뒤이은 것"] });
  check("3 큰 지시만 되돌아가고 더 꺼내지 않는다 · 앞의 것에 안내 없음", huge.m.steers.length === 1 && huge.left.length === 2 && huge.left[0] === big && huge.r.out?.text === "답", { n: huge.m.steers.length, left: huge.left.map((x) => x.length), t: huge.r.out?.text });
  const m = use(EX, mock());
  const reject = await run({ text: `${big}\n\n뒤이은 것` }, { chain: solo });
  check("3·11 너무 긴 요청은 `open` 0회 · 함께 빠진 지시를 밝힌다", m.opens.length === 0 && reject.error?.message === translate("srv.executor.tooLong", { name: "ex" }) && /follow-up/.test(translate("srv.executor.tooLong", { name: "ex" }, "en")), reject.error?.message);
  const slash = await scenario({ steer: async () => "sent", msgs: ["/quit"] });
  check("3 `/` 로 시작하는 글이 상대 명령이 되지 않는다", !slash.m.steers[0]!.text.startsWith("/") && !slash.m.sends[0]!.text.startsWith("/"), slash.m.steers[0]?.text);
  const dead = await scenario({ steer: async () => "sent", msgs: ["하나"], send: async (s) => (await until(() => s.steers.length === 1), await sleep(20), { ok: false, reason: "failed", detail: "x" }) });
  check("3 턴이 실패하면 넘긴 지시도 미상이라고 알리고 되살리지 않는다", dead.left.length === 0 && failureNoticeOf(dead.r.error)?.includes(oneUnknown) === true, { left: dead.left, n: failureNoticeOf(dead.r.error) });
  // 미리 쌓여 있던 지시도 원래 요청 뒤에 부른다.
  {
    const ch = createSteeringChannel();
    ch.push({ ...steerMsg("미리"), attachments: [{ kind: "image", mimeType: "image/png", path: "/tmp/s.png", filename: "s.png", bytes: 10 }] });
    const order: string[] = [];
    const m = use(EX, mock({ steer: async () => { order.push("steer"); return "sent"; }, send: async (_p, _o, seen) => { order.push("send"); await until(() => seen.steers.length > 0, 1_000); return { ok: true, text: "답" }; } }));
    await run({ text: "q", steering: ch }, { chain: solo });
    ch.close();
    check("3 미리 쌓인 지시도 원래 요청 뒤에 부른다", order.join() === "send,steer", order);
    check("3 추가 지시의 이미지도 원본으로 넘긴다", m.steers[0]?.images?.[0]?.path === "/tmp/s.png", m.steers[0]);
  }
  const hinted = await scenario({ steer: async () => "sent", msgs: ["하나"], send: async (s) => (await until(() => s.steers.length === 1), await sleep(20), { ok: false, reason: "auth", detail: "x", hint: "다시 로그인하세요" }) });
  check("3 해결 방법과 추가 지시 안내가 둘 다 남는다", failureNoticeOf(hinted.r.error)?.includes("다시 로그인하세요") === true && failureNoticeOf(hinted.r.error)?.includes(oneUnknown) === true, failureNoticeOf(hinted.r.error));
  // `send` 가 끝난 직후 온 지시
  const ch = createSteeringChannel();
  use(EX, mock({ steer: async () => "sent", close: async () => { ch.push(steerMsg("직후")); await sleep(30); } }));
  await run({ text: "q", steering: ch }, { chain: solo });
  ch.close();
  check("3 `send` 가 끝난 직후 온 지시는 새 턴으로 1회", ch.drain().map((s) => s.text).join() === "직후", "");
}

// ── 4. 중단된 턴의 기록 ─────────────────────────────────────────────────────────
{
  const rows = async (like: string): Promise<{ role: string; content: string }[]> => {
    const d = await db();
    const r = d.prepare("SELECT role, content FROM transcripts WHERE content LIKE ? ORDER BY id").all(`%${like}%`) as { role: string; content: string }[];
    d.close();
    return r;
  };
  use(EX, mock({ send: async () => fail({ reason: "failed" }) }));
  await run({ text: "기록-실패", threadKey: "dashboard:t4a" }, { chain: solo });
  const a = await rows("기록-실패");
  const note = (await rows("already been handed")).at(-1)?.content ?? "";
  check("4 넘긴 뒤 실패는 남기고 «시작된 도구» 를 지어내지 않는다", a.length === 1 && note.includes("whether it was carried out is unknown") && !/had started running/.test(note), { a, note });
  const abortWith = async (text: string, reason: Error): Promise<Error | undefined> => {
    const ac = new AbortController();
    use(EX, mock({ send: (_p, o) => new Promise((r) => { o.signal.addEventListener("abort", () => r(fail({ reason: "failed" })), { once: true }); setTimeout(() => ac.abort(reason), 20); }) }));
    return (await run({ text, threadKey: "dashboard:t4b", abortSignal: ac.signal }, { chain: solo })).error;
  };
  const ext = new Error("manager deadline");
  const e1 = await abortWith("기록-외부중단", ext);
  check("4 외부 중단은 남기고 사유를 바꾸지 않는다", (await rows("기록-외부중단")).length === 1 && e1 === ext, { e: e1?.message });
  const late = new TurnTimeoutError(10);
  const e3 = await abortWith("기록-시한", late);
  check("4 턴 시한이 끊어도 남기고 사유를 바꾸지 않는다", (await rows("기록-시한")).length === 1 && e3 === late, { e: e3?.message });
  const stop = new UserCancelledError();
  const e2 = await abortWith("기록-사용자중지", stop);
  check("4 사용자 중지는 남기지 않는다", (await rows("기록-사용자중지")).length === 0 && e2 === stop, { e: e2?.name });
  use(EX, mock({ open: async () => fail({ reason: "failed" }) }));
  await run({ text: "기록-넘기기전", threadKey: "dashboard:t4c" }, { chain: solo });
  check("4 넘기기 전 실패는 남기지 않는다", (await rows("기록-넘기기전")).length === 0, "");
  use(EX, mock({ send: async () => ({ ok: true, text: "" }) }));
  await run({ text: "기록-빈종료", threadKey: "dashboard:t4d" }, { chain: solo });
  check("4 빈 종료는 저장하지 않는다", (await rows("기록-빈종료")).length === 0, "");
  use(EX, mock({ send: async (_p, o) => { o.io.report({ type: "text", delta: "중간 글" }); o.io.report({ type: "tool", id: "1", name: "Read", phase: "start", input: { file_path: "/x" } }); o.io.report({ type: "tool", id: "1", name: "Read", phase: "end", ok: true, output: "내용" }); o.io.report({ type: "text", delta: "마지막 " }); o.io.report({ type: "text", delta: "답" }); return { ok: true, text: "무시" }; } }));
  events.length = 0;
  const fin = await run({ text: "기록-정상", threadKey: "dashboard:t4e" }, { chain: solo });
  const act = events.filter((e) => e.type === "llm.activity");
  const shown = act.find((e) => e.payload.label === "Read" && e.payload.phase !== "end")?.payload.input as { text?: string } | undefined;
  check("4 도구 입력이 시작 활동에 실린다", shown?.text === "file_path: /x", shown);
  check("4 최종 답은 마지막 도구 뒤의 글이고 중간 글·도구는 활동으로 나간다", fin.out?.text === "마지막 답" && act.some((e) => e.payload.kind === "text" && e.payload.text === "중간 글") && act.filter((e) => e.payload.label === "Read").length === 2, { t: fin.out?.text, act: act.map((e) => [e.payload.kind, e.payload.label, e.payload.phase]) });
}

// ── 6. 취소·끄기·종료 ──────────────────────────────────────────────────────────
{
  const back = exec.setExecutorTimersForTest({ graceMs: 80 });
  // `open` 도중 취소 — 늦게 온 세션
  {
    const ac = new AbortController();
    const stop = new UserCancelledError();
    const m = use(EX, mock({ open: async () => { ac.abort(stop); await sleep(200); } }));
    logs.length = 0;
    const r = await run({ text: "q", abortSignal: ac.signal }, { chain: both });
    const said = logs.some((l) => l.includes("종료 미확인"));
    await until(() => m.closes > 0, 1_000);
    await sleep(20);
    check("6 `open` 도중 취소: 늦게 온 세션은 `send` 0회·`close` 1회 · 상한을 넘으면 «종료 미확인»", r.error === stop && m.sends.length === 0 && m.closes === 1 && said, { e: r.error?.name, sends: m.sends.length, closes: m.closes, said });
  }
  // `send` 도중 끄기
  for (const phase of ["open", "send"] as const) {
    const w = { current: undefined as Promise<void> | undefined };
    const hang = (o: { signal: AbortSignal }): Promise<ExecutorResult> => new Promise((r) => {
      o.signal.addEventListener("abort", () => r({ ok: true, text: "끊긴 뒤 답", usage: { inputTokens: 5, outputTokens: 2 } }), { once: true });
      w.current = off();
    });
    const { dispose } = { dispose: registry.getExecutor("plugin:regr-exec") };
    void dispose;
    const off = async (): Promise<void> => { const s = serviceStops.find((x) => x.name.startsWith(EX))!; serviceStops.splice(serviceStops.indexOf(s), 1); await s.stop(); };
    const m = use(EX, mock(phase === "open" ? { open: async (o) => { const r = await hang(o); return r.ok ? undefined : r; } } : { send: (_p, o) => hang(o) }));
    builtinCalls.length = 0;
    const r = await run({ text: `끄기-${phase}`, threadKey: "dashboard:t6" }, { chain: both });
    await w.current;
    check(`6 ${phase} 도중 플러그인 끄기: 세션을 닫고 ${phase === "open" ? "다음 후보로" : "실패로 끝낸다"}`,
      m.closes === 1 && !registry.isExecutorRegistered("plugin:regr-exec") && (phase === "open" ? r.out?.text === "builtin" && m.sends.length === 0 : r.error !== undefined && builtinCalls.length === 0),
      { closes: m.closes, t: r.out?.text, e: r.error?.message });
    if (phase === "send") {
      const d = await db();
      const kept = d.prepare("SELECT COUNT(*) AS n FROM transcripts WHERE content = '끄기-send'").get() as { n: number };
      d.close();
      check("4 넘긴 뒤 플러그인이 꺼져도 요청은 기록에 남는다", kept.n === 1, kept);
    }
    await wire(EX);
  }
  back();
}

// ── 7. 사용량 ─────────────────────────────────────────────────────────────────
{
  const W = await import("../../core/worker-jobs.js");
  const job = async (label: string, send: Parameters<typeof mock>[0] extends infer T ? NonNullable<T extends { send?: infer S } ? S : never> : never, abort?: AbortController) => {
    const id = W.registerJob({ label, task: "x", threadKey: "dashboard:t7", channel: "dashboard", channelUserId: "u" });
    use(EX, mock({ send }));
    events.length = 0;
    const r = await run({ text: "q", threadKey: `worker:${id}`, workerDepth: 1, ...(abort !== undefined ? { abortSignal: abort.signal } : {}) }, { chain: solo });
    await sleep(20);
    const j = W.getJobForRead(id)!;
    return { r, u: W.getJob(id)?.usage, info: W.formatRunInfo(j).split("\n").find((l) => l.includes("사용량")) ?? "", done: events.find((e) => e.type === "llm.turn_done")?.payload };
  };
  const full = { inputTokens: 100, outputTokens: 20, cachedTokens: 60 };
  const a = await job("both", async () => ({ ok: true, text: "t", usage: full }));
  check("7 둘 다 받으면 토큰 한 번 · 호출 수는 미확인", a.u?.inputTokens === 100 && a.u.outputTokens === 20 && a.u.requests === 0 && a.u.requestsUnknownTurns === 1 && a.info.includes("수 미확인") && !a.info.includes("관측 없음"), { u: a.u, info: a.info });
  check("7 실제 모델을 모르면 요청 모델을 실제값으로 적지 않는다", a.done !== undefined && a.done.model === undefined && a.r.out?.modelUnknown === true, a.done);
  for (const [n, u] of [["한쪽만", { inputTokens: 5 }], ["없음", undefined]] as const) {
    const x = await job(n, async () => ({ ok: true, text: "t", ...(u !== undefined ? { usage: u as never } : {}) }));
    check(`7 ${n} → 미보고(0 이 아니다)`, x.u?.unreportedTurns === 1 && x.u.inputTokens === 0 && x.info.includes("미보고") && x.r.out?.usage === undefined, { u: x.u, info: x.info });
  }
  const f = await job("failed", async () => ({ ok: false, reason: "failed", detail: "x", usage: full }));
  check("7 받은 뒤 실패: 토큰 한 번 · 호출 수 안 늚 · «관측 없음» 아님", f.u?.inputTokens === 100 && f.u.requests === 0 && f.u.requestsUnknownTurns === 1 && !f.info.includes("관측 없음") && !f.info.includes("호출 0회"), { u: f.u, info: f.info });
  const ac = new AbortController();
  const c = await job("cancelled", (_p, o) => new Promise((r) => { o.signal.addEventListener("abort", () => r({ ok: true, text: "늦은 end_turn", usage: full }), { once: true }); setTimeout(() => ac.abort(new UserCancelledError()), 10); }), ac);
  check("7 받은 뒤 취소: 토큰 한 번 · 완료로 적지 않는다", c.r.error !== undefined && c.u?.inputTokens === 100 && c.u.requests === 0 && c.u.requestsUnknownTurns === 1 && c.done === undefined, { u: c.u, info: c.info, e: c.r.error?.name });
  setFake(async (_a, i) => ({ text: "b", model: i.model ?? "", sessionId: "s", usage: { inputTokens: 7, outputTokens: 3 } }));
  const id = W.registerJob({ label: "builtin", task: "x", threadKey: "dashboard:t7", channel: "dashboard", channelUserId: "u" });
  await run({ text: "q", threadKey: `worker:${id}`, workerDepth: 1 }, { chain: [rt.parseModelSpecList("anthropic:base")] });
  await sleep(20);
  check("7 내장 실행기의 계산은 그대로(1건)", W.getJob(id)?.usage?.requests === 1 && W.getJob(id)?.usage?.requestsUnknownTurns === undefined, W.getJob(id)?.usage);
}

// ── 7. 모델·강도 표시 (2026-12-23) — 상대가 확인해 준 값이 시작·진행·완료·잡에 같은 값으로 실린다 ─────────────
{
  const W = await import("../../core/worker-jobs.js");
  type Shown = { model?: unknown; reasoning?: unknown };
  const pick = (p: Record<string, unknown>): Shown => ({ model: p.model, reasoning: p.reasoning });
  const of = (type: string): Shown[] => events.filter((e) => e.type === type).map((e) => pick(e.payload));
  const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);
  const go = async (o: Parameters<typeof mock>[0], chain: Parameters<typeof run>[1] = { chain: solo }, chat = false, abortSignal?: AbortSignal) => {
    const id = W.registerJob({ label: "m", task: "x", threadKey: "dashboard:t7m", channel: "dashboard", channelUserId: "u" });
    use(EX, mock(o));
    events.length = 0;
    const r = await run({ text: "q", ...(chat ? { threadKey: "dashboard:t7m" } : { threadKey: `worker:${id}`, workerDepth: 1 }), ...(abortSignal !== undefined ? { abortSignal } : {}) }, chain);
    await sleep(30);
    return { r, meta: of("llm.turn_meta"), act: of("llm.activity"), delta: of("llm.delta"), done: of("llm.turn_done"), job: W.getJob(id)?.effort };
  };
  const talk = async (_p: unknown, o: { io: { report: (e: never) => void } }): Promise<ExecutorResult> => {
    for (const e of [{ type: "text", delta: "먼저" }, { type: "tool", id: "1", name: "Read", phase: "start", input: {} }, { type: "tool", id: "1", name: "Read", phase: "end", ok: true, output: "x" }, { type: "text", delta: "답" }]) o.io.report(e as never);
    return { ok: true, text: "먼저답" };
  };
  const want = { model: "real-1", reasoning: "high" };
  const a = await go({ applied: () => want, send: talk });
  check("7 확인된 모델·강도: 시작 알림(여는 동안은 요청값)·완료·결과·잡", same(a.meta, [{ model: "m1", reasoning: "default" }, want]) && same(a.done, [want]) && a.r.out?.model === "real-1" && a.r.out.reasoning === "high" && a.r.out.modelUnknown === undefined && a.job?.model === "real-1" && a.job.reasoning === "high", a);
  const c = await go({ applied: () => want, send: talk }, undefined, true);
  check("7 확인된 모델이 도구·글 활동과 스트리밍 조각마다 실린다", a.act.length === 2 && c.act.length >= 4 && c.delta.length >= 1 && [...a.act, ...c.act, ...c.delta].every((x) => x.model === "real-1"), { a: a.act, act: c.act, delta: c.delta });
  const plain = await go({ applied: () => want, send: async (_p, o) => { o.io.report({ type: "text", delta: "답" }); return { ok: true, text: "답" }; } }, undefined, true);
  check("7 도구 없는 답도 같다", plain.act.length === 1 && plain.act[0]!.model === "real-1" && same(plain.done, [want]), plain);

  const none = await go({ send: talk }, undefined, true);
  check("7 상대가 아무것도 안 알리면 모델은 모름 · 강도는 «안 보냈다»", none.done[0]!.model === undefined && none.done[0]!.reasoning === "default" && none.r.out?.modelUnknown === true && [...none.act, ...none.delta].every((x) => x.model === undefined), none);
  const blank = await go({ applied: () => ({ model: "  ", reasoning: 3 as never }), send: talk });
  check("7 빈 값·모르는 모양은 모름이다", blank.r.out?.modelUnknown === true && blank.done[0]!.reasoning === "default", blank.done);
  const sent = { chain: [rt.parseModelSpecList("ex:m1").map((s) => ({ ...s, reasoning: "low" }))] } as never;
  const noEcho = await go({ applied: () => ({ model: "real-1" }) }, sent);
  check("7 강도를 보냈고 상대가 말이 없으면 보낸 값", noEcho.done[0]!.reasoning === "low" && noEcho.meta.every((x) => x.reasoning === "low"), noEcho);
  const other = await go({ applied: () => want }, sent);
  check("7 보낸 강도와 상대가 알려 준 강도가 다르면 상대의 값", other.done[0]!.reasoning === "high" && other.job?.reasoning === "high", other);
  // 모델별 기억(프로필 화면) — 요청한 이름에, 정하지 않은 턴이 연 직후 확인한 값만.
  const cat = await import("../../core/llm-runtime/model-catalog.js");
  const kept = (m: string): string | undefined => cat.modelCapsFor(`ex:${m}`)?.reasoning;
  const specOf = (m: string, reasoning?: string) => ({ chain: [rt.parseModelSpecList(`ex:${m}`).map((s) => ({ ...s, ...(reasoning !== undefined ? { reasoning } : {}) }))] }) as never;
  check("7 정하지 않은 턴이 확인한 강도를 요청한 모델 이름으로 기억한다", kept("m1") === "high" && kept("real-1") === undefined, [kept("m1"), kept("real-1")]);
  let turned: { model: string; reasoning: string } = { model: "m2", reasoning: "medium" };
  await go({ applied: () => turned, send: async (p, o) => { turned = { model: "real-2", reasoning: "low" }; return talk(p, o as never); } }, specOf("m2"));
  await go({ applied: () => ({ model: "m3", reasoning: "max" }), send: talk }, specOf("m3", "max"));
  check("7 도중에 상대가 바꾼 값과 사용자가 정한 턴의 값은 모델의 기본으로 기억하지 않는다", kept("m2") === "medium" && kept("m3") === undefined, [kept("m2"), kept("m3")]);
  let lost: { model: string; reasoning?: string } = { model: "m4", reasoning: "high" };
  const gone = await go({ applied: () => lost, send: async (p, o) => { lost = { model: "real-4" }; return talk(p, o as never); } }, specOf("m4"));
  check("7 정하지 않은 턴이 도중에 강도 없는 모델로 바뀌면 카드·잡은 «기본», 기억은 처음 확인한 값 그대로다", same(gone.done, [{ model: "real-4", reasoning: "default" }]) && gone.job?.reasoning === "default" && kept("m4") === "high" && kept("real-4") === undefined, { gone, kept: [kept("m4"), kept("real-4")] });
  const seenAgain = use(EX, mock({ applied: () => ({ model: "m2" }) }));
  const later = await run({ text: "q", threadKey: "dashboard:t7k" }, specOf("m2"));
  check("7 기억한 강도는 다음 `open` 에 실리지 않고, 확인하지 않은 턴의 결과에도 적히지 않는다", seenAgain.opens.length === 1 && !("reasoning" in seenAgain.opens[0]!) && later.out?.reasoning === "default", { open: seenAgain.opens[0]?.reasoning, out: later.out?.reasoning });
  let now = want;
  const moved = await go({ applied: () => now, send: async (p, o) => { now = { model: "real-2", reasoning: "low" }; return talk(p, o as never); } });
  now = want;
  check("7 진행 중에 상대가 바꾸면 바뀐 값", same(moved.done, [{ model: "real-2", reasoning: "low" }]) && moved.act.every((x) => x.model === "real-2") && moved.job?.model === "real-2" && moved.job.reasoning === "low", moved);
  const told = await go({ applied: () => want, send: async () => ({ ok: true, text: "답", model: "answered" }) });
  check("7 답한 모델을 상대가 알려 주면 그것이 먼저다", told.done[0]!.model === "answered" && told.r.out?.model === "answered" && told.job?.model === "answered", told);
  check("7 답한 모델이 세션에 걸린 모델과 다르면 그 강도를 붙이지 않는다", told.done[0]!.reasoning === "default" && told.job?.reasoning === "default", told);
  now = want;
  const dropped = await go({ applied: () => now, send: async (p, o) => { now = { model: "real-3" } as never; return talk(p, o as never); } }, sent);
  check("7 강도 없는 모델로 바뀌면 앞 강도도 보낸 강도도 붙이지 않는다(«기본» 표식)", same(dropped.done, [{ model: "real-3", reasoning: "default" }]) && dropped.job?.model === "real-3" && dropped.job.reasoning === "default", dropped);
  now = want;
  const ac = new AbortController();
  const halted = await go({ applied: () => now, close: async () => { now = undefined as never; }, send: (_p, o) => new Promise((r) => { o.signal.addEventListener("abort", () => setTimeout(() => r(fail({ reason: "failed" })), 10), { once: true }); setTimeout(() => ac.abort(new UserCancelledError()), 10); }) }, undefined, false, ac.signal);
  check("7 중지한 턴은 닫힌 세션을 읽어 요청값으로 되돌리지 않는다", halted.r.error !== undefined && halted.done.length === 0 && same(halted.meta.at(-1), want) && halted.job?.model === "real-1", halted);
  let shut = false;
  const closed = await go({ applied: () => (shut ? undefined : want), send: talk, close: async () => { shut = true; } });
  check("7 닫으면 값을 비우는 실행기도 완료에 남고, 바뀌지 않았으면 시작 알림은 두 번뿐이다", same(closed.done, [want]) && closed.meta.length === 2, closed);
  const broke = await go({ applied: () => want, send: async (p, o) => { await talk(p, o as never); return fail({ reason: "failed" }); } });
  check("7 실패한 턴도 하던 일에 모델이 남고 완료로 적지 않는다", broke.done.length === 0 && broke.act.length > 0 && broke.act.every((x) => x.model === "real-1") && same(broke.meta.at(-1), want), broke);
  setFake(async (_a, i) => ({ text: "builtin", model: i.model ?? "", sessionId: "s", reasoning: "default" }));
  const fell = await go({ applied: () => want, open: async () => fail({ reason: "unavailable" }) }, { chain: both });
  check("7 못 열어 다른 모델이 답하면 그 모델만 적힌다", same(fell.done, [{ model: "fallback", reasoning: "default" }]) && fell.meta.every((x) => x.model !== "real-1"), fell);
}
done();
