/**
 * `job-usage-failed-received` 의 자식 — **실제 어댑터**(Codex `runOpenAiCodex` · Claude `runClaude` · OpenAI `runOpenAi`)를
 * 합성 응답으로 돌려 실제 `runRegionA` → 버스 → 잡 장부 → `formatRunInfo` 까지 통과시킨다. 모델 호출 0.
 *
 * ★왜 자식인가: `globalThis.fetch` 스텁·인증 등록·가짜 SDK·가짜 Model·시한 env 를 전역으로 바꾼다 — 스위트 프로세스에서 하면
 *  뒤 검사가 그 오염을 물려받는다(`_codex-partial-report-child` 와 같은 이유).
 * ★`fetch` 는 Codex 합성 응답만 돌려주고 그 밖의 주소는 즉시 실패한다(실제 네트워크 0).
 *
 * 출력: 마지막 줄에 JSON `{ scenarios: { [이름]: { usage, info, events, calls } } }`.
 */
// 무진전 재개를 빨리 — 모듈 최상위 상수라 import 전에.
process.env.CODEX_NO_PROGRESS_MS = "400";
process.env.CODEX_STALL_BACKOFF_MS = "10";
process.env.ANTHROPIC_API_KEY = "regression-fake-key";
process.env.OPENAI_API_KEY = "sk-regression-not-a-key";

import { mkdtempSync } from "node:fs";
import path from "node:path";
import { assertIsolated, fakeNetwork } from "./_framework.js";

const enc = new TextEncoder();
const sse = (events: unknown[]): string => events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join("");
const okStream = (events: unknown[]): Response =>
  new Response(new ReadableStream<Uint8Array>({ start(c) { c.enqueue(enc.encode(sse(events))); c.close(); } }), { status: 200 });
/** 이벤트를 준 **다음 읽기**에서 끊긴다(undici 모양). */
const cutStream = (events: unknown[]): Response => {
  let pulls = 0;
  return new Response(new ReadableStream<Uint8Array>({
    pull(c) {
      pulls += 1;
      if (pulls === 1 && events.length > 0) { c.enqueue(enc.encode(sse(events))); return; }
      c.error(new TypeError("terminated", { cause: Object.assign(new Error("other side closed"), { code: "UND_ERR_SOCKET" }) }));
    },
  }), { status: 200 });
};
/** 아무것도 안 보내고 매달린다 — 무진전 재개 대상. abort 되면 끊긴다. */
const stallStream = (signal: AbortSignal | undefined): Response =>
  new Response(new ReadableStream<Uint8Array>({
    start(c) {
      const stop = (): void => { try { c.error(signal?.reason ?? new Error("aborted")); } catch { /* 이미 닫힘 */ } };
      if (signal?.aborted === true) stop();
      else signal?.addEventListener("abort", stop, { once: true });
    },
  }), { status: 200 });
const usageOf = (input: number, output: number, cached?: number) => ({
  input_tokens: input, output_tokens: output, ...(cached !== undefined ? { input_tokens_details: { cached_tokens: cached } } : {}),
});
const completed = (id: string, input: number, output: number, cached?: number): unknown =>
  ({ type: "response.completed", response: { id, output: [], usage: usageOf(input, output, cached) } });
const toolCall = (cid: string): unknown[] => {
  const a = JSON.stringify({ path: "nope.txt" });
  return [
    { type: "response.output_item.added", item: { type: "function_call", id: `fc_${cid}`, call_id: cid, name: "regr_probe_read" } },
    { type: "response.function_call_arguments.delta", delta: a },
    { type: "response.output_item.done", item: { type: "function_call", id: `fc_${cid}`, call_id: cid, name: "regr_probe_read", arguments: a } },
  ];
};
const text = (t: string): unknown => ({ type: "response.output_text.delta", delta: t });

/** 자체 시한 — 변이·대본 실수로 매달리면 지금까지의 결과와 함께 끝낸다(스위트가 멈추지 않게). */
let partial: Record<string, unknown> = {};
let current = "";
setTimeout(() => {
  console.log(JSON.stringify({ harnessError: `timeout in ${current}`, scenarios: partial }));
  process.exit(1);
}, 90_000); // unref 하지 않는다 — 할 일 없이 매달린 약속도 이 시한이 잡는다.

const main = async (): Promise<void> => {
  assertIsolated();
  process.env.TIGUCLAW_HOME = mkdtempSync(path.join(process.env.TIGUCLAW_HOME!, "usage-failed-"));
  type Step = (body: { model?: string }, signal: AbortSignal | undefined) => Response | Promise<Response>;
  /** 후보(모델)별 대본 — 폴백에서 앞 후보가 뒤 후보의 응답을 먹지 않게. */
  let codexScript: Record<string, Step[]> = {};
  let codexCalls = 0;
  (globalThis as unknown as { fetch: unknown }).fetch = fakeNetwork(async (url: unknown, init?: { body?: unknown; signal?: AbortSignal }): Promise<Response> => {
    if (!String(url).includes("/responses")) throw new Error(`REGRESSION_NETWORK_BLOCKED ${String(url)}`);
    codexCalls += 1;
    const body = JSON.parse(String(init?.body ?? "{}")) as { model?: string };
    const step = codexScript[body.model ?? ""]?.shift();
    // 대본이 끝나면 재시도 없는 거부(400) — 실패 시나리오가 재시도·이어 쓰기로 길어지지 않게.
    if (step === undefined) return new Response(JSON.stringify({ error: { message: "regression bad request" } }), { status: 400 });
    return step(body, init?.signal);
  });
  const { initStore } = await import("../../store/sessions.js");
  initStore();
  const { registerAuthProvider } = await import("../../core/llm-runtime/auth-registry.js");
  registerAuthProvider({ provider: "codex", getAccessToken: async () => "regression-fake-token" });
  const { getEventBus } = await import("../../core/eventbus.js");
  const { runRegionA } = await import("../../core/llm-runtime/index.js");
  const { withFakeClaudeQuery } = await import("../../core/llm-runtime/adapters/claude-agent-sdk.js");
  const { injectRegressionModel } = await import("../../core/llm-runtime/regression-model-guard.js");
  const { UserCancelledError } = await import("../../core/steering.js");
  const W = await import("../../core/worker-jobs.js");

  const events: Array<{ type: string; threadKey?: string; entries?: number; input?: number; last?: unknown; spend?: unknown; unreported?: unknown; hasFallback?: unknown; message?: string }> = [];
  getEventBus().subscribe((e) => {
    if (e.type !== "llm.turn_done" && e.type !== "llm.turn_error" && e.type !== "llm.turn_cancelled") return;
    const p = e.payload as Record<string, unknown>;
    const entries = Array.isArray(p.requestUsageEntries) ? p.requestUsageEntries as Array<{ inputTokens?: number }> : undefined;
    events.push({
      type: e.type, threadKey: p.threadKey as string,
      ...(entries !== undefined ? { entries: entries.length, input: entries.reduce((s, x) => s + (x.inputTokens ?? 0), 0) } : {}),
      // 완료 턴의 마지막 호출 값·턴 실비용·미확인 전송 — 실린 경우만(«마지막 호출 위장» 판정용).
      ...(e.type === "llm.turn_done" ? {
        ...(p.inputTokens !== undefined ? { last: p.inputTokens } : {}),
        ...(p.spend !== undefined ? { spend: p.spend } : {}),
        ...(p.unreportedRequests !== undefined ? { unreported: p.unreportedRequests } : {}),
      } : {}),
      ...(e.type === "llm.turn_error" ? { hasFallback: p.hasFallback, message: String(p.message ?? "").slice(0, 80) } : {}),
    });
  });

  type Spec = { adapter: "codex-oauth" | "claude" | "openai"; model: string; provider?: string };
  const turn = async (threadKey: string, pool: Spec[], signal?: AbortSignal): Promise<string> => {
    try {
      const r = await runRegionA({
        text: "x", threadKey, channel: "cli", cwd: process.env.TIGUCLAW_HOME!, toolPolicy: { mode: "none" },
        systemPromptOverride: "fixture", workerDepth: 1, ...(signal ? { abortSignal: signal } : {}),
      } as never, { chain: [pool as never] });
      return `ok:${String((r as { text?: string }).text ?? "").slice(0, 40)}`;
    } catch (e) {
      return `threw:${e instanceof Error ? e.name : String(e)}`;
    }
  };
  const results: Record<string, unknown> = {};
  partial = results;
  const record = (name: string, jobId: string, outcomes: string[], calls: number): void => {
    const job = W.getJobForRead(jobId);
    results[name] = {
      outcomes, calls,
      usage: structuredClone(W.getJob(jobId)?.usage ?? null),
      info: job === undefined ? "" : W.formatRunInfo(job).split("\n").filter((l) => l.includes("사용량") || l.includes("폴백")).join("\n"),
      events: events.filter((e) => e.threadKey === `worker:${jobId}`),
    };
  };
  const mk = (label: string): string => (current = label,
    W.registerJob({ label, task: "synthetic", threadKey: "dashboard:usage-failed", channel: "dashboard", channelUserId: "u" }));
  const CX = (model: string): Spec => ({ adapter: "codex-oauth", model });

  // ── Codex ──────────────────────────────────────────────────────────────────
  const codex = async (name: string, script: Record<string, Step[]>, pool: Spec[], turns = 1, abortAt?: { ac: AbortController }): Promise<void> => {
    const id = mk(name);
    codexScript = script;
    codexCalls = 0;
    const outs: string[] = [];
    for (let i = 0; i < turns; i++) outs.push(await turn(`worker:${id}`, pool, abortAt?.ac.signal));
    record(name, id, outs, codexCalls);
    codexScript = {};
  };
  // C1 실패 — 요청 1 완료(사용량 보고) 뒤 요청 2 가 끊김
  await codex("codex-fail-received", { "gpt-a": [
    () => okStream([...toolCall("c1"), completed("r1", 1000, 50, 400)]),
    () => cutStream([text("쓰던 중 ")]),
  ] }, [CX("gpt-a")]);
  // C1b 실패 — 캐시를 보고하지 않은 요청 1 완료 뒤 요청 2 거부(400) → 캐시 합계는 미보고로
  await codex("codex-fail-received-nocache", { "gpt-a": [
    () => okStream([...toolCall("c1"), completed("r1", 600, 20)]),
  ] }, [CX("gpt-a")]);
  // C1c 같은 요청 — 완료 이벤트(사용량 보고)를 받은 **그 요청**의 다음 읽기에서 끊김 → 재전송도 거부(400) → 실패. 그 요청 몫이 한 번.
  await codex("codex-cut-after-completed-fail", { "gpt-a": [
    () => cutStream([completed("r1", 1000, 50, 400)]),
  ] }, [CX("gpt-a")]);
  // C1d 같은 요청 — 완료 이벤트 뒤 끊김 → 같은 요청 재전송 성공. 끊긴 요청 몫과 재전송 몫이 각각 한 번.
  await codex("codex-cut-after-completed-retry", { "gpt-a": [
    () => cutStream([completed("r1", 1000, 50, 400)]),
    () => okStream([text("끝"), completed("r2", 1100, 60, 900)]),
  ] }, [CX("gpt-a")]);
  // C1d' 같은 요청 — 완료 이벤트 뒤 끊김 → 재전송은 성공했지만 **사용량을 보고하지 않음**. 끊긴 요청 몫은 남고, 재전송은 «전송 미확인»,
  //  끊긴 요청 값을 마지막 호출로 내지 않는다(`lastCallUnknown`).
  await codex("codex-cut-after-completed-retry-nousage", { "gpt-a": [
    () => cutStream([completed("r1", 1000, 50, 400)]),
    () => okStream([text("끝"), { type: "response.completed", response: { id: "r2", output: [] } }]),
  ] }, [CX("gpt-a")]);
  // C1d'' 같은 모양 — 끊긴 요청이 **입력 0** 을 보고(출력 30 / 명시 0·0). 보고된 값이므로 그 요청 몫이 한 번 들어가고 턴은 미보고가 아니다.
  for (const [name, output] of [["codex-cut-zero-input-retry-nousage", 30], ["codex-cut-zeros-retry-nousage", 0]] as const) {
    await codex(name, { "gpt-a": [
      () => cutStream([completed("r1", 0, output)]),
      () => okStream([text("끝"), { type: "response.completed", response: { id: "r2", output: [] } }]),
    ] }, [CX("gpt-a")]);
  }
  // 대조 — 사용량을 한 번도 보고하지 않은 성공 턴(보고된 요청 0)은 계속 미보고 턴이다.
  await codex("codex-ok-nousage", { "gpt-a": [
    () => okStream([text("끝"), { type: "response.completed", response: { id: "r1", output: [] } }]),
  ] }, [CX("gpt-a")]);
  // C1e 같은 요청 — 완료 이벤트 뒤 같은 스트림의 보고 실패(`error`, 재전송 없는 결정적 거부) → 실패. 보고 실패로 던져도 그 요청 몫이 한 번.
  //  (재전송 갈래는 백오프 1초가 이 자식의 무진전 시한 400ms 를 넘어 여기서 못 본다 — 같은 catch 를 지나므로 수집 지점은 같다.)
  await codex("codex-error-after-completed-fail", { "gpt-a": [
    () => okStream([completed("r1", 1000, 50, 400), { type: "error", error: { code: "invalid_request_error", message: "rejected" } }]),
  ] }, [CX("gpt-a")]);
  // C2 실패 — 완료된 요청 없음
  await codex("codex-fail-none", { "gpt-a": [() => cutStream([text("쓰던 중 ")])] }, [CX("gpt-a")]);
  // C3 성공 → 실패(수신분 있음) — 두 턴
  await codex("codex-ok-then-fail", { "gpt-a": [
    () => okStream([text("끝"), completed("r1", 700, 10, 100)]),
    () => okStream([...toolCall("c2"), completed("r2", 500, 20, 0)]),
  ] }, [CX("gpt-a")], 2);
  // C4 폴백 — 후보 a: 요청 완료(사용량 보고)했지만 빈 답 → 다음 후보 b 성공
  await codex("codex-fallback-received", {
    "gpt-a": [() => okStream([completed("ra1", 300, 5, 0)])],
    "gpt-b": [() => okStream([text("b 답"), completed("rb", 2000, 30, 1000)])],
  }, [CX("gpt-a"), CX("gpt-b")]);
  // C4b 빈 답 폴백 — 후보 a 의 요청이 모두 완료(각 100)됐지만 끝내 빈 답(«final response text was empty» 갈래) → b 성공.
  //  잡 좌표(worker:/agent:)는 빈 답에 자동 이어가기를 해서 이 갈래에 닿지 않는다 — 대화 좌표에서 퍼사드 이벤트로 본다.
  {
    codexScript = {
      "gpt-a": Array.from({ length: 8 }, (_, i) => () => okStream([completed(`re${i}`, 100, 1, 0)])),
      "gpt-b": [() => okStream([text("b 답"), completed("rb", 2000, 30, 1000)])],
    };
    codexCalls = 0;
    current = "codex-empty-fallback";
    const tk = "cli:usage-failed-empty";
    let o: string;
    try {
      const r = await runRegionA({ text: "x", threadKey: tk, channel: "cli", cwd: process.env.TIGUCLAW_HOME!, toolPolicy: { mode: "none" },
        systemPromptOverride: "fixture" } as never, { chain: [[CX("gpt-a"), CX("gpt-b")] as never] });
      o = `ok:${String((r as { text?: string }).text ?? "").slice(0, 40)}`;
    } catch (e) { o = `threw:${e instanceof Error ? e.name : String(e)}`; }
    results["codex-empty-fallback"] = { outcomes: [o], calls: codexCalls, usage: null, info: "",
      events: events.filter((e) => e.threadKey === tk), leftA: codexScript["gpt-a"]?.length ?? 0 };
    codexScript = {};
  }
  // C5 내부 재시도 — 요청 1 완료 뒤 요청 2 가 502 → 전송 재시도 성공(같은 요청 재전송)
  await codex("codex-transport-retry", { "gpt-a": [
    () => okStream([...toolCall("c1"), completed("r1", 1000, 50, 400)]),
    () => new Response("bad gateway", { status: 502 }),
    () => okStream([text("끝"), completed("r2", 1100, 60, 900)]),
  ] }, [CX("gpt-a")]);
  // C6 내부 재시도 — 요청 2 가 무진전 → 같은 본문 재개 성공
  await codex("codex-stall-resume", { "gpt-a": [
    () => okStream([...toolCall("c1"), completed("r1", 1000, 50, 400)]),
    (_b, signal) => stallStream(signal),
    () => okStream([text("끝"), completed("r2", 1100, 60, 900)]),
  ] }, [CX("gpt-a")]);
  // C7 진행 중 잡 취소 — 요청 1 완료 뒤 요청 2 도중
  {
    const ac = new AbortController();
    let jobRef = "";
    const id = mk("codex-cancel-received");
    jobRef = id;
    codexScript = { "gpt-a": [
      () => okStream([...toolCall("c1"), completed("r1", 1000, 50, 400)]),
      (_b, signal) => { W.cancelJob(jobRef); ac.abort(new W.WorkerCancelledError()); return stallStream(signal); },
    ] };
    codexCalls = 0;
    const o = await turn(`worker:${id}`, [CX("gpt-a"), CX("gpt-b")], ac.signal);
    record("codex-cancel-received", id, [o], codexCalls);
  }
  // C8 /stop — 요청 1 완료 뒤 요청 2 도중
  {
    const ac = new AbortController();
    const id = mk("codex-stop-received");
    codexScript = { "gpt-a": [
      () => okStream([...toolCall("c1"), completed("r1", 1000, 50, 400)]),
      (_b, signal) => { ac.abort(new UserCancelledError()); return stallStream(signal); },
    ] };
    codexCalls = 0;
    const o = await turn(`worker:${id}`, [CX("gpt-a")], ac.signal);
    record("codex-stop-received", id, [o], codexCalls);
  }
  // C9 진행 중 잡 취소 — 완료 요청 없음
  {
    const ac = new AbortController();
    const id = mk("codex-cancel-none");
    codexScript = { "gpt-a": [(_b, signal) => { W.cancelJob(id); ac.abort(new W.WorkerCancelledError()); return stallStream(signal); }] };
    codexCalls = 0;
    const o = await turn(`worker:${id}`, [CX("gpt-a")], ac.signal);
    record("codex-cancel-none", id, [o], codexCalls);
  }

  // ── Claude(가짜 SDK 스트림) ─────────────────────────────────────────────────
  type Frame = Record<string, unknown>;
  const ev = (e: unknown): Frame => ({ type: "stream_event", parent_tool_use_id: null, event: e });
  const req = (id: string, input: number, read: number, write: number, output: number): Frame[] => [
    ev({ type: "message_start", message: { id, model: "claude-fake", usage: { input_tokens: input, cache_read_input_tokens: read, cache_creation_input_tokens: write, output_tokens: 1 } } }),
    // 실제 API 의 message_delta 는 입력·캐시 칸도 다시 싣는다(최종값).
    ev({ type: "message_delta", usage: { input_tokens: input, cache_read_input_tokens: read, cache_creation_input_tokens: write, output_tokens: output } }),
    ev({ type: "message_stop" }),
  ];
  const init = (): Frame => ({ type: "system", subtype: "init", session_id: "sess-fake", model: "claude-fake" });
  const say = (t: string): Frame => ({ type: "assistant", session_id: "sess-fake", parent_tool_use_id: null, message: { role: "assistant", model: "claude-fake", content: [{ type: "text", text: t }] } });
  const done = (t: string): Frame => ({ type: "result", subtype: "success", is_error: false, result: t, num_turns: 1, session_id: "sess-fake", modelUsage: {}, usage: { input_tokens: 1, output_tokens: 1 } });
  type ClaudeScript = (ctl: { signal?: AbortSignal }) => AsyncGenerator<Frame>;
  let claudeScripts: ClaudeScript[] = [];
  let claudeCalls = 0;
  const fakeQuery = ((args: { prompt: unknown; options?: { abortController?: AbortController } }) => {
    claudeCalls += 1;
    const script = claudeScripts.shift();
    const prompt = args.prompt as AsyncIterable<unknown> | string;
    const it = typeof prompt === "string" ? undefined : prompt[Symbol.asyncIterator]();
    return (async function* () {
      if (it !== undefined) await it.next();
      if (script === undefined) throw new Error("REGRESSION_SCRIPT_EXHAUSTED");
      yield* script({ signal: args.options?.abortController?.signal });
    })();
  }) as never;
  const CL = (model: string): Spec => ({ adapter: "claude", model });
  const claude = async (name: string, scripts: ClaudeScript[], pool: Spec[], signal?: AbortSignal, pre?: (id: string) => void): Promise<void> => {
    const id = mk(name);
    pre?.(id);
    claudeScripts = scripts;
    claudeCalls = 0;
    const o = await withFakeClaudeQuery(fakeQuery, () => turn(`worker:${id}`, pool, signal));
    record(name, id, [o], claudeCalls);
    claudeScripts = [];
  };
  await claude("claude-fail-received", [async function* () {
    yield init(); yield* req("m1", 100, 800, 50, 40); yield say("부분");
    throw new Error("claude transport terminated");
  }], [CL("claude-a")]);
  // 자리값 대조 — `message_delta` 가 출력만 싣고 입력 칸이 없으면 마지막 호출 입력이 자리값 0 이 된다. 요청 원장(message_start 입력 950)은 보고값이다.
  //  턴 비용은 자리값 0 이 아니라 보고된 원장 몫(950)이어야 한다.
  await claude("claude-ok-placeholder-last", [async function* () {
    yield init();
    yield ev({ type: "message_start", message: { id: "m1", model: "claude-fake", usage: { input_tokens: 100, cache_read_input_tokens: 800, cache_creation_input_tokens: 50, output_tokens: 1 } } });
    yield ev({ type: "message_delta", usage: { output_tokens: 40 } });
    yield ev({ type: "message_stop" });
    yield say("끝"); yield done("끝");
  }], [CL("claude-a")]);
  await claude("claude-fail-none",[async function* () { yield init(); throw new Error("claude transport terminated"); }], [CL("claude-a")]);
  await claude("claude-fallback-received", [
    async function* () { yield init(); yield* req("ma", 100, 800, 50, 40); throw new Error("claude transport terminated"); },
    async function* () { yield init(); yield* req("mb", 200, 900, 0, 30); yield say("b 답"); yield done("b 답"); },
  ], [CL("claude-a"), CL("claude-b")]);
  {
    const ac = new AbortController();
    let jid = "";
    await claude("claude-cancel-received", [async function* (ctl) {
      yield init(); yield* req("m1", 100, 800, 50, 40);
      W.cancelJob(jid); ac.abort(new W.WorkerCancelledError());
      await new Promise((r) => setTimeout(r, 20));
      if (ctl.signal?.aborted) throw Object.assign(new Error("aborted"), { name: "AbortError" });
      yield say("안 나와야 한다");
    }], [CL("claude-a"), CL("claude-b")], ac.signal, (id) => { jid = id; });
  }

  // Claude 가 중단에 던지지 않고 스트림을 조용히 끝냄(«조용한 종결» 승격 갈래)
  {
    const ac = new AbortController();
    let jid = "";
    await claude("claude-cancel-silent", [async function* () {
      yield init(); yield* req("m1", 100, 800, 50, 40);
      W.cancelJob(jid); ac.abort(new W.WorkerCancelledError());
    }], [CL("claude-a"), CL("claude-b")], ac.signal, (id) => { jid = id; });
  }

  // ── 부모(Claude)·자식(Codex)이 **같은 중단 사유 객체**로 동시에 끝남 — 한쪽 몫이 다른 쪽 합계로 새면 안 된다 ──
  {
    const ac = new AbortController();
    const reason = new UserCancelledError();
    const parent = mk("parent-claude-shared-stop");
    const child = mk("child-codex-shared-stop");
    let ready = 0;
    const arm = (): void => { ready += 1; if (ready === 2) ac.abort(reason); };
    const untilAborted = async (): Promise<void> => { while (!ac.signal.aborted) await new Promise((r) => setTimeout(r, 5)); };
    codexScript = { "gpt-a": [
      () => okStream([...toolCall("c1"), completed("r1", 1000, 50, 400)]),
      (_b, signal) => { arm(); return stallStream(signal); },
    ] };
    claudeScripts = [async function* () {
      yield init(); yield* req("mp", 100, 800, 50, 40); arm();
      await untilAborted();
      throw Object.assign(new Error("aborted"), { name: "AbortError" });
    }];
    codexCalls = 0; claudeCalls = 0;
    current = "shared-stop";
    const [po, co] = await withFakeClaudeQuery(fakeQuery, () => Promise.all([
      turn(`worker:${parent}`, [CL("claude-a")], ac.signal),
      turn(`worker:${child}`, [CX("gpt-a")], ac.signal),
    ]));
    record("shared-stop-parent", parent, [po], claudeCalls);
    record("shared-stop-child", child, [co], codexCalls);
    codexScript = {}; claudeScripts = [];
  }

  // ── OpenAI(가짜 Model, 실제 SDK 루프) ────────────────────────────────────────
  type Req = { signal?: AbortSignal };
  let oaiScripts: Array<(req: Req) => AsyncGenerator<unknown>> = [];
  let oaiCalls = 0;
  const oaiUsage = (input: number, output: number, cached: number) =>
    ({ inputTokens: input, outputTokens: output, totalTokens: input + output, requests: 1, inputTokensDetails: { cached_tokens: cached } });
  const fcall = (n: number) => ({ type: "function_call", id: `fc${n}`, callId: `c${n}`, name: "regr_probe_read", arguments: "{}", status: "completed" });
  injectRegressionModel({
    getResponse: async () => { throw new Error("non-stream not used"); },
    getStreamedResponse: (req: Req) => {
      oaiCalls += 1;
      const s = oaiScripts.shift();
      if (s === undefined) return (async function* () { throw new Error("REGRESSION_SCRIPT_EXHAUSTED"); })();
      return s(req);
    },
  });
  const OA = (model: string): Spec => ({ adapter: "openai", model, provider: "openai" });
  const openai = async (name: string, scripts: Array<(req: Req) => AsyncGenerator<unknown>>, pool: Spec[]): Promise<void> => {
    const id = mk(name);
    oaiScripts = scripts;
    oaiCalls = 0;
    const o = await turn(`worker:${id}`, pool);
    record(name, id, [o], oaiCalls);
    oaiScripts = [];
  };
  await openai("openai-fail-received", [
    async function* () { yield { type: "response_done", response: { id: "o1", usage: oaiUsage(1000, 50, 400), output: [fcall(1)] } }; },
    async function* () { yield { type: "output_text_delta", delta: "쓰던 중" }; throw new TypeError("terminated"); },
  ], [OA("o-a")]);
  await openai("openai-fail-none", [async function* () { throw new TypeError("terminated"); }], [OA("o-a")]);
  // 같은 요청 — 완료 이벤트(사용량 보고)를 준 그 스트림이 이어서 끊김. SDK 는 완료 이벤트에서 상태에 더하므로 그 몫이 한 번.
  await openai("openai-cut-after-done", [
    async function* () { yield { type: "response_done", response: { id: "o1", usage: oaiUsage(1000, 50, 400), output: [] } }; throw new TypeError("terminated"); },
  ], [OA("o-a")]);
  // 자리값 대조 — 공급자가 사용량을 싣지 않은 성공. SDK 는 이를 0·0 자리값(`new Usage({ requests: 1 })` 모양)으로 두고 요청 원장에 넣지 않는다 → 계속 미보고 턴.
  await openai("openai-ok-nousage", [
    async function* () {
      yield { type: "response_done", response: { id: "o1", usage: { requests: 1, inputTokens: 0, outputTokens: 0, totalTokens: 0 }, output: [{ type: "message", id: "m1", role: "assistant", status: "completed", content: [{ type: "output_text", text: "끝" }] }] } };
    },
  ], [OA("o-a")]);
  // 같은 자리값을 Responses 모델 모양으로 — usage 가 없어도 0·0 요청 항목을 단다(`toRequestUsageEntry`). 그 항목을 보고로 세면 안 된다.
  await openai("openai-ok-placeholder-entry", [
    async function* () {
      yield { type: "response_done", response: { id: "o1",
        usage: { requests: 1, inputTokens: 0, outputTokens: 0, totalTokens: 0, requestUsageEntries: [{ inputTokens: 0, outputTokens: 0, totalTokens: 0, inputTokensDetails: {}, outputTokensDetails: {}, endpoint: "responses.create" }] },
        output: [{ type: "message", id: "m1", role: "assistant", status: "completed", content: [{ type: "output_text", text: "끝" }] }] } };
    },
  ], [OA("o-a")]);
  // 명시 0·0 — 공급자가 사용량을 **보고**했고 값이 0 (캐시 0 상세가 실림). Responses 모델은 그 상세를 요청 항목에 남긴다 → 보고된 요청 1회(2026-12-22 usage5 r5).
  const oaiZero = { requests: 1, inputTokens: 0, outputTokens: 0, totalTokens: 0, inputTokensDetails: { cached_tokens: 0 },
    requestUsageEntries: [{ inputTokens: 0, outputTokens: 0, totalTokens: 0, inputTokensDetails: { cached_tokens: 0 }, outputTokensDetails: {}, endpoint: "responses.create" }] };
  const oaiMsg = [{ type: "message", id: "m1", role: "assistant", status: "completed", content: [{ type: "output_text", text: "끝" }] }];
  await openai("openai-ok-zero-reported", [
    async function* () { yield { type: "response_done", response: { id: "o1", usage: oaiZero, output: oaiMsg } }; },
  ], [OA("o-a")]);
  // 같은 명시 0·0 요청이 완료된 뒤 시도가 실패(도구 호출 거부 — `openai-fail-received` 와 같은 갈래). 그 요청은 수신 원장에 남는다.
  await openai("openai-fail-zero-reported", [
    async function* () { yield { type: "response_done", response: { id: "o1", usage: oaiZero, output: [fcall(1)] } }; },
  ], [OA("o-a")]);

  console.log(JSON.stringify({ scenarios: results }));
};

void main().then(() => process.exit(0), (e: unknown) => {
  console.log(JSON.stringify({ harnessError: e instanceof Error ? e.stack ?? e.message : String(e) }));
  process.exit(1);
});
