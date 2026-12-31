/** `executor-memory` 의 자식 — 요약, 크기 한계, 보조 호출과 거부하는 요청(설계 검증 10·11·13 과 4의 선택지 턴). */
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { check, connect, db, done, events, exec, getEventBus, home, logs, mock, registry, rt, run, serviceStops, sleep, until, use, wire, work, writeMockPlugin, type Seen } from "./_executor-harness.js";
import { UserCancelledError } from "../../core/steering.js";
import { appendApiTurn, addMemory } from "../../store/memory.js";
import { saveSession } from "../../store/sessions.js";
import { getThreadSummary, upsertThreadSummary } from "../../store/thread-summaries.js";
import { settleThreadCompaction } from "../../core/llm-runtime/adapters/openai-codex-oauth-history.js";
import { utf8Bytes } from "../../core/llm-runtime/adapters/_executor-prompt.js";
import type { ExecutorOpenOptions, ExecutorPrompt, ExecutorResult } from "../../core/llm-runtime/executor-registry.js";

const EX = "regr-exec";
writeMockPlugin(EX);
await wire(EX);
const solo = [rt.parseModelSpecList("ex:m1")];
const LIMIT = 180_000;
const isSummary = (p: ExecutorPrompt): boolean => p.text.startsWith("다음 대화 조각");
const FACT = "열쇠는-파란상자-7391";
let n = 0;
/** 대화 하나를 심는다 — (사용자, 비서) 쌍들, 오래된 것부터. 요청 때 접는 것은 파생 스레드(`agent:`)뿐이다(2026-12-25). */
const seed = (turns: [string, string][], kind: "dashboard" | "agent" = "dashboard"): string => {
  const tk = `${kind}:mem-${++n}`;
  const sid = `seed-${n}`;
  saveSession({ channel: "dashboard" as never, threadKey: tk, claudeSessionId: sid, model: null, systemPromptHash: null });
  for (const [u, a] of turns) appendApiTurn({ channel: "dashboard" as never, threadKey: tk, claudeSessionId: sid, userContent: u, assistantContent: a });
  return tk;
};
const summaryText = `요약: 사용자가 알려준 사실 — ${FACT}. ${"그 밖의 진행 상황을 정리했다. ".repeat(6)}`;
type M = ReturnType<typeof mock>;
const withSummary = (sum: (p: ExecutorPrompt, o: ExecutorOpenOptions, s: Seen) => Promise<ExecutorResult>, extra: Parameters<typeof mock>[0] = {}): M & { mains: ExecutorPrompt[]; sums: ExecutorOpenOptions[] } => {
  const mains: ExecutorPrompt[] = [];
  const sums: ExecutorOpenOptions[] = [];
  return Object.assign(use(EX, mock({ ...extra, send: async (p, o, s) => { if (isSummary(p)) { sums.push(o); return sum(p, o, s); } mains.push(p); return { ok: true, text: "답" }; } })), { mains, sums });
};
const longTalk = (unit: string, turns = 12): [string, string][] =>
  Array.from({ length: turns }, (_, i) => [i === 0 ? `기억해: ${FACT}. ${unit.repeat(1_000)}` : `질문${i} ${unit.repeat(1_000)}`, `대답${i} ${unit.repeat(1_200)}`] as [string, string]);
const filler = "가나다라 "; // 5자

const { droppedTurnsNote } = await import("../../core/llm-runtime/adapters/openai-codex-oauth-history.js");
// ── 10. 요약 ──────────────────────────────────────────────────────────────────
{
  const tk = seed(longTalk(filler, 15));
  const m = withSummary(async () => ({ ok: true, text: summaryText, usage: { inputTokens: 10, outputTokens: 5 } }), { applied: () => ({ model: "real-1" }) });
  events.length = 0;
  const r = await run({ text: "열쇠가 어디 있다고 했지?", threadKey: tk, reasoning: "high", userWaiting: { channel: "telegram", address: "77" } } as never, { chain: solo });
  const sumsFirst = m.sums.length;
  const p0 = m.mains[0]?.text ?? "";
  await until(() => getThreadSummary(tk) !== undefined, 2_000);
  await settleThreadCompaction(tk);
  const trimmedOnce = events.filter((e) => e.type === "llm.history_trimmed").length;
  const told = events.find((e) => e.type === "llm.history_trimmed")?.payload;
  check("10 빠진 수를 모델과 사용자에게 똑같이 말하고, 기다리는 사람의 주소를 싣는다", Number(told?.clippedTurns) > 0 && p0.includes(droppedTurnsNote(Number(told?.droppedTurns), Number(told?.clippedTurns))) && told?.waiterChannel === "telegram" && told?.waiterAddress === "77", told);
  const r2 = await run({ text: "열쇠가 어디 있다고 했지?", threadKey: tk, reasoning: "high" }, { chain: solo });
  const p = m.mains[1]?.text ?? "";
  check("10 넘치는 첫 요청은 요약을 기다리지 않고 최근 대화로 답하며, 빠진 것을 모델과 사용자에게 알린다", r.out?.text === "답" && !p0.includes("## 이전 대화 요약") && p0.includes("대답14 ") && p0.includes("이번 입력에서 가운데가 생략됐습니다") && p0.includes(FACT) && p0.includes("search_conversations") && utf8Bytes(p0) <= LIMIT && trimmedOnce === 1, { sumsFirst, trimmedOnce, bytes: utf8Bytes(p0) });
  check("10 앞부분의 사실이 답한 뒤 요약에 남고 다음 요청에 실린다", r2.out?.text === "답" && p.includes(FACT) && p.includes("## 이전 대화 요약") && utf8Bytes(p) <= LIMIT && p.endsWith("열쇠가 어디 있다고 했지?"), { e: r2.error?.message, bytes: utf8Bytes(p), sums: m.sums.length });
  check("10 요약은 `tools` 없이 같은 모델·추론 강도로 간다", m.sums.length > 0 && m.sums.every((o) => o.tools === undefined && o.model === "m1" && o.reasoning === "high") && m.opens.some((o) => o.tools !== undefined && o.reasoning === "high"), m.sums.map((o) => [o.model, o.reasoning, o.tools === undefined]));
  const asks = await Promise.all(m.sums.slice(0, 1).map((o) => o.io.approve({ kind: "read", name: "Read", input: {} })));
  const aux = events.filter((e) => e.type === "llm.auxiliary_usage").map((e) => e.payload.model);
  check("10 요약 사용량에도 상대가 확인해 준 모델이 적힌다", aux.length > 0 && aux.every((x) => x === "real-1"), aux);
  check("10 요약 중의 도구는 거부", asks[0]?.allow === false, asks);
}
{
  // 요약은 «넘김» 이 아니다 — 요약 뒤 본 호출의 `open` 이 실패하면 다음 후보로 간다.
  const tk = seed(longTalk(filler), "agent");
  let first = true;
  const m = withSummary(async () => ({ ok: true, text: summaryText }), { open: async (o) => (o.tools !== undefined && first ? ((first = false), { ok: false, reason: "failed", detail: "x" }) : undefined) });
  const r = await run({ text: "q", threadKey: tk }, { chain: [rt.parseModelSpecList("ex:m1,anthropic:fallback")] });
  check("10 요약 호출은 «넘김» 을 적지 않는다(뒤의 `open` 실패가 폴백된다)", m.sums.length > 0 && r.out?.text === "builtin", { sums: m.sums.length, t: r.out?.text, e: r.error?.message });
}
{
  const back = exec.setExecutorTimersForTest({ summaryMs: 150, graceMs: 100 });
  const bads: [string, () => Promise<ExecutorResult>, boolean][] = [
    ["사용 불가", async () => ({ ok: false, reason: "unavailable", detail: "x" }), true],
    ["로그인", async () => ({ ok: false, reason: "auth", detail: "x" }), true],
    ["한도", async () => ({ ok: false, reason: "limit", detail: "x" }), true],
    ["과부하", async () => ({ ok: false, reason: "failed", detail: "overloaded" }), true],
    ["예외", async () => { throw new Error("boom"); }, true],
    ["빈 요약", async () => ({ ok: true, text: " " }), true],
    ["시한 초과", () => new Promise(() => {}), true],
  ];
  for (const [name, sum] of bads) {
    const tk = seed(longTalk(filler), "agent");
    const m = withSummary(sum);
    logs.length = 0;
    events.length = 0;
    const r = await run({ text: "q", threadKey: tk }, { chain: solo });
    await sleep(30);
    const trimmed = events.find((e) => e.type === "llm.history_trimmed");
    const p = m.mains[0]?.text ?? "";
    check(`10 요약 ${name}: 워터마크 그대로 · 턴 성공 · 안내 · 예산 유지 · 실패로 셈`,
      r.out?.text === "답" && getThreadSummary(tk) === undefined && Number(trimmed?.payload.clippedTurns) > 0 && p.includes("길이 때문에 이번 입력에서") && p.includes(FACT) && utf8Bytes(p) <= LIMIT && !logs.some((l) => l.includes("다음 시도 예산")) && events.some((e) => e.type === "llm.compact_failed"),
      { e: r.error?.message, wm: getThreadSummary(tk)?.compactedThrough, trimmed: trimmed?.payload, bytes: utf8Bytes(p), log: logs.filter((l) => l.includes("6b")).map((l) => l.slice(0, 300)) });
    if (name === "시한 초과") {
      const m2 = withSummary(async () => ({ ok: true, text: summaryText }));
      const again = await run({ text: "q2", threadKey: tk }, { chain: solo });
      check("10 응답 없는 요약 뒤에도 다음 요청이 진행된다(잠금이 풀린다)", again.out?.text === "답" && m2.mains[0]?.text.includes(FACT) === true && m.closes > 0, { closes: m.closes });
    }
  }
  // 끊긴 요약은 실패로 세지 않는다
  for (const how of ["사용자 중지", "매니저 취소", "플러그인 끄기"] as const) {
    const tk = seed(longTalk(filler), "agent");
    const ac = new AbortController();
    const m = withSummary(() => new Promise(() => {
      setTimeout(() => {
        if (how === "플러그인 끄기") void serviceStops.splice(serviceStops.findIndex((x) => x.name.startsWith(EX)), 1)[0]!.stop();
        else ac.abort(how === "사용자 중지" ? new UserCancelledError() : new Error("job cancelled"));
      }, 20);
    }));
    logs.length = 0;
    events.length = 0;
    const r = await run({ text: "q", threadKey: tk, abortSignal: ac.signal }, { chain: solo });
    await sleep(30);
    check(`10 요약 중 ${how}: 실패로 세지 않고 자식을 닫는다`, r.error !== undefined && !events.some((e) => e.type === "llm.compact_failed") && !logs.some((l) => l.includes("다음 시도 예산")) && m.closes === m.opens.length && m.mains.length === 0, { e: r.error?.name, ev: events.filter((e) => e.type.includes("compact")).map((e) => e.type), closes: m.closes, opens: m.opens.length });
    if (how === "플러그인 끄기") await wire(EX);
  }
  back();
}
{
  // 답한 뒤 접기 도중 플러그인 끄기 — 자식이 남지 않는다. 요청 때는 들어가고(접지 않음) 답한 뒤 접히는 크기.
  const tk = seed(longTalk(filler, 4));
  let started = false;
  const m = withSummary(() => new Promise((_r) => { started = true; }));
  const back = exec.setExecutorTimersForTest({ graceMs: 100 });
  const r = await run({ text: "q", threadKey: tk }, { chain: solo });
  const ran = await until(() => started, 3_000);
  const stop = serviceStops.splice(serviceStops.findIndex((x) => x.name.startsWith(EX)), 1)[0]!;
  await stop.stop();
  await sleep(50);
  check("6·10 답한 뒤 요약이 도는 중 플러그인을 꺼도 세션이 닫힌다", r.out?.text === "답" && ran && m.closes === m.opens.length && !registry.isExecutorRegistered("plugin:regr-exec"), { ran, closes: m.closes, opens: m.opens.length });
  await wire(EX);
  back();
}

// ── 11. 크기 ──────────────────────────────────────────────────────────────────
for (const [name, unit] of [["한글", "가나다라마 "], ["이모지", "👩‍💻🎉 "], ["영문", "word "]] as const) {
  const tk = seed(longTalk(unit, 14));
  const m = withSummary(async () => ({ ok: true, text: summaryText }));
  const q = `${unit.repeat(500)} 끝-${name}`;
  const r = await run({ text: q, threadKey: tk }, { chain: solo });
  const sent = m.sends.map((p) => utf8Bytes(p.text));
  await settleThreadCompaction(tk); // 답한 뒤 접기가 다음 시나리오의 모의 실행기를 쓰지 않게
  check(`11 ${name} 이력: 모든 요청이 한계 안이고 현재 요청 전문이 들어 있다`, r.out !== undefined && Math.max(...sent) <= LIMIT && m.mains[0]!.text.includes(q), { max: Math.max(...sent), e: r.error?.message });
}
{
  const m = withSummary(async () => ({ ok: true, text: summaryText }), { limits: { promptBytes: LIMIT, systemBytes: 10 } });
  const r = await run({ text: "q" }, { chain: solo });
  check("11 지침이 넘으면 `open` 0회", m.opens.length === 0 && r.error !== undefined, r.error?.message);
  const tk = seed([[`기억해: ${FACT}`, "가".repeat(11_000)], ["나".repeat(11_000), "다".repeat(11_000)], ["라".repeat(5_500), "마".repeat(5_500)]], "agent");
  const m2 = withSummary(async (p) => ({ ok: true, text: p.text.includes(FACT) ? summaryText : "없음 ".repeat(30) }));
  const q = "큰요청".repeat(8_334);
  const r2 = await run({ text: q, threadKey: tk }, { chain: solo });
  const p2 = m2.mains[0]?.text ?? "";
  check("11 큰 현재 요청 + 접을 수 있는 이력: 오래된 사실이 요약에 남는다", r2.out !== undefined && p2.includes(FACT) && p2.includes(q) && utf8Bytes(p2) <= LIMIT && getThreadSummary(tk) !== undefined, { bytes: utf8Bytes(p2), sums: m2.sums.length, e: r2.error?.message });
}
{
  const head = "직전턴-머리";
  const tail = "직전턴-꼬리";
  const tk = seed([["옛 질문", "옛 답"], ["짧은 질문", `${head}${"바".repeat(60_000)}${tail}`]]);
  upsertThreadSummary({ threadKey: tk, summary: `옛요약-머리 ${"사".repeat(60_000)} 옛요약-꼬리`, compactedThrough: 1 });
  const m = withSummary(async () => ({ ok: false, reason: "failed", detail: "x" }));
  events.length = 0;
  const r = await run({ text: "이어서", threadKey: tk }, { chain: solo });
  const p = m.mains[0]?.text ?? "";
  const ev = events.find((e) => e.type === "llm.history_trimmed")?.payload;
  check("11 6만 자 요약 + 재압축 실패 + 6만 자 직전 턴: 한계 안 · 생략 표시 · 직전 턴의 앞뒤가 있다", r.out !== undefined && utf8Bytes(p) <= LIMIT && p.includes(head) && p.includes(tail) && p.includes("자 생략") && Number(ev?.clippedTurns) > 0 && getThreadSummary(tk)?.summary.includes("옛요약-꼬리") === true, { bytes: utf8Bytes(p), head: p.includes(head), tail: p.includes(tail), ev, e: r.error?.message });
}
{
  // 바로 앞 질문이 아주 긴 붙여넣기였다 · 원문은 다 실리고 요약만 줄었다.
  const back = seed([["옛 질문", "옛 답"], [`붙인글-머리${"바".repeat(80_000)}붙인글-꼬리`, "짧은 답"]]);
  const m = withSummary(async () => ({ ok: false, reason: "failed", detail: "x" }));
  await run({ text: "이어서", threadKey: back }, { chain: solo });
  await settleThreadCompaction(back);
  const p = m.mains[0]?.text ?? "";
  check("11 바로 앞 질문이 아주 길어도 앞뒤가 실린다", p.includes("붙인글-머리") && p.includes("붙인글-꼬리") && p.includes("짧은 답") && utf8Bytes(p) <= LIMIT, utf8Bytes(p));
  const only = seed([["짧은 질문", "짧은 답"]]);
  upsertThreadSummary({ threadKey: only, summary: `요약머리 ${"사".repeat(70_000)} 요약꼬리`, compactedThrough: 0 });
  const m2 = withSummary(async () => ({ ok: false, reason: "failed", detail: "x" }));
  events.length = 0;
  await run({ text: "이어서", threadKey: only }, { chain: solo });
  await settleThreadCompaction(only);
  const ev = events.find((e) => e.type === "llm.history_trimmed")?.payload;
  const p2 = m2.mains[0]?.text ?? "";
  check("11 요약만 줄어도 사용자에게 알리고, 요약은 남는 자리를 다 쓴다", ev?.droppedTurns === 0 && ev?.clippedTurns === 1 && p2.includes("요약꼬리") && p2.includes("짧은 질문") && utf8Bytes(p2) > LIMIT * 0.8, { ev, bytes: utf8Bytes(p2) });
}

// ── 13. 보조 호출 · 거부하는 요청 ────────────────────────────────────────────────
{
  await sleep(200); // 앞 대화의 답한 뒤 접기가 끝나게 — 같은 모의 실행기를 쓴다.
  const m = use(EX, mock());
  const internal = await run({ text: "분류해", internal: true, systemPromptOverride: "분류 지침", threadKey: "classify:x" }, { chain: solo });
  check("13 내부 보조 호출은 `tools` 없이 · 그 지침 그대로 열린다", internal.out?.text === "ok" && m.opens[0]?.tools === undefined && m.opens[0]?.system === "분류 지침", { e: internal.error?.message, s: m.opens[0]?.system });
  const { createPluginHost } = await import("../../core/plugins/host.js");
  const a = await createPluginHost("regr-any", { llm: true }).ask({ prompt: "p" });
  check("13 `host.ask` 는 `tools` 없이 열린다", a.ok && m.opens.length > 1 && m.opens.every((o) => o.tools === undefined), { a, opens: m.opens.map((o) => o.tools !== undefined) });
  const k = m.opens.length;
  const gw = await run({ text: "q", externalTools: [{ name: "x", description: "", parameters: {} }] as never }, { chain: solo });
  const ep = await run({ text: "q", systemPromptOverride: "제한 엔드포인트", toolPolicy: { mode: "none" } }, { chain: solo });
  check("13 게이트웨이와 제한 엔드포인트는 `open` 0회 «쓸 수 없음»", m.opens.length === k && gw.error?.name === "ExecutorUnavailableError" && ep.error?.name === "ExecutorUnavailableError", { gw: gw.error?.message, ep: ep.error?.message });
  const full = await run({ text: "q", threadKey: "endpoint:full" }, { chain: solo });
  check("13 전체 권한 엔드포인트(비서 자신)는 열린다", full.out?.text === "ok" && m.opens.at(-1)?.tools !== undefined, full.error?.message);
  check("13 지침에 작업 폴더의 절대 경로가 있다", m.opens.at(-1)!.system.includes(work), "");
}

// ── 지침·맥락·이미지·표시 — 내장과 같은 재료가 실린다 ──────────────────────────────
{
  const { readSystem } = await import("../../core/identity.js");
  const { getPaths } = await import("../../core/paths.js");
  writeFileSync(getPaths().agentMd, "이름: 회귀돌쇠-표식\n");
  addMemory({ type: "reference", name: "regr-box", description: "파란상자 자리", body: "기억조각-본문-4417 파란상자 열쇠" });
  mkdirSync(path.join(home, "skills", "regr-skill"), { recursive: true });
  writeFileSync(path.join(home, "skills", "regr-skill", "SKILL.md"), "---\nname: regr-skill\ndescription: 회귀 스킬 설명-표식\n---\n본문\n");
  mkdirSync(path.join(home, "agents"), { recursive: true });
  writeFileSync(path.join(home, "agents", "regr-agent.md"), "---\nname: regr-agent\ndescription: 회귀 에이전트 설명-표식\n---\n본문\n");
  const picture = path.join(work, "p.png");
  writeFileSync(picture, Buffer.alloc(64, 1));
  const image = (p: string, bytes: number) => ({ kind: "image" as const, mimeType: "image/png", path: p, filename: path.basename(p), bytes });
  const m = use(EX, mock({ send: async (_p, o) => {
    const c = await connect(o.tools!);
    await c.call("reply_to_current_message");
    await c.close();
    return { ok: true, text: "답" };
  } }));
  const r = await run({ text: "파란상자 열쇠 어디 있지", threadKey: "dashboard:mats", attachments: [image(picture, 64), image("/too/big.png", 50 * 1024 * 1024)] }, { chain: solo });
  const sys = m.opens[0]?.system ?? "";
  const p = m.sends[0]?.text ?? "";
  const law = readSystem().trim().split("\n")[0]!;
  check("지침에 헌법·인격·작업 폴더가 있다", law.length > 5 && sys.includes(law) && sys.includes("회귀돌쇠-표식") && sys.includes(`작업 폴더(절대 경로): ${work}`), { law, n: sys.length, e: r.error?.message });
  const { REGION_A_SYSTEM_PROMPT } = await import("../../core/llm-runtime/adapters/_shared-sysprompt.js");
  const materials = { 공통지침: REGION_A_SYSTEM_PROMPT, 기억색인: "파란상자 자리", 스킬색인: "회귀 스킬 설명-표식", 에이전트색인: "회귀 에이전트 설명-표식", 모델프로파일: "anthropic:fallback" };
  const lost = Object.entries(materials).filter(([, v]) => !sys.includes(v)).map(([k]) => k);
  check("지침에 공통 지침과 기억·스킬·에이전트·모델 색인이 있다", lost.length === 0, lost);
  check("요청에 환경 정보·기억 조각·대화 맥락·첨부 경로가 있고 질문이 끝에 온다", p.includes("기억조각-본문-4417") && p.includes("이 대화(세션) id: dashboard:mats") && p.includes(`Working directory: ${work}`) && p.includes(picture) && p.includes("/too/big.png") && p.endsWith("파란상자 열쇠 어디 있지"), p.slice(0, 1_500));
  check("이미지는 원본으로도 넘기고 너무 큰 것은 경로만", JSON.stringify(m.sends[0]?.images) === JSON.stringify([{ path: picture, mimeType: "image/png" }]), m.sends[0]?.images);
  check("답글 표시가 전달된다", r.out?.replyToTrigger === true, r.out?.replyToTrigger);

  // 자리마다 다른 재료 — 메인만 받는 색인이 자식에게 새지 않고, 폴더 전용 능력·스케줄 표식·크기 경고가 실린다.
  const own = path.join(work, ".tiguclaw");
  for (const d of [path.join(own, "skills", "regr-main"), path.join(own, "agents")]) mkdirSync(d, { recursive: true });
  writeFileSync(path.join(own, "skills", "regr-main", "SKILL.md"), "---\nname: regr-main\ndescription: 폴더 메인전용 스킬-표식\nreach: main\n---\n본문\n");
  writeFileSync(path.join(own, "agents", "regr-own.md"), "---\nname: regr-own\ndescription: 폴더 에이전트-표식\n---\n본문\n");
  writeFileSync(path.join(own, "settings.json"), JSON.stringify({ models: { profiles: { "regr-folder": { pool: ["anthropic:folder-model"] } } } }));
  writeFileSync(getPaths().agentMd, `이름: 회귀돌쇠-표식\n${"가".repeat(2_000)}\n`);
  const seat = async (extra: Partial<Parameters<typeof run>[0]>) => {
    const s = use(EX, mock());
    const x = await run({ text: "파란상자 열쇠", triggerRun: { kind: "schedule", id: 4417 }, ...extra }, { chain: solo });
    const all = `${s.opens[0]?.system ?? ""}\n${s.sends[0]?.text ?? ""}`;
    const has = { 색인: all.includes("## 메모리 인덱스 (전체"), 조각: all.includes("기억조각-본문-4417"), 메인스킬: all.includes("폴더 메인전용 스킬-표식"), 스킬: all.includes("회귀 스킬 설명-표식"), 에이전트: all.includes("폴더 에이전트-표식"), 프로파일: all.includes("anthropic:folder-model"), 대화: all.includes("이 대화(세션) id"), 스케줄: all.includes("#4417"), 경고: all.includes("초과합니다") };
    return x.error?.message ?? Object.entries(has).filter(([, v]) => v).map(([k]) => k).join();
  };
  const seats = {
    메인: await seat({ threadKey: "dashboard:seat" }),
    매니저: await seat({ threadKey: "worker:seat", workerDepth: 1 }),
    서브: await seat({ threadKey: "agent:seat", subagentDepth: 1 }),
    가벼운기억: await seat({ threadKey: "dashboard:lean", leanMemory: true }),
  };
  check("자리(메인·매니저·서브·가벼운 기억)마다 받을 재료만 받는다", JSON.stringify(seats) === JSON.stringify({
    메인: "색인,조각,메인스킬,스킬,에이전트,프로파일,대화,스케줄,경고",
    매니저: "조각,스킬,에이전트,프로파일,대화,스케줄,경고",
    서브: "조각,스킬,경고",
    가벼운기억: "메인스킬,스킬,에이전트,프로파일,대화,스케줄,경고",
  }), seats);

  const quiet = async (tool?: string) => {
    use(EX, mock({ send: async (_p, o) => {
      if (tool !== undefined) { const c = await connect(o.tools!); await c.call(tool); await c.close(); }
      return { ok: true, text: "이상 없음" };
    } }));
    return (await run({ text: "점검", threadKey: "dashboard:quiet", reportOmittable: true }, { chain: solo })).out;
  };
  const silent = await quiet();
  const told = await quiet("report_to_user");
  check("보고 생략은 `report_to_user` 를 안 불렀을 때만", silent?.reportOmitted === true && told !== undefined && told.reportOmitted === undefined && silent.replyToTrigger !== true, { s: silent?.reportOmitted, t: told?.reportOmitted });
}

// ── 4. 선택지만 띄운 턴 ──────────────────────────────────────────────────────────
{
  use(EX, mock({ send: async (_p, o) => {
    const c = await connect(o.tools!);
    const x = await c.call("prompt_options", { question: "어느 쪽?", options: [{ label: "가" }, { label: "나" }] });
    await c.close();
    return x.error ? { ok: false, reason: "failed", detail: x.text } : { ok: true, text: "" };
  } }));
  const r = await run({ text: "선택지-턴", threadKey: "dashboard:choice", presentOptions: (async () => ({ ok: true })) as never }, { chain: solo });
  const d = await db();
  const rows = d.prepare("SELECT COUNT(*) AS n FROM transcripts WHERE content = '선택지-턴'").get() as { n: number };
  d.close();
  check("4 선택지만 띄운 턴은 저장된다", r.out?.choiceEnd === true && rows.n === 1, { out: r.out, e: r.error?.message, rows });
}
void getEventBus;
done();
