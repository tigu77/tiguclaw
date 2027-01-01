/**
 * 네 실행 경로(Claude·Codex·OpenAI 호환·외부 실행기)가 **모델에 보내기 직전의 글**을 받는 공용 자리 (2026-12-30, `_delegated-context-child` 에서 옮김).
 *  Claude 는 가짜 query 의 `prompt`·`systemPrompt`, Codex 는 가짜 `/responses` 본문, OpenAI 호환은 회귀 모델의 입력, 외부 실행기(Gemini 가 타는
 *  공용 연결부)는 모의 실행기의 `send`. 실모델·네트워크 0. ★Codex 를 돌리기 전에 `globalThis.fetch = codexFetch` 를 부르는 쪽이 놓는다.
 */
import { exec, mock, use, wire, writeMockPlugin } from "./_executor-harness.js";
import { fakeNetwork } from "./_framework.js";
import type { RegionASdkInput } from "../../core/llm-runtime/types.js";

process.env.OPENAI_API_KEY = "regression-not-a-key";
process.env.ANTHROPIC_API_KEY = "regression-not-a-key"; // 인증 판정 통과용(가짜 SDK 라 쓰이지 않는다)
const { rememberPendingOptions } = await import("../../core/pending-options.js");
const { registerJob, markDone } = await import("../../core/worker-jobs.js");
const { beginNoticeSending, settleFirstNotice, recoverUndeliveredNotices } = await import("../../core/job-report-delivery.js");
const { registerChannelOutbound } = await import("../../core/channel-outbound.js");
const { recordChatMessage } = await import("../../store/chat-log.js");

// ── 네 경로의 경계 ─────────────────────────────────────────────────────────────
/**
 * 나간 요청 하나 — 시스템 글과 사용자 쪽 글을 따로 둔다(어느 채널에 실렸나를 본다). `turn` = 이번 사용자 턴만:
 *  이력을 직접 다시 싣는 경로(Codex·OpenAI 호환)의 `user` 에는 지난 턴의 글도 그대로 들어 있다.
 */
export type Sent = { path: string; sys: string; user: string; turn: string };
/** 나간 순서대로. */
export const wireLog: Sent[] = [];
/** 요청을 받은 **뒤** 부르는 자리 — 던지면 그 경로가 실패하고, 기다리면 요청이 떠 있는 상태가 된다. 도구는 돌지 않았으므로 폴백이 허용된다. */
export const hooks: { afterSent?: (s: Sent) => Promise<void> | void } = {};
const record = async (path: string, sys: string, users: string[]): Promise<void> => {
  const s = { path, sys, user: users.join("\n"), turn: users.at(-1) ?? "" };
  wireLog.push(s);
  await hooks.afterSent?.(s);
};
const { runClaude, withFakeClaudeQuery } = await import("../../core/llm-runtime/adapters/claude-agent-sdk.js");
const readPrompt = async (p: unknown): Promise<string> => {
  if (typeof p === "string") return p;
  // 글은 받은 그대로 읽는다 — JSON 으로 바꿔 되돌리면 Windows 경로의 `\\` 가 두 배로 남는다. 글이 아닌 블록만 JSON 으로 남긴다.
  for await (const m of p as AsyncIterable<{ message?: { content?: unknown } }>) {
    const c = m.message?.content ?? "";
    return typeof c === "string" ? c : (c as { text?: unknown }[]).map((b) => (typeof b.text === "string" ? b.text : JSON.stringify(b))).join("\n");
  }
  return "";
};
const fakeQuery = ((a: { prompt: unknown; options: { systemPrompt?: unknown } }) => (async function* () {
  const sys = a.options.systemPrompt as { prompt?: unknown } | string | undefined;
  await record("claude", typeof sys === "string" ? sys : String(sys?.prompt ?? ""), [await readPrompt(a.prompt)]);
  yield { type: "system", subtype: "init", session_id: "s", model: "claude-fake" };
  yield { type: "assistant", session_id: "s", parent_tool_use_id: null, message: { role: "assistant", model: "claude-fake", content: [{ type: "text", text: "끝" }] } };
  yield { type: "result", subtype: "success", is_error: false, result: "끝", num_turns: 1, session_id: "s", modelUsage: {}, usage: { input_tokens: 1, output_tokens: 1 } };
})()) as never;

const enc = new TextEncoder();
export const codexFetch = fakeNetwork(async (url: string, init: { body?: unknown }): Promise<Response> => {
  if (!String(url).includes("/responses")) return new Response("not found", { status: 404 });
  const body = JSON.parse(typeof init.body === "string" ? init.body : "{}") as { instructions?: string; input?: { content?: { text?: string }[] | string }[] };
  try {
    await record("codex", body.instructions ?? "", (body.input ?? []).map((m) => (typeof m.content === "string" ? m.content : (m.content ?? []).map((c) => c.text ?? "").join("\n"))));
  } catch (e) {
    return new Response(JSON.stringify({ error: { message: String(e) } }), { status: 400 });
  }
  return new Response(new ReadableStream<Uint8Array>({
    start(c) {
      for (const e of [
        { type: "response.output_text.delta", delta: "끝" },
        { type: "response.output_item.done", item: { type: "message", id: "m1", role: "assistant", content: [{ type: "output_text", text: "끝" }] } },
        { type: "response.completed", response: { id: "r1", usage: { input_tokens: 10, output_tokens: 5 } } },
      ]) c.enqueue(enc.encode(`data: ${JSON.stringify(e)}\n\n`));
      c.close();
    },
  }), { status: 200 });
});
const { registerAuthProvider } = await import("../../core/llm-runtime/auth-registry.js");
registerAuthProvider({ provider: "codex", getAccessToken: async () => "regression-fake-token" });
const { runOpenAiCodex } = await import("../../core/llm-runtime/adapters/openai-codex-oauth.js");

const { injectRegressionModel } = await import("../../core/llm-runtime/regression-model-guard.js");
injectRegressionModel({
  getResponse: async () => { throw new Error("스트림만 쓴다"); },
  async *getStreamedResponse(req: { systemInstructions?: string; input: string | { content?: unknown }[] }) {
    const texts = typeof req.input === "string" ? [req.input] : req.input.map((m) => (typeof m.content === "string" ? m.content : ((m.content ?? []) as { text?: string }[]).map((c) => c.text ?? "").join("\n")));
    await record("openai", req.systemInstructions ?? "", texts);
    yield { type: "response_started" };
    yield { type: "output_text_delta", delta: "끝" };
    yield { type: "response_done", response: { id: "r", usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2, requests: 1 }, output: [{ type: "message", id: "m", role: "assistant", status: "completed", content: [{ type: "output_text", text: "끝" }] }] } };
  },
});
const { runOpenAi } = await import("../../core/llm-runtime/adapters/openai-agents-sdk.js");

const EX = "regr-exec";
writeMockPlugin(EX);
await wire(EX);
export const seen = mock({ send: async (p, o) => { await record("executor", o.system, [p.text]); return { ok: true, text: "끝" }; } });
use(EX, seen);

export const PATHS: Record<string, (i: RegionASdkInput) => Promise<unknown>> = {
  claude: (i) => withFakeClaudeQuery(fakeQuery, () => runClaude(i)),
  codex: (i) => runOpenAiCodex({ ...i, model: "gpt-6-sol", reasoning: "low" }),
  openai: (i) => runOpenAi({ ...i, model: "gpt-regression", provider: "openai" } as never),
  executor: (i) => exec.runPluginExecutor(`plugin:${EX}` as never, { ...i, provider: "ex", model: "m1" } as never),
};

// ── 한 번짜리 안내 ─────────────────────────────────────────────────────────────
export const ADDR = "ADDR-778899";
export const QUESTION = "이 질문은 메인의 것";
export const RECOVERY = "앞서 전달되지 못한 작업 보고";
/** 직전 질문과 전달 복구 줄을 그 대화에 **한 번만** 둔다 — 읽으면 지워지므로 자식 턴이 먼저 먹으면 메인이 못 받는다. */
registerChannelOutbound("http-bridge", {} as never);
export const prepareOnce = async (session: string): Promise<void> => {
  rememberPendingOptions(session, QUESTION, ["가", "나"]);
  recordChatMessage({ ts: Date.now(), threadKey: session, channel: "http-bridge", role: "user", text: "안녕" } as never); // 살아 있는 대화의 증거 — 회수 조건
  loseReport(session, "전달 못 한 일");
  await recoverUndeliveredNotices({ channel: "http-bridge", threadKey: session, channelAddress: session });
};
/** 그 대화에 전달 못 한 작업 보고를 하나 남긴다 — 다음 사람 메시지가 회수한다. */
export const loseReport = (session: string, label: string): void => {
  const lost = registerJob({ kind: "worker", label, task: "t", threadKey: session, channel: "http-bridge", channelUserId: session, detached: true } as never);
  markDone(lost, "결과");
  beginNoticeSending(lost, session);
  settleFirstNotice(lost, false, session);
};
