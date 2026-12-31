/**
 * 자식 프로브 — «현재 세션 컨텍스트» 의 실제 어댑터·HTTP 경로 (부모 `session-context-widget.ts`). 결과는 JSON 한 줄.
 *
 * `adapters`: 실제 `runRegionA` → 실제 Codex(가짜 네트워크)·OpenAI(회귀 Model)·Claude(가짜 SDK). 모델 호출 0.
 *  - 요청 **도중** 설정을 바꿔도 기록은 그 요청이 쓴 창·압축 기준(어댑터 출력 `contextPolicy`)이다 — 응답 뒤 재조회 금지(D1).
 *  - Claude 가 풀 표기와 다른 모델명을 보고해도 창은 요청 때 키로 정한 값이다(D1).
 *  - Codex·OpenAI 는 발동 조건을 글자로 싣는다(D4). Claude SDK 자체 압축 성공은 측정을 무효로 한다(D3) — 실패는 아니다.
 * `bridge`: 실제 브리지·대시보드 프록시를 이 프로세스에 띄워 `/session-context` 의 권한·검증·최소 응답을 본다(T2).
 * (포트를 열고 홈·전역 fetch 를 바꾸므로 자식에서만 한다.)
 */
import { mkdtempSync, writeFileSync } from "node:fs";
import path from "node:path";
import { assertIsolated, fakeNetwork, loadPluginModule } from "./_framework.js";
import { freePort } from "./_probe-helpers.js";

assertIsolated();
process.env.TIGUCLAW_DISABLE_ENV_FILE = "1";
const home = mkdtempSync(path.join(process.env.TIGUCLAW_HOME!, "session-context-"));
process.env.TIGUCLAW_HOME = home;
const mode = process.argv[2];
const SETTINGS = path.join(home, "settings.json");

const { initStore } = await import("../../store/sessions.js");
initStore();
const { getEventBus } = await import("../../core/eventbus.js");
const { readSessionContext, recordSessionContext, SESSION_CONTEXT_EVENT } = await import("../../core/session-context.js");
const seen: Array<{ key: string; context: unknown }> = [];
getEventBus().subscribe((e) => {
  if (e.type !== SESSION_CONTEXT_EVENT) return;
  const p = e.payload as { threadKey: string; context: unknown };
  seen.push({ key: p.threadKey, context: p.context });
});
const ctxOf = (k: string): any => readSessionContext(k).context;
const out: Record<string, unknown> = {};

if (mode === "adapters") {
  process.env.ANTHROPIC_API_KEY = "regression-fake-key";
  const settings = (limits: Record<string, unknown>) =>
    writeFileSync(SETTINGS, JSON.stringify({ models: {
      providers: { "sc-oa": { adapter: "openai", apiKeyEnv: null, baseURL: "http://127.0.0.1:1/v1" } },
      limits,
    } }));
  const BEFORE = {
    "codex:fixture": { compactWindowTokens: 150_000, keepPercent: 40 },
    "sc-oa:fixture": { compactWindowTokens: 120_000, keepPercent: 30 },
    "anthropic:claude-fixture": { autoCompactWindow: 300_000 },
  };
  // 요청 도중 바뀐 설정 — 기록이 이 값을 보이면 응답 뒤 다시 읽은 것이다.
  const AFTER = {
    "codex:fixture": { compactWindowTokens: 9_999, keepPercent: 10 },
    "sc-oa:fixture": { compactWindowTokens: 8_888, keepPercent: 11 },
    "anthropic:claude-fixture": { autoCompactWindow: 7_777 },
  };
  settings(BEFORE);

  const { registerAuthProvider } = await import("../../core/llm-runtime/auth-registry.js");
  registerAuthProvider({ provider: "codex", getAccessToken: async () => "synthetic" });
  // Codex — 가짜 네트워크. 응답을 만들기 **전에** 설정을 바꾼다.
  globalThis.fetch = fakeNetwork(async () => {
    settings(AFTER);
    const item = { type: "message", id: "m", role: "assistant", status: "completed", phase: "final_answer", content: [{ type: "output_text", text: "ok" }] };
    return new Response([
      { type: "response.output_item.added", output_index: 0, item },
      { type: "response.output_text.delta", delta: "ok" },
      { type: "response.output_item.done", output_index: 0, item },
      { type: "response.completed", response: { id: "synthetic", status: "completed", output: [], usage: { input_tokens: 4_321, output_tokens: 2 } } },
    ].map((e) => `data: ${JSON.stringify(e)}\n\n`).join(""));
  });
  const { injectRegressionModel } = await import("../../core/llm-runtime/regression-model-guard.js");
  injectRegressionModel({
    async *getStreamedResponse() {
      settings(AFTER);
      yield { type: "response_started" };
      yield { type: "output_text_delta", delta: "ok" };
      yield { type: "response_done", response: { id: "r", usage: { inputTokens: 5_432, outputTokens: 1, totalTokens: 5_433, requests: 1 },
        output: [{ type: "message", id: "m", role: "assistant", status: "completed", content: [{ type: "output_text", text: "ok" }] }] } };
    },
    getResponse: async () => { throw Error("unexpected summary"); },
  });
  const { runRegionA } = await import("../../core/llm-runtime/index.js");
  const { withFakeClaudeQuery } = await import("../../core/llm-runtime/adapters/claude-agent-sdk.js");
  const run = (threadKey: string, spec: { provider: string; adapter: string; model: string }) =>
    runRegionA({ text: "q", cwd: home, threadKey, channel: "cli", extraMcpServers: {} } as never, { chain: [[spec]] } as never)
      .then(() => "ok", (e: unknown) => `threw: ${e instanceof Error ? e.message : String(e)}`);

  out.codex = await run("dashboard:sc-codex", { provider: "codex", adapter: "codex-oauth", model: "fixture" });
  out.codexCtx = ctxOf("dashboard:sc-codex");
  settings(BEFORE);
  out.openai = await run("dashboard:sc-openai", { provider: "sc-oa", adapter: "openai", model: "fixture" });
  out.openaiCtx = ctxOf("dashboard:sc-openai");
  settings(BEFORE);

  // Claude — 가짜 SDK. 보고 모델명은 풀 표기와 다르다. 글자: P=PreCompact O=PostCompact F=압축 실패 R=답+결과 Z=스트림 오류.
  const REPORTED = "claude-fixture-20261201";
  type Hook = (input: Record<string, unknown>) => Promise<unknown>;
  const claude = async (threadKey: string, steps: string): Promise<string> => {
    const fake = ({ options: o }: { options: { resume?: string; hooks: { PreCompact: [{ hooks: [Hook] }]; PostCompact: [{ hooks: [Hook] }] } } }) =>
      (async function* () {
        const sid = o.resume ?? `${threadKey}#${steps}`;
        const sys = { type: "system", session_id: sid };
        yield { ...sys, subtype: "init", model: REPORTED };
        for (const c of steps) {
          if (c === "P") await o.hooks.PreCompact[0].hooks[0]({ session_id: sid, trigger: "auto" });
          if (c === "O") await o.hooks.PostCompact[0].hooks[0]({ session_id: sid, trigger: "auto", compact_summary: "abc" });
          if (c === "F") yield { ...sys, subtype: "status", status: null, compact_result: "failed", compact_error: "synthetic fail" };
          if (c === "Z") throw new Error("synthetic stream error");
          if (c === "R") {
            settings(AFTER);
            yield { type: "assistant", session_id: sid, parent_tool_use_id: null, message: { id: `m-${steps}`, role: "assistant", model: REPORTED, content: [{ type: "text", text: "ok" }],
              usage: { input_tokens: 6_000, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } } };
            yield { type: "result", subtype: "success", is_error: false, result: "ok", session_id: sid, num_turns: 1, modelUsage: {}, usage: { input_tokens: 6_000, output_tokens: 1 } };
          }
        }
      })();
    try {
      return await withFakeClaudeQuery(fake as never, () => run(threadKey, { provider: "anthropic", adapter: "claude", model: "claude-fixture" }));
    } finally {
      settings(BEFORE);
    }
  };
  const CK = "dashboard:sc-claude";
  out.claude = await claude(CK, "R");
  out.claudeCtx = ctxOf(CK);
  // D3 ① 압축 성공 뒤 요청 실패 → 무효(«없음» 알림 1회) · ② 압축 실패 뒤 요청 실패 → 보존(알림 없음) · ③ 압축 성공 뒤 정상 → 무효 뒤 새 측정.
  let n = seen.length;
  out.compactThenFail = await claude(CK, "POZ");
  out.compactThenFailCtx = ctxOf(CK);
  out.compactThenFailEvents = seen.slice(n).filter((x) => x.key === CK);
  await claude(CK, "R");
  n = seen.length;
  out.compactFailThenFail = await claude(CK, "PFZ");
  out.compactFailThenFailCtx = ctxOf(CK);
  out.compactFailThenFailEvents = seen.slice(n).filter((x) => x.key === CK);
  n = seen.length;
  out.compactThenOk = await claude(CK, "POR");
  out.compactThenOkCtx = ctxOf(CK);
  out.compactThenOkEvents = seen.slice(n).filter((x) => x.key === CK).map((x) => (x.context === null ? null : "measure"));
} else if (mode === "bridge") {
  const port = await freePort();
  process.env.HTTP_BRIDGE_PORT = String(port);
  process.env.HTTP_BRIDGE_HOST = "127.0.0.1";
  process.env.HTTP_BRIDGE_TOKEN = "synthetic-session-context-admin";
  const { issueToken } = await import("../../store/bridge-tokens.js");
  const read = issueToken("synthetic-sc-read", "read").token;
  const K = "dashboard:sc-http";
  recordSessionContext(K, {
    provider: "p", adapter: "codex", model: "m", measuredAt: 1_700_000_000_000, inputTokens: 1_234,
    modelMaxTokens: 272_000, effectiveWindowTokens: 100_000, compaction: "history", compactionTriggerChars: 50_000, keepPercent: 40,
  });
  recordSessionContext("worker:sc-job", {
    provider: "p", adapter: "codex", model: "m", measuredAt: 1, inputTokens: 9, modelMaxTokens: null, effectiveWindowTokens: null,
    compaction: null, compactionTriggerChars: null, keepPercent: null,
  });
  interface Bridge { startChannel(h: () => Promise<void>): Promise<void>; stop(): Promise<void> }
  const { default: HttpBridge } = await loadPluginModule<{ default: new () => Bridge }>("../../../plugins/http-bridge/index.js");
  const bridge = new HttpBridge();
  await bridge.startChannel(async () => {});
  const hit = async (base: number, route: string, token: string | null = read) => {
    const r = await fetch(`http://127.0.0.1:${base}${route}`, {
      headers: token === null ? {} : { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(5000),
    });
    return { status: r.status, body: await r.json().catch(() => null) as any };
  };
  const q = (k: string) => "/session-context?threadKey=" + encodeURIComponent(k);
  try {
    out.noToken = (await hit(port, q(K), null)).status;
    out.badToken = (await hit(port, q(K), "not-a-token")).status;
    out.ok = await hit(port, q(K));
    out.empty = await hit(port, "/session-context");
    out.emptyValue = (await hit(port, "/session-context?threadKey=")).status;
    out.worker = await hit(port, q("worker:sc-job"));
    out.agent = await hit(port, q(K + "::sub::x"));
    out.unknown = await hit(port, q("dashboard:sc-none"));
    const { registerJob } = await import("../../core/worker-jobs.js");
    out.jobId = registerJob({ label: "g", task: "t", threadKey: K, channel: "dashboard", channelUserId: "u" } as never);
    out.jobs = await hit(port, "/worker-jobs");
    out.job = await hit(port, `/worker-jobs?jobId=${out.jobId as string}`);
    const dashPort = await freePort();
    process.env.DASHBOARD_PORT = String(dashPort);
    process.env.DASHBOARD_HOST = "127.0.0.1";
    await loadPluginModule<unknown>("../../../packages/dashboard/index.js");
    for (let i = 0; i < 100; i++) {
      try { await hit(dashPort, "/api/health"); break; } catch { await new Promise((r) => setTimeout(r, 50)); }
    }
    out.proxy = await hit(dashPort, "/api" + q(K));
    out.proxyEmpty = (await hit(dashPort, "/api/session-context")).status;
  } finally {
    await bridge.stop();
  }
}
process.stdout.write(`\n${JSON.stringify(out)}\n`);
process.exit(0);
