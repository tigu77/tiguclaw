/**
 * `context-gauge` 의 자식 — 실제 어댑터(가짜 네트워크·가짜 SDK·회귀 Model)·실제 저장소·실제 잡 장부로 게이지와 압축 횟수를 본다.
 * 자식인 이유: 전역 fetch·홈·인증을 바꾼다. 모델 호출 0.
 */
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import path from "node:path";
import { childCollector } from "./_child-checks.js";
import { assertIsolated, fakeNetwork, loadPluginModule } from "./_framework.js";

assertIsolated();
const home = mkdtempSync(path.join(process.env.TIGUCLAW_HOME!, "context-gauge-"));
process.env.TIGUCLAW_HOME = home;
process.env.ANTHROPIC_API_KEY = "regression-fake-key";
writeFileSync(path.join(home, "settings.json"), JSON.stringify({ models: {
  providers: { oa: { adapter: "openai", apiKeyEnv: null, baseURL: "http://127.0.0.1:1/v1" } },
  limits: {
    "codex:m-d": { compactWindowTokens: 70_000 },
    "codex:m-a": { compactWindowTokens: 100_000 }, "codex:m-b": { compactWindowTokens: 90_000 },
    "oa:m-o": { compactWindowTokens: 80_000 }, "anthropic:m-c": { autoCompactWindow: 200_000 },
  },
} }));

const { initStore, getDb, setContextBoundary, pruneInternalThreads, SESSION_STORAGE_CHANNEL: CH } = await import("../../store/sessions.js");
initStore();
const { getEventBus } = await import("../../core/eventbus.js");
const { readGauge, lateGauges, createGaugeReporter, CONTEXT_GAUGE_EVENT } = await import("../../core/context-gauge.js");
const { readSessionContext } = await import("../../core/session-context.js");
const { upsertThreadSummary, getThreadSummary, saveSdkSummary } = await import("../../store/thread-summaries.js");
const { readCompactions } = await import("../../store/thread-compactions.js");
const { resetThreadContext } = await import("../../store/thread-reset.js");
const { appendTranscript, indexCodexTurn } = await import("../../store/memory.js");
const { writeForkRecords } = await import("../../store/thread-fork.js");
const { runRegionA } = await import("../../core/llm-runtime/index.js");
const { withFakeClaudeQuery } = await import("../../core/llm-runtime/adapters/claude-agent-sdk.js");
const { createSteeringChannel } = await import("../../core/steering.js");
const { registerAuthProvider } = await import("../../core/llm-runtime/auth-registry.js");
const { injectRegressionModel } = await import("../../core/llm-runtime/regression-model-guard.js");
const H = await import("../../core/llm-runtime/adapters/openai-codex-oauth-history.js");
const J = await import("../../core/worker-jobs.js");
registerAuthProvider({ provider: "codex", getAccessToken: async () => "synthetic" });

const { check, done } = childCollector();
type View = ReturnType<typeof readGauge>;
const events: View[] = [];
const lifecycle: Array<{ type: string; gauge: View; jobId: string }> = [];
getEventBus().subscribe((e) => {
  if (e.type === CONTEXT_GAUGE_EVENT) events.push(e.payload as unknown as View);
  if (e.type.startsWith("worker.")) lifecycle.push({ type: e.type, ...(e.payload as unknown as { gauge: View; jobId: string }) });
});
const used = (k: string): number | null => readGauge(k).measure?.inputTokens ?? null;
const count = (k: string): string => { const c = readCompactions(k); return `${c.count}${c.exact ? "" : "+"}`; };
/** 저장된 요약을 앞으로 밀어 «다른 접기가 저장됐다» 를 만든다. */
let mark = 1;
const saveSummary = (threadKey: string, countCompaction = true): void => {
  assert.equal(upsertThreadSummary({ threadKey, summary: "요약".repeat(40), compactedThrough: (mark += 1), countCompaction }), true);
};
const clear = (threadKey: string): void => { resetThreadContext(CH, threadKey); };
const wait = (ms = 3): Promise<void> => new Promise((r) => setTimeout(r, ms));

// ── Codex ───────────────────────────────────────────────────────────────
type Step = { tokens?: number; tool?: boolean; model?: string; during?: () => unknown; cut?: boolean; text?: string;
  /** eof=완료 신호 없이 닫힘 · incomplete=출력 상한으로 끝남 · broken=완료 신호 뒤에 읽기가 끊김 · reject=모델 거절(HTTP 400 → 다음 후보). */
  end?: "eof" | "incomplete" | "broken" | "reject" };
let steps: Step[] = [];
/** 모델별 대본 — 동시에 도는 턴이 서로의 대본을 집지 않게. */
const byModel = new Map<string, Step[]>();
/** 응답마다 다른 id — 세션이 `codex-<응답 id>` 라, 같은 id 를 주면 모든 대화가 한 세션을 공유해 남의 이력이 섞인다(그 크기로 요약이 불려 대본을 먹었다). */
let replies = 0;
/** 대본에 없는 요청 수 — 요약 호출의 실패는 제품이 삼키므로 던지는 것만으로는 안 보인다. */
let unscripted = 0;
globalThis.fetch = fakeNetwork(async (_url: unknown, init?: { body?: unknown }) => {
  const asked = byModel.size === 0 ? undefined : (JSON.parse(String(init?.body)) as { model: string }).model;
  const s = (asked === undefined ? undefined : byModel.get(asked) ?? undefined)?.shift() ?? steps.shift();
  if (s === undefined) { unscripted += 1; throw new Error("unexpected codex request"); }
  await s.during?.();
  if (s.end === "reject") return new Response(JSON.stringify({ detail: "synthetic model rejection" }), { status: 400 });
  if (s.cut) throw Object.assign(new Error("aborted"), { name: "AbortError" });
  const item = s.tool
    ? { type: "function_call", id: `c${steps.length}`, call_id: `cx${steps.length}`, name: "nope_tool", arguments: "{}", status: "completed" }
    : { type: "message", id: "m", role: "assistant", status: "completed", phase: "final_answer", content: [{ type: "output_text", text: s.text ?? "ok" }] };
  const id = `r${(replies += 1)}`;
  const frames = [
    { type: "response.output_item.added", output_index: 0, item },
    ...(s.tool ? [] : [{ type: "response.output_text.delta", delta: s.text ?? "ok" }]),
    { type: "response.output_item.done", output_index: 0, item },
    ...(s.end === "eof" ? [] : [s.end === "incomplete" ? { type: "response.incomplete", response: { id, status: "incomplete", incomplete_details: { reason: "max_output_tokens" } } } : { type: "response.completed", response: { id, status: "completed", output: [], ...(s.model ? { model: s.model } : {}),
      ...(s.tokens !== undefined ? { usage: { input_tokens: s.tokens, output_tokens: 1 } } : {}) } }]),
  ].map((e) => `data: ${JSON.stringify(e)}\n\n`).join("");
  if (s.end !== "broken") return new Response(frames);
  let sent = false;
  return new Response(new ReadableStream({ pull: (c) => { if (sent) c.error(new Error("synthetic reset")); else { sent = true; c.enqueue(new TextEncoder().encode(frames)); } } }));
});
type Spec = { provider: string; adapter: string; model: string };
const run = (threadKey: string, chain: Spec[], extra: object = {}): Promise<string> =>
  runRegionA({ text: "q", cwd: home, threadKey, channel: CH, extraMcpServers: {}, ...extra } as never, { chain: [chain] } as never)
    .then(() => "ok", (e: unknown) => `threw: ${e instanceof Error ? e.message : String(e)}`);
const CX = (model = "m-a"): Spec => ({ provider: "codex", adapter: "codex-oauth", model });
const codex = (threadKey: string, s: Step[], extra?: object, chain = [CX()]): Promise<string> => { steps = s; return run(threadKey, chain, extra); };

{
  const k = "dashboard:g-codex";
  let mid: unknown;
  const r = await codex(k, [{ tokens: 10_000, tool: true, model: "real-a" }, { tokens: 30_000, model: "real-a", during: () => { mid = [used(k), readSessionContext(k).context]; } }]);
  const v = readGauge(k);
  check("Codex: 턴 도중 첫 요청이 끝나면 게이지가 바뀌고, 위젯은 저장 뒤에만 바뀐다", r === "ok" && JSON.stringify(mid) === JSON.stringify([10_000, null]) && readSessionContext(k).context?.inputTokens === 30_000, { r, mid });
  check("Codex: 마지막 요청 하나의 입력·응답 모델·유효 창(합계 아님)", v.measure?.inputTokens === 30_000 && v.measure.model === "real-a" && v.measure.modelConfirmed && v.measure.basis === "effective" && v.measure.basisTokens === 100_000, v);
  check("처음부터 본 대화의 압축은 확인된 0회", count(k) === "0", readCompactions(k));
  await codex(k, [{ tokens: 40_000, tool: true }, {}]);
  check("Codex: 마지막 요청이 사용량을 안 주면 «—»(앞 요청 값 아님)", used(k) === null, readGauge(k));
  await codex(k, [{ tokens: 41_000 }]);
  check("응답이 모델을 안 주면 요청한 모델을 미확인으로", readGauge(k).measure?.model === "m-a" && readGauge(k).measure?.modelConfirmed === false, readGauge(k));
  await codex(k, [{ tokens: 0 }]);
  check("입력 0 은 «—»", used(k) === null, readGauge(k));
  await codex(k, [{ tokens: 42_000 }]);
  const ac = new AbortController();
  const cut = await codex(k, [{ cut: true, during: () => ac.abort() }], { abortSignal: ac.signal });
  check("취소된 요청은 마지막 확인값을 그대로 둔다", cut !== "ok" && used(k) === 42_000, { cut, v: readGauge(k) });
  for (const end of ["eof", "incomplete"] as const) {
    const at = readGauge(k).seq;
    const got = await codex(k, [{ tokens: 77, end, text: "일부 답" }]);
    check(`완료 신호 없이 끝난 스트림(${end})은 답이 돌아와도 마지막 확인값을 그대로 둔다`, got === "ok" && used(k) === 42_000 && readGauge(k).seq === at, { got, v: readGauge(k) });
  }
  const brokenFrom = events.length;
  await codex(k, [{ tokens: 43_000, end: "broken" }, { cut: true }, { cut: true }, { cut: true }, { cut: true }]);
  check("완료 신호를 받은 뒤 끊긴 요청은 끝난 요청이다 — 한 번 보고한다", used(k) === 43_000 && events.slice(brokenFrom).filter((e) => e.threadKey === k).length === 1, { v: readGauge(k), n: events.length - brokenFrom });
  steps = [];
  await codex(k, [{ tokens: 42_000 }]);
  let midB: View | undefined;
  await codex(k, [{ tokens: 20_000, during: () => { midB = readGauge(k); } }], {}, [CX("m-b")]);
  check("모델을 바꾸면 새 요청이 끝날 때까지 이전 묶음 그대로 — 옛 입력을 새 창으로 나누지 않는다",
    midB?.measure?.inputTokens === 42_000 && midB.measure.basisTokens === 100_000 && readGauge(k).measure?.basisTokens === 90_000, { midB, v: readGauge(k) });
  await codex(k, [{ tokens: 99 }], { internal: true });
  check("내부 호출은 게이지를 건드리지 않는다", used(k) === 20_000, readGauge(k));
}
// ── 낡은 요청 거르기 ────────────────────────────────────────────────────────
{
  const k = "dashboard:g-stale";
  await codex(k, [{ tokens: 10_000 }]);
  let inFlight: number | null = -1, next: number | null = -1;
  await codex(k, [
    { tokens: 11_000, tool: true, during: () => saveSummary(k) },
    { tokens: 5_000, tool: true, during: () => { inFlight = used(k); } },
    { tokens: 6_000, during: () => { next = used(k); } },
  ]);
  check("요청이 날아가는 동안 접히면 그 요청만 버리고 같은 턴의 다음 요청은 받는다", inFlight === null && next === 5_000 && used(k) === 6_000, { inFlight, next, v: used(k) });
  saveSummary(k);
  check("압축 성공 직후 «—» 이고 횟수는 오른다", used(k) === null && count(k) === "2", readGauge(k));
  await wait();
  await codex(k, [{ tokens: 7_000, tool: true, during: () => clear(k) }, { tokens: 8_000 }]);
  check("턴 도중 초기화되면 그 턴의 나머지는 모두 버린다 · 새 경계는 확인된 0회", used(k) === null && count(k) === "0", readGauge(k));
  await codex(k, [{ tokens: 9_000 }]);
  check("초기화 뒤 새 턴은 받는다", used(k) === 9_000 && count(k) === "0", readGauge(k));
  // 같은 논리 턴의 폴백 — 새 어댑터가 시작한 때가 아니라 턴의 처음이 기준이다.
  await wait();
  const fell = await codex(k, [{ end: "reject", during: () => clear(k) }, { tokens: 8_800 }], {}, [CX("m-r1"), CX("m-b")]);
  check("첫 모델 요청 중 초기화 → 다음 모델로 폴백해도 지운 턴의 값은 안 뜬다", fell === "ok" && used(k) === null && count(k) === "0", { fell, v: readGauge(k) });
  await codex(k, [{ tokens: 9_000 }]);
  const db = getDb();
  for (const op of ["INSERT", "UPDATE"]) db.exec(`CREATE TRIGGER g_fail_${op} BEFORE ${op} ON context_boundaries BEGIN SELECT RAISE(ABORT, 'synthetic'); END`);
  let refused = false;
  const beforeFail = readGauge(k);
  await wait();
  await codex(k, [{ tokens: 9_100, during: () => { try { clear(k); } catch { refused = true; } } }]);
  for (const op of ["INSERT", "UPDATE"]) db.exec(`DROP TRIGGER g_fail_${op}`);
  check("초기화 저장이 실패하면 횟수·날아가던 요청이 그대로", refused && used(k) === 9_100 && count(k) === "0" && readGauge(k).seq === beforeFail.seq + 1, { refused, v: readGauge(k) });
  db.exec("CREATE TRIGGER g_fail BEFORE INSERT ON thread_summaries BEGIN SELECT RAISE(ABORT, 'synthetic'); END");
  let threw = false;
  await codex(k, [{ tokens: 9_500, during: () => { try { saveSummary(k); } catch { threw = true; } } }]);
  db.exec("DROP TRIGGER g_fail");
  check("요약 저장이 실패하면 횟수·측정·날아가던 요청이 모두 그대로", threw && used(k) === 9_500 && count(k) === "0", { threw, v: readGauge(k) });
  db.exec("CREATE TRIGGER g_fail BEFORE UPDATE ON thread_compactions BEGIN SELECT RAISE(ABORT, 'synthetic'); END");
  try { saveSummary(k); } catch { /* 함께 무른다 */ }
  db.exec("DROP TRIGGER g_fail");
  check("횟수를 못 쓰면 요약도 남지 않는다(같은 트랜잭션)", getThreadSummary(k) === undefined && count(k) === "0" && used(k) === 9_500, { s: getThreadSummary(k), v: readGauge(k) });
}
{
  // 완료를 늦게 읽는 쪽(OpenAI 스트림) — 다음 요청이 먼저 떠났어도 제 요청의 표로 판정한다.
  const k = "dashboard:g-late";
  const g = createGaugeReporter({ threadKey: k, channel: CH, requestedModel: "m", effectiveWindowTokens: () => 10 });
  const first = g.begin();
  saveSummary(k);
  const second = g.begin();
  g.finish({ inputTokens: 1 }, first);
  const dropped = used(k);
  g.finish({ inputTokens: 2 }, second);
  check("접히기 전에 보낸 요청의 완료를 다음 발송 뒤에 읽어도 버린다", dropped === null && used(k) === 2, { dropped, v: used(k) });
}
// ── OpenAI ─────────────────────────────────────────────────────────────────
{
  type M = { n?: number; tool?: boolean; model?: string; before?: () => unknown };
  let script: M[] = [];
  injectRegressionModel({
    async *getStreamedResponse() {
      const s = script.shift()!;
      await s.before?.();
      yield { type: "response_started" };
      if (!s.tool) yield { type: "output_text_delta", delta: "ok" };
      yield { type: "response_done", response: { id: "r", ...(s.model ? { providerData: { model: s.model } } : {}),
        usage: { inputTokens: s.n ?? 0, outputTokens: 1, totalTokens: 1, requests: 1 },
        output: s.tool ? [{ type: "function_call", id: "f", callId: `f${script.length}`, name: "find_skills", arguments: "{}", status: "completed" }]
          : [{ type: "message", id: "m", role: "assistant", status: "completed", content: [{ type: "output_text", text: "ok" }] }] } };
    },
    getResponse: async () => { throw Error("unexpected summary"); },
  });
  const OA: Spec = { provider: "oa", adapter: "openai", model: "m-o" };
  const oa = (k: string, s: M[], extra?: object): Promise<string> => { script = s; return run(k, [OA], extra); };
  const k = "dashboard:g-openai";
  const r = await oa(k, [{ n: 8_000, model: "real-o" }]);
  const v = readGauge(k).measure;
  check("OpenAI(Responses): 응답 모델·유효 창", r === "ok" && v?.inputTokens === 8_000 && v.model === "real-o" && v.modelConfirmed && v.basisTokens === 80_000, { r, v });
  await oa(k, [{ n: 8_100 }]);
  check("OpenAI(Chat Completions 모양): 모델은 요청한 것·미확인", readGauge(k).measure?.model === "m-o" && readGauge(k).measure?.modelConfirmed === false, readGauge(k));
  await oa(k, [{}]);
  check("OpenAI: 사용량을 안 주는 서버는 «—»", used(k) === null, readGauge(k));
  let mid: number | null = -1;
  const r2 = await oa(k, [{ n: 8_200, tool: true, before: () => saveSummary(k) }, { n: 3_000, before: () => { mid = used(k); } }]);
  check("OpenAI: 발송 뒤 저장된 접기가 있으면 그 요청만 버린다", r2 === "ok" && mid === null && used(k) === 3_000, { r2, mid, v: used(k) });
  // 발송 직전 필터 안에서 저장된 접기(턴 앞에서 기다린 요약과 같은 자리) — 그 뒤 떠난 첫 요청은 접힌 맥락이다.
  let folded = 0;
  const r3 = await oa(k, [{ n: 2_500 }], { steering: { drain: () => { if ((folded += 1) === 1) saveSummary(k); return []; }, restore: () => 0, close: () => {}, push: () => {}, stream: async function* () {} } });
  check("OpenAI: 발송 전에 끝난 접기 뒤의 첫 요청은 받는다", r3 === "ok" && folded > 0 && used(k) === 2_500, { r3, folded, v: used(k) });
  // 첫 완료를 읽기 직전에 붙잡아 둔 채 접히고 다음 요청이 떠난다 — 늦게 읽은 완료는 제 표(접히기 전)로 버려진다.
  const { StreamedRunResult } = await import("@openai/agents");
  const proto = StreamedRunResult.prototype as unknown as { [Symbol.asyncIterator]: () => AsyncIterator<unknown> };
  const read = proto[Symbol.asyncIterator];
  for (const cut of [false, true]) {
    await oa(k, [{ n: 2_000 }]);
    let release = (): void => {}, held = 0;
    const gate = new Promise<void>((r) => { release = r; });
    proto[Symbol.asyncIterator] = async function* (this: unknown) {
      for await (const ev of { [Symbol.asyncIterator]: () => read.call(this) }) {
        if ((ev as { data?: { type?: string } }).data?.type === "response_done" && (held += 1) === 1) await gate;
        yield ev;
      }
    };
    let drains = 0, atFold: number | null = -1, afterRead: number | null = -1;
    const stop = new AbortController();
    const r5 = await oa(k, [{ n: 7_700, tool: true }, { n: 2_700, before: async () => {
      release();
      await wait(20);
      afterRead = used(k);
      if (cut) { stop.abort(); throw Object.assign(new Error("aborted"), { name: "AbortError" }); }
    } }], { abortSignal: stop.signal, steering: { drain: () => { if ((drains += 1) === 2) { atFold = used(k); saveSummary(k); } return []; }, restore: () => 0, close: () => {}, push: () => {}, stream: async function* () {} } });
    proto[Symbol.asyncIterator] = read;
    check(`OpenAI: 접힌 뒤에 늦게 읽은 앞 요청의 완료는 버린다 — 다음 요청이 ${cut ? "취소되면 «—» 그대로" : "끝나면 그 값"}`, held >= 1 && atFold === 2_000 && afterRead === null && (cut ? r5 !== "ok" && used(k) === null : r5 === "ok" && used(k) === 2_700), { r5, drains, held, atFold, afterRead, v: used(k) });
  }
  await wait();
  steps = [{ end: "reject", during: () => clear(k) }];
  script = [{ n: 2_600 }];
  const r4 = await run(k, [CX("m-r2"), OA]);
  check("OpenAI 로 폴백해도 지운 턴의 값은 안 뜬다", r4 === "ok" && script.length === 0 && used(k) === null && count(k) === "0", { r4, v: readGauge(k) });
}
// ── Claude ─────────────────────────────────────────────────────────────────
type Hook = (input: Record<string, unknown>) => Promise<unknown>;
/**
 * 대본: q=요청 하나(10만) · s=시작만 · e=끝만(5만) · x=사용량 빠진 요청 · t=하위 Task 요청 · P/O=압축 훅 · B=경계 · C=훅 없는 시작 · T=모델 재개
 *  X=밖에서 할 일(취소) · F=압축 실패 · K=다른 접기 저장 · c=초기화 · Z=오류 · R=답과 결과.
 */
const claude = (threadKey: string, script: string, outside?: () => void, first: Spec[] = []): Promise<string> => {
  let id = 0;
  const fake = ({ options: o }: { options: { resume?: string; hooks: { PreCompact: [{ hooks: [Hook] }]; PostCompact: [{ hooks: [Hook] }] } } }) => (async function* () {
    const sid = o.resume ?? `${threadKey}#s`;
    const sys = { type: "system", session_id: sid };
    const ev = (event: object, parent: string | null = null) => ({ type: "stream_event", session_id: sid, parent_tool_use_id: parent, event });
    const start = (n?: number) => ({ type: "message_start", message: { id: `${script}${(id += 1)}`, model: "real-c", usage: n === undefined ? {} : { input_tokens: n, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } } });
    const stop = [{ type: "message_delta", usage: { output_tokens: 1 } }, { type: "message_stop" }];
    yield { ...sys, subtype: "init", model: "real-c" };
    for (const c of script) {
      if (c === "q") for (const e of [start(100_000), ...stop]) yield ev(e);
      if (c === "s") yield ev(start(50_000));
      if (c === "e") for (const e of stop) yield ev(e);
      if (c === "x") for (const e of [start(), ...stop]) yield ev(e);
      if (c === "t") for (const e of [start(7), ...stop]) yield ev(e, "task-1");
      if (c === "P") await o.hooks.PreCompact[0].hooks[0]({ session_id: sid, trigger: "auto" });
      if (c === "O") await o.hooks.PostCompact[0].hooks[0]({ session_id: sid, trigger: "auto", compact_summary: "abc" });
      if (c === "B") yield { ...sys, subtype: "compact_boundary", compact_metadata: { trigger: "auto", pre_tokens: 5, post_tokens: 1 } };
      if (c === "C") yield { ...sys, subtype: "status", status: "compacting" };
      if (c === "F") yield { ...sys, subtype: "status", status: null, compact_result: "failed", compact_error: "synthetic" };
      if (c === "T") yield { type: "assistant", session_id: sid, parent_tool_use_id: null, message: { id: "t", role: "assistant", model: "real-c", content: [{ type: "text", text: "" }] } };
      if (c === "X") outside?.();
      if (c === "K") saveSummary(threadKey, false);
      if (c === "c") { await wait(); clear(threadKey); }
      if (c === "Z") throw new Error("synthetic stream error");
      if (c === "R") {
        yield { type: "assistant", session_id: sid, parent_tool_use_id: null, message: { id: "m", role: "assistant", model: "real-c", content: [{ type: "text", text: "ok" }] } };
        yield { type: "result", subtype: "success", is_error: false, result: "ok", session_id: sid, num_turns: 1, modelUsage: {}, usage: { input_tokens: 10, output_tokens: 1 } };
      }
    }
  })();
  return withFakeClaudeQuery(fake as never, () => run(threadKey, [...first, { provider: "anthropic", adapter: "claude", model: "m-c" }]));
};
for (const [script, wantUsed, wantCount, why] of [
  ["qR", 100_000, "0", "요청의 모델·입력·적용 창"],
  ["qtR", 100_000, "0", "하위 Task 요청은 안 섞인다"],
  ["qxR", null, "0", "마지막 요청이 사용량을 빠뜨리면 «—»"],
  ["qPOR", null, "1", "훅 압축 성공 직후 «—» · 1회"],
  ["qPOBTseR", 50_000, "1", "훅 압축 신호가 겹쳐도 1회 · 압축 뒤 첫 요청은 받는다"],
  ["qOBTseR", 50_000, "1", "시작을 못 본 성공 훅 뒤에 경계가 와도 1회"],
  ["qCBTseR", 50_000, "1", "훅 없는 압축(경계)도 1회 · 뒤 첫 요청은 받는다"],
  ["qPOTPOTseR", 50_000, "2", "두 번 접으면 2회"],
  ["qPFR", 100_000, "0", "압축 실패는 세지 않고 값도 그대로"],
  ["qPZ", 100_000, "0+", "결과를 모르고 끝난 압축은 «더 있을 수 있음»"],
  ["Kseq", 100_000, "0", "첫 응답 전에 저장된 다른 접기 — 그 요청은 버리고 다음은 받는다"],
  ["qKseR", null, "0", "발송 뒤·첫 응답 전에 저장된 접기 — 그 요청은 버린다"],
  ["qPOKTseR", null, "1", "자기 압축 성공 뒤라도 그 사이 다른 접기가 저장됐으면 버린다"],
  ["qcqR", null, "0", "턴 도중 초기화 — 나머지는 버린다"],
  ["qcPOTR", null, "0", "초기화 뒤 지운 대화의 압축은 세지 않는다"],
  ["qRPOBseR", 100_000, "0", "첫 result 뒤 자동 턴의 훅 압축·요청은 이 턴 것이 아니다"],
  ["qRCBseR", 100_000, "0", "첫 result 뒤 자동 턴의 훅 없는 압축도 세지 않는다"],
] as const) {
  const k = `dashboard:g-claude-${script}`;
  await claude(k, script);
  const v = readGauge(k);
  check(`Claude ${script}: ${why}`, used(k) === wantUsed && count(k) === wantCount && (v.measure === null || (v.measure.model === "real-c" && v.measure.modelConfirmed && v.measure.basisTokens === 200_000)), { v, count: count(k) });
}
{
  const k = "dashboard:g-claude-fallback";
  steps = [{ tokens: 1_000 }];
  await run(k, [CX()]);
  await wait();
  steps = [{ end: "reject", during: () => clear(k) }];
  const r = await claude(k, "qPOTseR", undefined, [CX("m-r3")]);
  check("Claude 로 폴백해도 지운 턴의 값·압축은 안 뜬다", r === "ok" && used(k) === null && count(k) === "0", { r, v: readGauge(k) });
}
{
  // 추가 지시(steer)의 턴 — 첫 result 뒤라도 우리 uuid 가 달린 프레임부터는 이 답변이다.
  const k = "dashboard:g-claude-steer";
  const steering = createSteeringChannel();
  steering.push({ text: "더", raw: "더", ts: Date.now() });
  const sid = "g-steer";
  const fake = ({ prompt, options: o }: { prompt: AsyncIterable<{ uuid?: string }>; options: { hooks: { PreCompact: [{ hooks: [Hook] }]; PostCompact: [{ hooks: [Hook] }] } } }) => (async function* () {
    let uuid: string | undefined;
    void (async () => { let first = true; for await (const m of prompt) { if (first) first = false; else uuid ??= m.uuid; } })();
    const req = (id: string, n: number) => [{ type: "message_start", message: { id, model: "real-c", usage: { input_tokens: n, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } } }, { type: "message_delta", usage: { output_tokens: 1 } }, { type: "message_stop" }]
      .map((event) => ({ type: "stream_event", session_id: sid, parent_tool_use_id: null, event }));
    const say = (text: string, ids?: string[]) => ({ type: "assistant", session_id: sid, parent_tool_use_id: null, message: { id: text, role: "assistant", model: "real-c", content: [{ type: "text", text }] }, ...(ids ? { user_message_uuids: ids } : {}) });
    const end = (text: string) => ({ type: "result", subtype: "success", is_error: false, result: text, session_id: sid, num_turns: 1, modelUsage: {}, usage: { input_tokens: 1, output_tokens: 1 } });
    yield { type: "system", subtype: "init", session_id: sid, model: "real-c" };
    for (let i = 0; i < 100 && uuid === undefined; i++) await wait(2);
    yield { type: "command_lifecycle", command_uuid: uuid, state: "queued" };
    yield* req("a", 100_000); yield say("A"); yield end("A");
    yield { type: "command_lifecycle", command_uuid: uuid, state: "started" };
    yield say("B", [uuid ?? "없음"]);
    await o.hooks.PreCompact[0].hooks[0]({ session_id: sid, trigger: "auto" });
    await o.hooks.PostCompact[0].hooks[0]({ session_id: sid, trigger: "auto", compact_summary: "abc" });
    yield* req("b", 60_000);
    yield { type: "command_lifecycle", command_uuid: uuid, state: "completed" };
    yield end("B");
  })();
  const r = await withFakeClaudeQuery(fake as never, () => run(k, [{ provider: "anthropic", adapter: "claude", model: "m-c" }], { steering }));
  check("추가 지시로 이어진 턴의 요청과 압축은 이 대화 것으로 받는다", r === "ok" && used(k) === 60_000 && count(k) === "1", { r, v: readGauge(k) });
}
// ── 이력 요약의 횟수 ─────────────────────────────────────────────────────────
{
  let n = 0;
  type Reply = (nth: number) => string | Error | Promise<string>;
  const talk = (rows = 80, chars = 4_000) => {
    const tk = `dashboard:g-hist-${(n += 1)}`;
    const sid = `g-sid-${n}`;
    setContextBoundary(CH, tk, Date.now());
    indexCodexTurn({ channel: CH, threadKey: tk, claudeSessionId: sid });
    const add = (m: number): void => { for (let i = 0; i < m; i++) appendTranscript({ claudeSessionId: sid, role: i % 2 ? "assistant" : "user", content: "가".repeat(chars), ts: Date.now() + 10 + i }); };
    add(rows);
    let calls = 0;
    const fold = (reply: Reply, signal?: AbortSignal) => H.compactThreadHistory({ channel: CH, threadKey: tk, provider: `p-${tk}`, adapter: "codex", signal,
      budget: { bounded: true, capChars: 60_000, instructionsChars: 0, promptChars: 0 } as never,
      summarize: async () => { const r = await reply(calls += 1); if (r instanceof Error) throw r; return r; } })
      .then(() => H.compactHistoryAfterTurn(tk, { provider: `p-${tk}` } as never)).then(() => undefined, (e: unknown) => { console.warn("fold:", e); });
    return { tk, sid, add, fold, calls: () => calls };
  };
  const good = (): string => "요약".repeat(100);
  const a = talk();
  const from = events.length;
  await a.fold(good);
  check("여러 패스로 접어도 1회", a.calls() > 1 && count(a.tk) === "1", { calls: a.calls(), c: count(a.tk) });
  check("접기 저장은 횟수가 안 올라도 알린다(측정을 비우려고)", events.slice(from).filter((e) => e.threadKey === a.tk).length >= 1, events.slice(from).length);
  const b = talk();
  await b.fold((i) => (i === 1 ? good() : new Error("synthetic")));
  check("일부 성공 뒤 실패도 1회", b.calls() > 1 && count(b.tk) === "1", { calls: b.calls(), c: count(b.tk) });
  const c = talk();
  await c.fold(() => new Error("synthetic"));
  const s = talk();
  await s.fold(() => "짧다");
  check("실패·너무 짧은 요약은 0회", count(c.tk) === "0" && count(s.tk) === "0" && c.calls() > 0 && s.calls() > 0, [count(c.tk), count(s.tk)]);
  const x = talk();
  const ac = new AbortController();
  await x.fold(() => { ac.abort(); return new Error("aborted"); }, ac.signal);
  check("취소는 0회", count(x.tk) === "0", count(x.tk));
  const r = talk(6, 100);
  upsertThreadSummary({ threadKey: r.tk, summary: Array.from({ length: 8 }, () => "앞".repeat(8_000)).join("\n\n<!--§-->\n\n"), compactedThrough: 0 });
  await r.fold(() => "재압축".repeat(60));
  check("누적 요약 재압축만 성공해도 1회", r.calls() > 0 && count(r.tk) === "1", { calls: r.calls(), c: count(r.tk) });
  const low = upsertThreadSummary({ threadKey: a.tk, summary: "낮은 워터마크", compactedThrough: 0, countCompaction: true });
  check("저장되지 않은 요약(false)은 0회", low === false && count(a.tk) === "1", { low, c: count(a.tk) });
  const h = talk(80);
  steps = [{ tokens: 10, text: "수동 요약 ".repeat(30) }];
  const manual = await H.compactThreadNow(CH, h.tk, "m-a", "q", undefined);
  steps = [{ tokens: 10, text: "수동 요약 ".repeat(30) }];
  h.add(80);
  const manual2 = await H.compactThreadNow(CH, h.tk, "m-a", "q", undefined);
  check("수동 /compact 는 할 때마다 1회 · 요약 호출의 입력은 게이지에 안 뜬다", manual.ok && manual2.ok && count(h.tk) === "2" && used(h.tk) === null, { manual, manual2, c: count(h.tk) });
  const am = talk();
  await am.fold(good);
  const auto = count(am.tk);
  am.add(80);
  steps = [{ tokens: 10, text: "수동 요약 ".repeat(30) }];
  const manual3 = await H.compactThreadNow(CH, am.tk, "m-a", "q", undefined);
  check("자동 접기 뒤의 수동 /compact 는 별개 1회", auto === "1" && manual3.ok && count(am.tk) === "2", { auto, manual3, c: count(am.tk) });
  // 공유 구간 교차 — A 저장 → 초기화 → 같은 구간의 B 가 새 경계에서 저장
  const m = talk();
  const span = H.joinProgressSpan(m.tk, "codex");
  await m.fold((i) => (i === 1 ? good() : new Error("synthetic")));
  const before = count(m.tk);
  await wait(400);
  clear(m.tk);
  const cleared = count(m.tk);
  await wait();
  indexCodexTurn({ channel: CH, threadKey: m.tk, claudeSessionId: `${m.sid}-2` });
  for (let i = 0; i < 80; i++) appendTranscript({ claudeSessionId: `${m.sid}-2`, role: i % 2 ? "assistant" : "user", content: "나".repeat(4_000), ts: Date.now() + 10 + i });
  H.noteCompactionOutcome(m.tk, true, "", 1); // 앞 실패의 쉬는 시간을 푼다
  await m.fold(good);
  H.leaveProgressSpan(span);
  check("같은 진행 구간이라도 초기화된 새 경계의 첫 저장은 다시 1회", before === "1" && cleared === "0" && count(m.tk) === "1" && getThreadSummary(m.tk) !== undefined, { before, cleared, after: count(m.tk) });
  saveSdkSummary({ threadKey: a.tk, sessionId: "sdk", summary: "x".repeat(60), through: 1 });
  check("Claude 요약의 공용 사본 저장은 세지 않는다", count(a.tk) === "1", count(a.tk));
}
// ── 모름과 0회 · 초기화 · 가지 · 정리 ────────────────────────────────────────
{
  const old = "dashboard:g-old";
  indexCodexTurn({ channel: CH, threadKey: old, claudeSessionId: "g-old-sid" });
  appendTranscript({ claudeSessionId: "g-old-sid", role: "user", content: "예전 기록", ts: Date.now() });
  check("본 적 없는 대화는 모름", count(old) === "0+", count(old));
  await codex(old, [{ tokens: 100 }]);
  check("이미 기록이 있던 대화는 첫 턴 뒤에도 모름(0회 아님)", count(old) === "0+", count(old));
  saveSummary(old);
  check("그 뒤 센 것은 하한 «1회 이상»", count(old) === "1+", count(old));
  const from = events.length;
  await wait();
  clear("dashboard:g-never");
  const e = events.slice(from).filter((v) => v.threadKey === "dashboard:g-never");
  check("측정이 없던 대화도 초기화를 알린다 — 확인된 0회", e.length === 1 && e[0]?.compactions.exact === true && e[0].compactions.count === 0, e);
  getDb().prepare("UPDATE context_boundaries SET boundary_ts = boundary_ts + 5 WHERE thread_key = ?").run("dashboard:g-never");
  check("옛 버전에서 초기화한 대화(경계만 바뀜)는 모름", count("dashboard:g-never") === "0+", count("dashboard:g-never"));
  const fork = (parentKey: string, childKey: string, atPoint: boolean): string => {
    const now = Date.now();
    writeForkRecords({ channel: CH, parentKey, childKey, createdAt: now, parentThroughTs: now, throughTranscriptId: 1e9, throughChatId: 1e9, throughId: 1e9, ...(atPoint ? { throughTs: now } : {}), name: childKey } as never);
    return count(childKey);
  };
  const p = "dashboard:g-parent", z = "dashboard:g-zero";
  for (const key of [p, z]) await codex(key, [{ tokens: 1_000 }]);
  saveSummary(p);
  const got = [fork(p, "dashboard:g-f1", false), fork(z, "dashboard:g-f3", true), fork("dashboard:g-none", "dashboard:g-f4", false)];
  let atPoint = "";
  try { atPoint = fork(p, "dashboard:g-f2", true); } catch (err) { atPoint = (err as Error).constructor.name; }
  check("가지: 끝에서 = 부모 그대로 · 지점에서 = 확인된 0회만 잇는다(요약이 지점을 넘으면 거절) · 부모 모름 = 모름",
    JSON.stringify(got) === JSON.stringify(["1", "0", "0+"]) && ["0+", "ForkRecordRejected"].includes(atPoint), { got, atPoint });
  const db = getDb();
  const put = db.prepare("INSERT INTO thread_compactions (thread_key, boundary_ts, count, unsure, updated_at) VALUES (?, 0, 1, 0, 1)");
  for (const key of ["worker:g-dead", "agent:g-dead", "dashboard:g-keep"]) put.run(key);
  pruneInternalThreads(1_000);
  const left = (db.prepare("SELECT thread_key AS k FROM thread_compactions WHERE updated_at = 1").all() as { k: string }[]).map((v) => v.k);
  check("오래된 정리는 작업 줄만 지운다", JSON.stringify(left) === JSON.stringify(["dashboard:g-keep"]), left);
}
// ── 작업 분리와 수명 ─────────────────────────────────────────────────────────
{
  const main = "dashboard:g-main";
  const mk = (threadKey: string, kind: "worker" | "agent"): string => J.registerJob({ label: "g", task: "t", threadKey, channel: CH, channelUserId: "u", kind } as never);
  const w = mk(main, "worker");
  const a = mk(`worker:${w}`, "agent");
  await codex(main, [{ tokens: 1_000 }]);
  await codex(`worker:${w}`, [{ tokens: 2_000 }]);
  await codex(`agent:${a}`, [{ tokens: 3_000 }], {}, [CX("m-b")]);
  saveSummary(`agent:${a}`);
  await codex(`agent:${a}`, [{ tokens: 3_100 }], {}, [CX("m-b")]);
  check("메인·매니저·서브가 각자 자기 값만 갖는다(더하지 않는다)",
    JSON.stringify([used(main), used(`worker:${w}`), used(`agent:${a}`), count(main), count(`worker:${w}`), count(`agent:${a}`)]) === JSON.stringify([1_000, 2_000, 3_100, "0", "0", "1"]), { a: readGauge(`agent:${a}`), w: readGauge(`worker:${w}`) });
  await codex(`agent:${a}`, [{ tokens: 3_200, during: () => J.markDone(a, "끝") }], {}, [CX("m-b")]);
  const end = lifecycle.find((e) => e.type === "worker.done" && e.jobId === a);
  check("종료 이벤트가 확정값을 싣고, 뒤에 끝난 요청은 무시된다", end?.gauge.measure?.inputTokens === 3_100 && end.gauge.compactions.count === 1 && used(`agent:${a}`) === 3_100, { end, now: readGauge(`agent:${a}`) });
  const start = lifecycle.find((e) => e.type === "worker.started" && e.jobId === w);
  check("시작 이벤트도 같은 모양을 싣는다(측정 없음 · 횟수 모름)", start?.gauge.threadKey === `worker:${w}` && start.gauge.measure === null && start.gauge.compactions.exact === false, start);
  // 저장된 끝 — 단건 조회가 서브 좌표에서 확정값을 준다(메모리·저장 행 둘 다).
  const { handleWorkerJobs } = await loadPluginModule<{ handleWorkerJobs: (ctx: unknown) => Promise<void> }>("../../../plugins/http-bridge/routes-work.js");
  const one = async (id: string): Promise<View> => {
    let body = "";
    await handleWorkerJobs({ req: {}, res: { writeHead: () => {}, end: (s: string) => { body = s; } }, url: new URL(`http://x/worker-jobs?jobId=${id}`) });
    return (JSON.parse(body) as { gauge: View }).gauge;
  };
  const list = async (query = ""): Promise<View[]> => {
    let body = "";
    await handleWorkerJobs({ req: {}, res: { writeHead: () => {}, end: (s: string) => { body = s; } }, url: new URL(`http://x/worker-jobs${query}`) });
    return (JSON.parse(body) as { lateGauges: View[] }).lateGauges;
  };
  saveSummary(`agent:${a}`);
  check("끝난 작업의 뒤 접기는 확정된 점유율을 두고 횟수만 바로잡는다", used(`agent:${a}`) === 3_100 && count(`agent:${a}`) === "2" && readGauge(`agent:${a}`).seq > (end?.gauge.seq ?? Infinity), readGauge(`agent:${a}`));
  const live = await one(a);
  // 같은 작업의 본 턴 → 모델 전환 → 거두기 턴
  let harvest: View | undefined;
  await codex(`worker:${w}`, [{ tokens: 2_100, model: "real-a" }]);
  await claude(`worker:${w}`, "qR");
  const switched = readGauge(`worker:${w}`).measure;
  await codex(`worker:${w}`, [{ tokens: 2_200, during: () => { harvest = readGauge(`worker:${w}`); } }], {}, [CX("m-b")]);
  const last = readGauge(`worker:${w}`).measure;
  check("한 작업의 본 턴 → 모델 전환 → 거두기 턴: 언제나 마지막으로 끝난 요청의 묶음 하나",
    switched?.model === "real-c" && switched.basisTokens === 200_000 && harvest?.measure?.inputTokens === 100_000 && last?.inputTokens === 2_200 && last.model === "m-b" && last.basisTokens === 90_000, { switched, harvest, last });
  // 동시 실행 — 세 요청이 모두 떠난 뒤에야 답이 온다.
  const a2 = mk(`worker:${w}`, "agent");
  let flying = 0, open: () => void = () => {};
  const all = new Promise<void>((r) => { open = r; });
  const meet = (): Promise<void> => { if ((flying += 1) === 3) open(); return all; };
  const keys: Array<[string, string, number]> = [[main, "m-a", 5_001], [`worker:${w}`, "m-b", 5_002], [`agent:${a2}`, "m-d", 5_003]];
  for (const [, m, n] of keys) byModel.set(m, [{ tokens: n, during: meet }]);
  await Promise.all(keys.map(([key, m]) => run(key, [CX(m)])));
  byModel.clear();
  check("셋이 동시에 돌아도 섞이지 않는다", flying === 3 && keys.every(([key, , n]) => used(key) === n), keys.map(([key]) => readGauge(key)));
  // 첫 요청이 끝나기 전에 취소 — 모름에서 확인된 0회로 바뀐 것이 더 새 값으로 나간다.
  const early = mk(main, "worker");
  const born = lifecycle.find((e) => e.type === "worker.started" && e.jobId === early)?.gauge;
  const stop = new AbortController();
  await codex(`worker:${early}`, [{ cut: true, during: () => stop.abort() }], { abortSignal: stop.signal });
  J.markCancelled(early, "취소");
  const fin = lifecycle.find((e) => e.type === "worker.cancelled" && e.jobId === early)?.gauge;
  check("요청이 하나도 안 끝난 작업도 확인된 0회가 화면이 받을 순서로 나간다", born?.compactions.exact === false && fin?.compactions.exact === true && fin.compactions.count === 0 && fin.seq > born.seq, { born, fin });
  // 취소가 끊은 압축 — 결과는 종료 뒤에야 닫힌다. 횟수는 바로잡고, 압축 전 점유율은 내린다.
  for (const [script, want, wantUsed] of [["qPOXZ", "1", null], ["qPXZ", "0+", 100_000]] as const) {
    const j = mk(main, "worker");
    await claude(`worker:${j}`, script, () => J.markCancelled(j, "취소"));
    const at = lifecycle.find((e) => e.type === "worker.cancelled" && e.jobId === j)?.gauge;
    const now = readGauge(`worker:${j}`);
    check(`취소 뒤에 닫힌 압축(${script}) — 정확하다고 했던 횟수를 더 새 값으로 바로잡는다`, at?.compactions.count === 0 && at.compactions.exact && count(`worker:${j}`) === want && used(`worker:${j}`) === wantUsed && now.seq > at.seq
      && JSON.stringify(events.filter((e) => e.threadKey === `worker:${j}`).at(-1)) === JSON.stringify(now), { at, now });
  }
  // 놓친 화면이 받을 길 — 바로잡힌 좌표만, 지금 값으로 목록에 실린다.
  const late = lateGauges();
  const listed = await list();
  check("종료 뒤 바로잡힌 좌표만 목록에 실린다 — 취소가 끊은 압축·끝난 작업의 뒤 접기", late.length >= 3 && JSON.stringify(listed) === JSON.stringify(late)
    && late.every((v) => J.getJobForRead(v.threadKey.replace(/^\w+:/, ""))?.status !== "running" && JSON.stringify(v) === JSON.stringify(readGauge(v.threadKey)))
    && !late.some((v) => v.threadKey === `worker:${early}`), { late, listed });
  // 화면이 물은 끝난 카드 — 데몬이 다시 떠 메모리에 없는 좌표도 저장된 횟수로, 바로잡힌 최근 50개에서 밀린 좌표도 지금 값으로 답한다.
  getDb().prepare("INSERT INTO thread_compactions (thread_key, boundary_ts, count, unsure, updated_at) VALUES ('agent:before-restart', 0, 3, 0, 1)").run();
  const crowd = Array.from({ length: 50 }, () => mk(main, "worker"));
  for (const id of crowd) { J.markDone(id, "끝"); saveSummary(`worker:${id}`); }
  const pushed = !(await list()).some((v) => v.threadKey === `agent:${a}`);
  const asked = await list(`?gauges=${encodeURIComponent(["agent:before-restart", `agent:${a}`, main, `worker:${crowd[0]}`].join(","))}`);
  const byId = await list(`?gauges=${a}`);
  const unknown = await list("?gauges=before-restart"); // 종류를 못 찾는 jobId
  const of = (k: string): View[] => asked.filter((v) => v.threadKey === k);
  check("화면이 물은 카드의 지금 값을 준다 — 재시작 뒤 저장된 횟수 · jobId 로 물은 서브의 제 좌표 · 종류를 모르면 답하지 않음 · 최근 목록에서 밀린 것 · 중복 없음 · 대화 좌표는 안 준다", pushed
    && of("agent:before-restart")[0]?.measure === null && of("agent:before-restart")[0]?.compactions.count === 3 && of("agent:before-restart")[0]?.compactions.exact === true
    && JSON.stringify(of(`agent:${a}`)) === JSON.stringify([readGauge(`agent:${a}`)]) && of(`worker:${crowd[0]}`).length === 1 && of(main).length === 0
    && !unknown.some((v) => v.threadKey.endsWith(":before-restart")) && JSON.stringify(byId[0]) === JSON.stringify(readGauge(`agent:${a}`)), { pushed, byId: byId[0], asked: asked.slice(0, 4) });
  J.markDone(w, "끝");
  const db = getDb();
  db.exec("ALTER TABLE thread_compactions RENAME TO g_hidden");
  const blind = mk(main, "worker");
  J.markDone(blind, "끝");
  db.exec("ALTER TABLE g_hidden RENAME TO thread_compactions");
  check("횟수를 못 읽어도 작업의 시작·종료 이벤트는 나간다(모름으로)", ["worker.started", "worker.done"].every((t) => lifecycle.find((e) => e.type === t && e.jobId === blind)?.gauge.compactions.exact === false), lifecycle.filter((e) => e.jobId === blind));
  J.__resetJobsForTest();
  const stored = await one(a);
  check("단건 조회는 서브 작업의 제 좌표를 준다 — 메모리 잡·저장 행", live.threadKey === `agent:${a}` && live.measure?.inputTokens === 3_100 && live.compactions.count === 2 && JSON.stringify(stored) === JSON.stringify(live), { live, stored });
}
// ── 전달 ───────────────────────────────────────────────────────────────────
{
  const bus = getEventBus();
  const size = bus.history().length;
  const from = events.length;
  for (let i = 0; i < 1_500; i++) bus.publish({ type: CONTEXT_GAUGE_EVENT, ts: 1, transient: true, payload: { threadKey: "x" } });
  check("요청마다 나오는 이벤트가 재생 버퍼를 안 먹는다", events.length - from === 1_500 && bus.history().length === size && !bus.history().some((e) => e.type === CONTEXT_GAUGE_EVENT), { size, after: bus.history().length });
  // 상한에서 밀려난 좌표 — «없음» 이 화면이 들고 있던 값보다 새것이고, 그 뒤 측정은 그보다 더 새것이다.
  const old = "dashboard:g-evicted";
  await codex(old, [{ tokens: 1_234 }]);
  const held = readGauge(old);
  for (let i = 0; i < 1_000; i++) createGaugeReporter({ threadKey: `dashboard:g-ev-${i}`, channel: CH, requestedModel: "m", effectiveWindowTokens: () => null });
  const gone = readGauge(old);
  await codex(old, [{ tokens: 1_235 }]);
  check("밀려나면 «—» 를 더 새 순서로 주고, 다시 측정하면 그보다 새것", held.measure?.inputTokens === 1_234 && gone.measure === null && gone.seq > held.seq && readGauge(old).seq > gone.seq && used(old) === 1_235, { held, gone, now: readGauge(old) });
  const seqs = events.slice(0, from).map((e) => e.seq);
  check("순서 번호는 발행할 때마다 오른다", seqs.length > 20 && seqs.every((s, i) => i === 0 || s > (seqs[i - 1] as number)), seqs.length);
}
check("대본에 없는 Codex 요청이 한 번도 안 나갔다", unscripted === 0, unscripted);
done();
