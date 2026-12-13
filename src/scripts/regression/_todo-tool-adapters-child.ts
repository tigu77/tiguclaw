/**
 * 자식 프로브 — `update_todos` 가 **세 어댑터의 실제 모델 요청(또는 SDK 입력)에** 공통 정의 그대로 실리는지 본다(부모 `todo-tool-same-in-adapters.ts`).
 *  틀은 `_job-notice-adapters-child.ts` 와 같다 — Claude 는 가짜 query 의 `mcpServers` 등록 도구, Codex 는 가짜 `/responses` 본문 `tools`,
 *  OpenAI SDK 는 회귀 모델의 `req.tools`. 실모델·네트워크 0.
 */
process.env.OPENAI_API_KEY = "regression-not-a-key"; // 형식 검사 없음 — 비밀 형식 스캐너에 걸리지 않게 접두사 없이
process.env.ANTHROPIC_API_KEY = "regression-not-a-key"; // 인증 판정 통과용(가짜 SDK 라 쓰이지 않는다)

import { mkdtempSync } from "node:fs";
import path from "node:path";
import { assertIsolated, fakeNetwork } from "./_framework.js";

const adapter = process.argv[2] as "claude" | "codex" | "openai";
assertIsolated();
process.env.TIGUCLAW_HOME = mkdtempSync(path.join(process.env.TIGUCLAW_HOME!, `todo-tool-${adapter}-`));
const { initStore } = await import("../../store/sessions.js");
initStore();
const wj = await import("../../core/worker-jobs.js");
const W = wj.registerJob({ label: "작업자", task: "t", threadKey: "dashboard:regr-todo-ad", channel: "cli", channelUserId: "u", kind: "worker" } as never);
const inputs = {
  main: { text: "해줘", threadKey: "dashboard:regr-todo-ad", channel: "cli", cwd: process.env.TIGUCLAW_HOME },
  worker: { text: "해줘", threadKey: `worker:${W}`, channel: "cli", cwd: process.env.TIGUCLAW_HOME, workerDepth: 1, turnOrigin: "worker" },
};
const { createTodoMcpServer } = await import("../../core/llm-runtime/capabilities/todo-mcp.js");
const DESC = ((createTodoMcpServer("x") as unknown as { instance: { _registeredTools: Record<string, { description?: string }> } }).instance._registeredTools["update_todos"]?.description) ?? "";
type T = { name?: string; tools?: T[]; description?: string };
const flatTools = (ts: T[]): T[] => ts.flatMap((t) => [t, ...flatTools(t.tools ?? [])]);
let found: Array<{ name: string; description?: string }> = [];
const capture = (ts: T[]): void => {
  found = flatTools(ts).filter((t) => /^(?:mcp__.+__)?update_todos$/.test(t.name ?? "")).map((t) => ({ name: t.name ?? "", description: t.description }));
};
let run: (input: unknown) => Promise<unknown>;
let alwaysLoad: boolean | undefined;
let sdkTodoBlocked: boolean | undefined;
if (adapter === "claude") {
  const { runClaude, withFakeClaudeQuery } = await import("../../core/llm-runtime/adapters/claude-agent-sdk.js");
  type ToolResult = { content: Array<{ text?: string }>; isError?: boolean };
  type Srv = { instance: { _registeredTools: Record<string, { handler: (a: unknown, e: unknown) => Promise<ToolResult>; description?: string; _meta?: Record<string, unknown> }> } };
  const fake = ((args: { options: { mcpServers?: Record<string, unknown>; disallowedTools?: string[] } }) => {
    // 실제 query 입력에 들어온 서버들의 등록 도구 — 이름·설명 + Claude 의 «안 접힘» 표식.
    capture(Object.values(args.options.mcpServers ?? {}).flatMap((srv) =>
      Object.entries((srv as Srv).instance?._registeredTools ?? {}).map(([name, t]) => ({ name, description: t.description }))));
    alwaysLoad = Object.values(args.options.mcpServers ?? {}).some((srv) => (srv as Srv).instance?._registeredTools?.["update_todos"]?._meta?.["anthropic/alwaysLoad"] === true);
    sdkTodoBlocked = ["TodoWrite", "TaskCreate", "TaskUpdate"].every((n) => (args.options.disallowedTools ?? []).includes(n));
    return (async function* () {
      yield { type: "system", subtype: "init", session_id: "s", model: "claude-fake" };
      yield { type: "assistant", session_id: "s", parent_tool_use_id: null, message: { role: "assistant", model: "claude-fake", content: [{ type: "text", text: "끝" }] } };
      yield { type: "result", subtype: "success", is_error: false, result: "끝", num_turns: 1, session_id: "s", modelUsage: {}, usage: { input_tokens: 1, output_tokens: 1 } };
    })();
  }) as never;
  run = (input) => withFakeClaudeQuery(fake, () => runClaude(input as never));
} else if (adapter === "codex") {
  const enc = new TextEncoder();
  (globalThis as unknown as { fetch: unknown }).fetch = fakeNetwork(async (url: string, init: { body?: unknown }): Promise<Response> => {
    if (!String(url).includes("/responses")) return new Response("not found", { status: 404 });
    const raw = typeof init.body === "string" ? init.body : "";
    const body = raw !== "" ? (JSON.parse(raw) as { tools?: T[] }) : {};
    capture(body.tools ?? []);
    return new Response(
      new ReadableStream<Uint8Array>({
        start(c) {
          const send = (e: unknown) => c.enqueue(enc.encode(`data: ${JSON.stringify(e)}\n\n`));
          send({ type: "response.output_text.delta", delta: "끝" });
          send({ type: "response.output_item.done", item: { type: "message", id: "m1", role: "assistant", content: [{ type: "output_text", text: "끝" }] } });
          send({ type: "response.completed", response: { id: "r1", usage: { input_tokens: 10, output_tokens: 5 } } });
          c.close();
        },
      }),
      { status: 200 },
    );
  });
  const { registerAuthProvider } = await import("../../core/llm-runtime/auth-registry.js");
  registerAuthProvider({ provider: "codex", getAccessToken: async () => "regression-fake-token" });
  const { runOpenAiCodex } = await import("../../core/llm-runtime/adapters/openai-codex-oauth.js");
  run = (input) => runOpenAiCodex(input as never);
} else {
  (globalThis as unknown as { fetch: unknown }).fetch = async () => { throw new Error("REGRESSION_NETWORK_BLOCKED"); };
  const { injectRegressionModel } = await import("../../core/llm-runtime/regression-model-guard.js");
  injectRegressionModel({
    getResponse: async () => { throw new Error("스트림만 쓴다"); },
    async *getStreamedResponse(req: { tools?: T[] }) {
        capture(req.tools ?? []);
      yield { type: "response_started" };
      yield { type: "output_text_delta", delta: "끝" };
      yield { type: "response_done", response: { id: "r", usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2, requests: 1 }, output: [{ type: "message", id: "m", role: "assistant", status: "completed", content: [{ type: "output_text", text: "끝" }] }] } };
    },
  });
  const { runOpenAi } = await import("../../core/llm-runtime/adapters/openai-agents-sdk.js");
  run = (input) => runOpenAi({ ...(input as object), model: "gpt-regression", provider: "openai" } as never);
}

const out: Array<Record<string, unknown>> = [];
for (const which of ["main", "worker"] as const) {
  found = []; alwaysLoad = undefined; sdkTodoBlocked = undefined;
  let err: string | undefined;
  try { await run(inputs[which]); } catch (e) { err = (e instanceof Error ? e.message : String(e)).slice(0, 300); }
  out.push({ which, n: found.length, same: found.length === 1 && found[0]!.description === DESC, alwaysLoad, sdkTodoBlocked, ...(err !== undefined ? { err } : {}) });
}
console.log(JSON.stringify({ descLen: DESC.length, out }));
process.exit(0);
