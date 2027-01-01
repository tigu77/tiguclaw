/**
 * `tool-input-expand` 의 자식 — 세 어댑터가 **시작 이벤트에 가린 입력**을 싣고, 도구에는 원래 인자를 넘기나(2026-12-30).
 *  모델 경계만 가짜다(`_read-file-ref-adapters-child.ts` 관용구). codex·openai 는 file-ops 의 Bash 가 이 OS 의 셸로 실제로 돌아,
 *  셸이 받은 값의 길이와 해시로 «가린 글이 아니라 원문이 실행됐다» 를 본다(값 자체를 찍으면 출력이 가려진다). claude 는 SDK 네이티브라 실행되지 않는다.
 */
process.env.OPENAI_API_KEY = "sk-regression-not-a-key";
const SECRET = "rawvalue123";
process.env.REGR_TOOL_INPUT_TOKEN = SECRET; // 저장·전송이 가리는 값 — 이 데몬의 비밀 env
process.env.ANTHROPIC_API_KEY = "sk-ant-regression-not-a-key"; // 인증 판정 통과용(가짜 SDK 라 쓰이지 않는다)

import { createHash } from "node:crypto";
import { mkdtempSync } from "node:fs";
import path from "node:path";
import { assertIsolated, fakeNetwork, loadPluginModule } from "./_framework.js";

const adapter = process.argv[2] as "claude" | "codex" | "openai";
assertIsolated();
process.env.TIGUCLAW_HOME = mkdtempSync(path.join(process.env.TIGUCLAW_HOME!, `tool-input-${adapter}-`));
const { initStore } = await import("../../store/sessions.js");
initStore();
const { getEventBus } = await import("../../core/eventbus.js");
const { startEventPersistence } = await import("../../core/event-persist.js");
const { redactSecrets } = await import("../../core/outbound-sanitize.js");
startEventPersistence(getEventBus());
const T0 = Date.now();

const TK = "dashboard:regr-tool-input";
/** 값의 지문 — 셸 안의 한 줄(`PRINT`)과 같은 계산. */
const markOf = (v: string): string => `len=${v.length} sha=${createHash("sha256").update(v).digest("hex").slice(0, 16)}`;
const PRINT = `"${process.execPath}" -e "const v=process.env.DB_PASSWORD;process.stdout.write('len='+v.length+' sha='+require('crypto').createHash('sha256').update(v).digest('hex').slice(0,16))"`;
// 값은 접힌 요약(160자) 밖에 있다. Windows 의 도구 셸은 cmd 라 첫 줄만 실행한다 — 채움과 값을 한 줄에 둔다.
const commandWith = (v: string): string =>
  process.platform === "win32" ? `${"cd .  & ".repeat(40)}set "DB_PASSWORD=${v}"& ${PRINT}\n` : `${": x  \n".repeat(40)}DB_PASSWORD=${v} ${PRINT}\n`;
const ARGS = { command: commandWith(SECRET), timeout: 30 };
const PLAN = `${"a ".repeat(8188)}${SECRET} 끝`; // 계획 상한(16,384자)에 비밀값이 걸친다 — claude 만 계획을 싣는다.
const events: Array<Record<string, unknown>> = [];
getEventBus().subscribe((ev) => {
  const p = ev.payload as Record<string, unknown>;
  if (ev.type === "llm.activity" && p?.threadKey === TK && p.kind === "tool") events.push(p);
});

let run: (input: Record<string, unknown>) => Promise<unknown>;
if (adapter === "claude") {
  const { runClaude, withFakeClaudeQuery } = await import("../../core/llm-runtime/adapters/claude-agent-sdk.js");
  const fake = (() =>
    (async function* () {
      yield { type: "system", subtype: "init", session_id: "s", model: "claude-fake" };
      yield { type: "assistant", session_id: "s", parent_tool_use_id: null, message: { role: "assistant", model: "claude-fake", content: [{ type: "tool_use", id: "tu1", name: "Bash", input: ARGS }, { type: "tool_use", id: "tu2", name: "ExitPlanMode", input: { plan: PLAN } }] } };
      yield { type: "assistant", session_id: "s", parent_tool_use_id: null, message: { role: "assistant", model: "claude-fake", content: [{ type: "text", text: "끝" }] } };
      yield { type: "result", subtype: "success", is_error: false, result: "끝", num_turns: 1, session_id: "s", modelUsage: {}, usage: { input_tokens: 1, output_tokens: 1 } };
    })()) as never;
  run = (input) => withFakeClaudeQuery(fake, () => runClaude(input as never)) as never;
} else if (adapter === "codex") {
  const enc = new TextEncoder();
  let req = 0;
  (globalThis as unknown as { fetch: unknown }).fetch = fakeNetwork(async (url: string): Promise<Response> => {
    if (!String(url).includes("/responses")) return new Response("not found", { status: 404 });
    req += 1;
    return new Response(
      new ReadableStream<Uint8Array>({
        start(c) {
          const send = (e: unknown) => c.enqueue(enc.encode(`data: ${JSON.stringify(e)}\n\n`));
          if (req === 1) {
            const a = JSON.stringify(ARGS);
            send({ type: "response.output_item.added", item: { type: "function_call", id: "fc1", call_id: "c1", name: "Bash" } });
            send({ type: "response.function_call_arguments.delta", delta: a });
            send({ type: "response.output_item.done", item: { type: "function_call", id: "fc1", call_id: "c1", name: "Bash", arguments: a } });
          } else {
            send({ type: "response.output_text.delta", delta: "끝" });
            send({ type: "response.output_item.done", item: { type: "message", id: `m${req}`, role: "assistant", content: [{ type: "output_text", text: "끝" }] } });
          }
          send({ type: "response.completed", response: { id: `r${req}`, usage: { input_tokens: 10, output_tokens: 5 } } });
          c.close();
        },
      }),
      { status: 200 },
    );
  });
  const { registerAuthProvider } = await import("../../core/llm-runtime/auth-registry.js");
  registerAuthProvider({ provider: "codex", getAccessToken: async () => "regression-fake-token" });
  const { runOpenAiCodex } = await import("../../core/llm-runtime/adapters/openai-codex-oauth.js");
  run = (input) => { req = 0; return runOpenAiCodex(input as never) as never; };
} else {
  (globalThis as unknown as { fetch: unknown }).fetch = async () => { throw new Error("REGRESSION_NETWORK_BLOCKED"); };
  const { injectRegressionModel } = await import("../../core/llm-runtime/regression-model-guard.js");
  let turnCalls = 0;
  injectRegressionModel({
    getResponse: async () => { throw new Error("스트림만 쓴다"); },
    async *getStreamedResponse() {
      turnCalls += 1;
      yield { type: "response_started" };
      if (turnCalls === 1) {
        yield { type: "response_done", response: { id: "r1", usage: { inputTokens: 200000, outputTokens: 1, totalTokens: 200001, requests: 1 }, output: [{ type: "function_call", id: "fc1", callId: "c1", name: "Bash", arguments: JSON.stringify(ARGS), status: "completed" }] } };
        return;
      }
      yield { type: "output_text_delta", delta: "끝" };
      yield { type: "response_done", response: { id: "r2", usage: { inputTokens: 200000, outputTokens: 1, totalTokens: 200001, requests: 1 }, output: [{ type: "message", id: "m", role: "assistant", status: "completed", content: [{ type: "output_text", text: "끝" }] }] } };
    },
  });
  const { runOpenAi } = await import("../../core/llm-runtime/adapters/openai-agents-sdk.js");
  run = (input) => { turnCalls = 0; return runOpenAi({ ...input, model: "gpt-regression", provider: "openai" } as never) as never; };
}

let err: string | undefined;
try {
  await run({ text: "길이를 재 줘", threadKey: TK, channel: "cli" });
} catch (e) {
  err = (e instanceof Error ? e.message : String(e)).slice(0, 300);
}
await new Promise((res) => setTimeout(res, 100));
const start = events.find((p) => p.phase !== "end");
const end = events.find((p) => p.phase === "end");
// 실시간(SSE)이 보내는 글과, 저장된 행에서 이력이 다시 읽는 글.
const live = (JSON.parse(redactSecrets(JSON.stringify(start ?? {}))) as { input?: unknown }).input;
const { historyActivities } = await loadPluginModule<{ historyActivities: (e: { ts: number }[], tk?: string, ub?: boolean, withInput?: boolean) => Array<{ input?: unknown }> }>("../../../plugins/http-bridge/history-activities.js");
const history = historyActivities([{ ts: T0 }], TK, false, true)[0]?.input;
const plan = events.find((p) => typeof p.plan === "string")?.plan as string | undefined;
console.log(JSON.stringify([{ plan: plan?.length, mark: markOf(SECRET), want: commandWith("[REDACTED:REGR_TOOL_INPUT_TOKEN]"), live, history, output: (end?.output as { text?: string } | undefined)?.text, leaked: JSON.stringify(events).includes(SECRET.slice(0, 6)), ...(err !== undefined ? { err } : {}) }]));
process.exit(0);
