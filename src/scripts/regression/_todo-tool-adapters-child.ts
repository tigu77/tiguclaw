/**
 * 자식 프로브 — `update_todos` 가 **네 실행 경로의 실제 모델 요청(또는 SDK 입력)에** 공통 정의 그대로 실리고, 부른 목록이 제 자리에 닿는지 본다
 *  (부모 `todo-tool-same-in-adapters.ts`). 경로 = Claude(가짜 query) · Codex(가짜 `/responses`) · OpenAI 호환(회귀 모델) · 외부 실행기(Gemini 가
 *  쓰는 MCP 다리 — 모의 실행기가 실제 HTTP 로 붙는다). 역할 = 메인 · 매니저 · 서브에이전트 · 도구 없는 턴. 실모델·네트워크 0.
 */
import { mkdtempSync } from "node:fs";
import path from "node:path";
import { assertIsolated, fakeNetwork } from "./_framework.js";

const adapter = process.argv[2] as "claude" | "codex" | "openai" | "executor";
assertIsolated();
process.env.TIGUCLAW_HOME = mkdtempSync(path.join(process.env.TIGUCLAW_HOME!, `todo-tool-${adapter}-`));
const H = adapter === "executor" ? await import("./_executor-harness.js") : undefined; // 제 홈·저장소를 스스로 연다
process.env.OPENAI_API_KEY = "regression-not-a-key"; // 형식 검사 없음 — 비밀 형식 스캐너에 걸리지 않게 접두사 없이
process.env.ANTHROPIC_API_KEY = "regression-not-a-key"; // 인증 판정 통과용(가짜 SDK 라 쓰이지 않는다)
if (H === undefined) (await import("../../store/sessions.js")).initStore();
const { getEventBus } = await import("../../core/eventbus.js");
const wj = await import("../../core/worker-jobs.js");

const MAIN = "dashboard:regr-todo-ad";
const job = (kind: "worker" | "agent", threadKey: string): string =>
  wj.registerJob({ label: kind, task: "t", threadKey, channel: "cli", channelUserId: "u", kind } as never);
const W = job("worker", MAIN);
const A = job("agent", `worker:${W}`);
const base = { text: "해줘", channel: "cli", cwd: process.env.TIGUCLAW_HOME };
const roles = {
  main: { ...base, threadKey: MAIN },
  worker: { ...base, threadKey: `worker:${W}`, workerDepth: 1, turnOrigin: "worker" },
  subagent: { ...base, threadKey: `agent:${A}`, workerDepth: 1, subagentDepth: 1, turnOrigin: "subagent" },
};
type Role = keyof typeof roles;

const { createTodoMcpServer } = await import("../../core/llm-runtime/capabilities/todo-mcp.js");
const DESC = ((createTodoMcpServer("x") as unknown as { instance: { _registeredTools: Record<string, { description?: string }> } }).instance._registeredTools["update_todos"]?.description) ?? "";

type T = { name?: string; tools?: T[]; description?: string };
const flatTools = (ts: T[]): T[] => ts.flatMap((t) => [t, ...flatTools(t.tools ?? [])]);
const isTodo = (t: T): boolean => /^(?:mcp__.+__)?update_todos$/.test(t.name ?? "");

/** 지금 도는 턴 — 가짜 모델이 여기서 부를 목록을 읽고, 받은 것을 여기 적는다. */
let todos: { content: string; status: string }[] = [];
let found: string[] = [];
let sent = ""; // 도구 정의를 뺀 글(지시·입력) — 도구 없는 턴에 없는 도구를 부르라는 말이 남는지 본다
let requests = 0;
let alwaysLoad: boolean | undefined;
let sdkTodoBlocked: boolean | undefined;
const capture = (ts: T[], text: unknown): void => {
  requests += 1;
  found = flatTools(ts).filter(isTodo).map((t) => t.description ?? "");
  sent += JSON.stringify(text) ?? "";
};

let run: (input: unknown) => Promise<{ text?: string }>;
if (adapter === "claude") {
  const { runClaude, withFakeClaudeQuery } = await import("../../core/llm-runtime/adapters/claude-agent-sdk.js");
  type Reg = { handler: (a: unknown, e: unknown) => Promise<{ content: unknown[] }>; description?: string; _meta?: Record<string, unknown> };
  type Srv = { instance?: { _registeredTools?: Record<string, Reg> } };
  const fake = ((args: { options: { mcpServers?: Record<string, Srv>; disallowedTools?: string[]; systemPrompt?: unknown } }) => {
    // 실제 query 입력에 들어온 서버들의 등록 도구 — 이름·설명 + Claude 의 «안 접힘» 표식.
    const reg = Object.values(args.options.mcpServers ?? {}).flatMap((s) => Object.entries(s.instance?._registeredTools ?? {}));
    capture(reg.map(([name, t]) => ({ name, description: t.description })), args.options.systemPrompt);
    const mine = reg.find(([name]) => name === "update_todos")?.[1];
    alwaysLoad = mine?._meta?.["anthropic/alwaysLoad"] === true;
    sdkTodoBlocked = ["TodoWrite", "TaskCreate", "TaskUpdate"].every((n) => (args.options.disallowedTools ?? []).includes(n));
    const say = (content: unknown[]) => ({ type: "assistant", session_id: "s", parent_tool_use_id: null, message: { role: "assistant", model: "claude-fake", content } });
    return (async function* () {
      yield { type: "system", subtype: "init", session_id: "s", model: "claude-fake" };
      if (mine !== undefined) {
        yield say([{ type: "tool_use", id: "tu1", name: "mcp__todo__update_todos", input: { todos } }]);
        const r = await mine.handler({ todos }, {});
        yield { type: "user", session_id: "s", parent_tool_use_id: null, message: { role: "user", content: [{ type: "tool_result", tool_use_id: "tu1", content: r.content }] } };
      }
      yield say([{ type: "text", text: "끝" }]);
      yield { type: "result", subtype: "success", is_error: false, result: "끝", num_turns: 1, session_id: "s", modelUsage: {}, usage: { input_tokens: 1, output_tokens: 1 } };
    })();
  }) as never;
  run = (input) => withFakeClaudeQuery(fake, () => runClaude(input as never));
} else if (adapter === "codex") {
  const enc = new TextEncoder();
  (globalThis as unknown as { fetch: unknown }).fetch = fakeNetwork(async (url: string, init: { body?: unknown }): Promise<Response> => {
    if (!String(url).includes("/responses")) return new Response("not found", { status: 404 });
    const { tools = [], ...rest } = JSON.parse(typeof init.body === "string" ? init.body : "{}") as { tools?: T[] };
    capture(tools, rest);
    const space = tools.find((t) => (t.tools ?? []).some(isTodo))?.name;
    const call = { type: "function_call", id: "fc1", call_id: "c1", name: "update_todos", ...(space !== undefined ? { namespace: space } : {}), arguments: JSON.stringify({ todos }) };
    const events = found.length > 0 && requests === 1
      ? [{ type: "response.output_item.added", item: { ...call, arguments: "" } }, { type: "response.output_item.done", item: call }]
      : [{ type: "response.output_text.delta", delta: "끝" },
        { type: "response.output_item.done", item: { type: "message", id: "m1", role: "assistant", content: [{ type: "output_text", text: "끝" }] } }];
    return new Response(
      new ReadableStream<Uint8Array>({
        start(c) {
          for (const e of [...events, { type: "response.completed", response: { id: `r${requests}`, usage: { input_tokens: 10, output_tokens: 5 } } }]) {
            c.enqueue(enc.encode(`data: ${JSON.stringify(e)}\n\n`));
          }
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
} else if (adapter === "openai") {
  (globalThis as unknown as { fetch: unknown }).fetch = async () => { throw new Error("REGRESSION_NETWORK_BLOCKED"); };
  const { injectRegressionModel } = await import("../../core/llm-runtime/regression-model-guard.js");
  injectRegressionModel({
    getResponse: async () => { throw new Error("스트림만 쓴다"); },
    async *getStreamedResponse(req: { tools?: T[]; systemInstructions?: unknown; input?: unknown }) {
      capture(req.tools ?? [], [req.systemInstructions, req.input]);
      // 도구를 못 쓰는 로컬 모델 — 어댑터가 도구 없이 다시 묻는다.
      if (refuseTools && (req.tools ?? []).length > 0) throw new Error("400 regr-model does not support tools");
      yield { type: "response_started" };
      const output = found.length > 0 && requests === 1
        ? { type: "function_call", id: "fc1", callId: "c1", name: "update_todos", status: "completed", arguments: JSON.stringify({ todos }) }
        : { type: "message", id: "m", role: "assistant", status: "completed", content: [{ type: "output_text", text: "끝" }] };
      if (output.type === "message") yield { type: "output_text_delta", delta: "끝" };
      yield { type: "response_done", response: { id: `r${requests}`, usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2, requests: 1 }, output: [output] } };
    },
  });
  const { runOpenAi } = await import("../../core/llm-runtime/adapters/openai-agents-sdk.js");
  run = (input) => runOpenAi({ ...(input as object), model: "gpt-regression", provider: "openai" } as never);
} else {
  const h = H!;
  h.writeMockPlugin("regr-exec");
  await h.wire("regr-exec");
  h.use("regr-exec", h.mock({ send: async (p, o) => {
    const c = o.tools !== undefined ? await h.connect(o.tools) : undefined;
    capture((await c?.tools()) ?? [], [o.system, p]);
    if (found.length > 0) await c!.call("update_todos", { todos });
    await c?.close();
    return { ok: true, text: "끝" };
  } }));
  run = async (input) => {
    const r = await h.run({ ...(input as { text: string }), cwd: h.work }, { chain: [h.rt.parseModelSpecList("ex:m1")] });
    if (r.error !== undefined) throw r.error;
    return r.out!;
  };
}

let refuseTools = false;
const cards: { threadKey?: string; detail?: string }[] = [];
getEventBus().subscribe((e: { type: string; payload?: unknown }) => {
  const p = e.payload as { threadKey?: string; label?: string; phase?: string; detail?: string } | undefined;
  if (e.type === "llm.activity" && /update_todos$/.test(p?.label ?? "") && p?.detail !== undefined) cards.push({ threadKey: p.threadKey, detail: p.detail });
});
const turn = async (role: Role, extra: object = {}): Promise<Record<string, unknown>> => {
  found = []; sent = ""; requests = 0; alwaysLoad = undefined; sdkTodoBlocked = undefined; cards.length = 0;
  todos = [{ content: `${role}-결과`, status: "in_progress" }, { content: `${role}-후속`, status: "pending" }];
  let text: string | undefined;
  let err: string | undefined;
  try { text = (await run({ ...roles[role], ...extra })).text; } catch (e) { err = (e instanceof Error ? e.message : String(e)).slice(0, 300); }
  return { role, text, n: found.length, same: found.length === 1 && found[0] === DESC, told: sent.includes("update_todos"), sentLen: sent.length, requests, alwaysLoad, sdkTodoBlocked,
    cards: [...new Set(cards.map((c) => `${c.threadKey === roles[role].threadKey ? "제자리" : c.threadKey}|${c.detail}`))], ...(err !== undefined ? { err } : {}) };
};

const out: Record<string, unknown>[] = [];
for (const role of ["main", "worker", "subagent"] as const) out.push(await turn(role));
/** 세 역할이 다 적은 뒤 — 작업 카드(잡 활동)는 저마다 제 목록만 갖는다. */
const first = (id: string): string | undefined => wj.getJobActivity(id)?.todos?.map((t) => t.content).join();
const jobTodos = { worker: first(W), subagent: first(A) };
const bare: Record<string, unknown>[] = [];
// 새 대화에서 — 앞 턴의 도구 기록이 이력으로 실리면 «부르라는 말» 과 구분되지 않는다.
for (const role of ["main", "worker", "subagent"] as const) bare.push(await turn(role, { threadKey: `${roles[role].threadKey}-none`, toolPolicy: { mode: "none" } }));
if (adapter === "openai") { refuseTools = true; for (const role of ["main", "worker", "subagent"] as const) bare.push(await turn(role, { threadKey: `${roles[role].threadKey}-refused` })); }
console.log(JSON.stringify({ desc: DESC, out, jobTodos, bare }));
process.exit(0);
