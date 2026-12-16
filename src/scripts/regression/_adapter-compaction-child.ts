// No live adapters: explicit Codex fetch double, OpenAI regression Model, isolated store.
import { createSdkMcpServer, tool } from "@anthropic-ai/claude-agent-sdk";
import { assertIsolated, fakeNetwork, pinModelForTest } from "./_framework.js";
import { writeFileSync } from "node:fs";
import path from "node:path";
import assert from "node:assert/strict";
assertIsolated();
pinModelForTest("codex:fixture");
const cwd = process.env.TIGUCLAW_HOME!;
const model = "fixture";
const limits = { "codex:fixture": { compactWindowTokens: 32768 }, "first:fixture": { compactWindowTokens: 1 }, "second:fixture": { compactWindowTokens: 128000 } };
const providers = Object.fromEntries(["first", "second"].map(id => [id,{ adapter: "openai", apiKeyEnv: null, baseURL: "http://127.0.0.1:1/v1" }]));
writeFileSync(path.join(cwd,"settings.json"), JSON.stringify({ models: { providers, limits } }));
const { initStore } = await import("../../store/sessions.js");
initStore();
const { registerAuthProvider } = await import("../../core/llm-runtime/auth-registry.js");
registerAuthProvider({ provider: "codex", getAccessToken: async () => "synthetic" });
const { compactionSettings } = await import("../../core/settings.js");
let toolMode = false;
const bodies: string[] = [];
globalThis.fetch = fakeNetwork(async (_, init) => {
  bodies.push(String(init?.body)); if (toolMode) { console.error("codex fixture length", bodies.at(-1)!.length); if (bodies.length > 2) throw new Error("unexpected second send"); }
  const item = toolMode ? { type: "function_call", id: "c", call_id: "cx", name: "regr_ping", arguments: "{}", status: "completed" } : { type: "message", id: "m", role: "assistant", status: "completed", phase: "final_answer", content: [{ type: "output_text", text: "fixture complete", annotations: [] }] };
  return new Response([
    { type: "response.output_item.added", output_index: 0, item },
    ...(toolMode ? [] : [{ type: "response.output_text.delta", delta: "fixture complete" }]),
    { type: "response.output_item.done", output_index: 0, item },
    { type: "response.completed", response: { id: "synthetic", status: "completed", output: [], usage: { input_tokens: 10, output_tokens: 2 } } },
  ].map(e => `data: ${JSON.stringify(e)}\n\n`).join(""));
});
const { runOpenAiCodex } = await import("../../core/llm-runtime/adapters/openai-codex-oauth.js");
const cx = { model, channel: "cli" as const, threadKey: "dashboard:cx-fixture", text: "corrected", cwd, toolPolicy: { mode: "none" as const } };
await runOpenAiCodex(cx);
assert.equal(bodies.length, 1);
assert.ok(bodies[0]!.includes("corrected") && bodies[0]!.length <= 43581);
compactionSettings({ adapter: "codex", key: "codex:fixture", compactWindowTokens: 1, keepPercent: null });
await assert.rejects(runOpenAiCodex(cx), /not sent/);
assert.equal(bodies.length, 1);
const { compactThreadNow } = await import("../../core/llm-runtime/adapters/openai-codex-oauth-history.js");
const { appendTranscript, indexCodexTurn } = await import("../../store/memory.js");
indexCodexTurn({ channel: "cli", threadKey: "manual", claudeSessionId: "manual" });
for (let i = 0; i < 60; i++) appendTranscript({ claudeSessionId: "manual", role: i%2 ? "assistant" : "user", content: "fixture".repeat(40), ts: 1700000000000+i });
const manual = await compactThreadNow("cli", "manual", model, "fixture", undefined);
assert.ok(!manual.ok && manual.reason.includes("not sent"), JSON.stringify(manual));
assert.equal(bodies.length, 1);
compactionSettings({ adapter: "codex", key: "codex:fixture", compactWindowTokens: 8192, keepPercent: null });
indexCodexTurn({ channel: "cli", threadKey: "escape", claudeSessionId: "escape" });
for (let i = 0; i < 80; i++) appendTranscript({ claudeSessionId: "escape", role: i%2 ? "assistant" : "user", content: "\\".repeat(300), ts: 1700000000000+i });
const escaped = await compactThreadNow("cli", "escape", model, "fixture", undefined);
assert.ok(!escaped.ok && escaped.reason.includes("not sent"), JSON.stringify(escaped));
assert.equal(bodies.length, 1);
const { injectRegressionModel } = await import("../../core/llm-runtime/regression-model-guard.js");
let requests = 0, executions = 0, summaries = 0;
let failAfterTool = false;
const { turnCompaction } = await import("../../core/llm-runtime/adapters/openai-codex-oauth-history.js");
const seen: string[] = [];
injectRegressionModel({
  async *getStreamedResponse(req: { input: unknown }) {
    const raw = JSON.stringify(req.input);
    if (raw.includes("다음 대화 조각을")) {
      summaries++;
      const delta = (raw.includes("evidence-42") ? "decision-A evidence-42" : "unrelated").padEnd(120, ".");
      yield { type: "response_started" };
      yield { type: "output_text_delta", delta };
      yield { type: "response_done", response: { id: "summary", usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2, requests: 1 }, output: [{ type: "message", id: "summary", role: "assistant", status: "completed", content: [{ type: "output_text", text: delta }] }] } };
      return;
    }
    seen.push(raw);
    if (failAfterTool && raw.includes("oversize-marker")) turnCompaction("openai", "second", model, threadKey).check(JSON.stringify({input: raw, tools: "s".repeat(105000)}).length);
    requests++;
    yield { type: "response_started" };
    if (requests > 1 && !failAfterTool) yield { type: "output_text_delta", delta: "done" };
    yield { type: "response_done", response: { id: `r${requests}`, usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2, requests: 1 }, output: requests === 1 || failAfterTool
      ? [{ type: "function_call", id: "f", callId: "evidence", name: "regr_ping", arguments: "{}", status: "completed" }]
      : [{ type: "message", id: "m", role: "assistant", status: "completed", content: [{ type: "output_text", text: "done" }] }] } };
  },
  getResponse: async () => { throw Error("unexpected summary"); },
});
const { runRegionA } = await import("../../core/llm-runtime/index.js");
const { compactHistoryAfterTurn, settleThreadCompaction } = await import("../../core/llm-runtime/adapters/openai-codex-oauth-history.js");
const { loadThreadHistoryWithIds } = await import("../../store/memory.js");
let threadKey = "dashboard:compact-fallback";
const turn = (text: string, ids: string[]) => runRegionA({ text, cwd, threadKey, channel: "cli", extraMcpServers: {
  fixture: createSdkMcpServer({ name: "fixture", version: "1", tools: [tool("regr_ping", "synthetic", {}, async () => {
    executions++; return { content: [{ type: "text" as const, text: failAfterTool ? "oversize-marker" + "\u0001".repeat(120000) : "evidence-42" }] };
  })] }),
} }, { chain: [ids.map(provider => ({ provider, model, adapter: provider === "codex" ? "codex-oauth" : "openai" }))] });
await assert.rejects(turn("cannot send", ["first"]), /not sent/);
assert.equal(requests, 0);
await turn("decision-A", ["first", "second"]);
await settleThreadCompaction(threadKey);
assert.equal(compactHistoryAfterTurn(threadKey), undefined);
assert.ok(loadThreadHistoryWithIds("cli", threadKey).length >= 2);
await turn("correction-B", ["second"]);
await settleThreadCompaction(threadKey);
assert.equal(requests, 3);
assert.equal(executions, 1);
assert.ok(seen[1]!.includes("evidence-42") && seen[2]!.includes("correction-B") && seen[2]!.includes("decision-A"));
const { getThreadSummary } = await import("../../store/thread-summaries.js");
compactionSettings({ adapter: "openai", key: "second:fixture", compactWindowTokens: 80000, keepPercent: 30 });
const sid = "prior-session"; indexCodexTurn({ channel: "cli", threadKey, claudeSessionId: sid });
for (let i = 0; i < 240; i++) appendTranscript({ claudeSessionId: sid, role: i%2 ? "assistant" : "user", content: "prior".repeat(70), ts: Date.now() + i });
await turn("latest-correction", ["second"]);
await settleThreadCompaction(threadKey);
assert.ok(summaries > 0 && getThreadSummary(threadKey)?.summary.includes("evidence-42"));
await turn("follow-up", ["second"]);
assert.ok(seen.at(-1)?.includes("evidence-42") && seen.at(-1)?.includes("latest-correction"));
assert.equal(executions, 1);
failAfterTool = true;
threadKey = "dashboard:overflow-oa";
const count = requests;
await assert.rejects(turn("one operation", ["second", "codex"]), /not sent/);
assert.equal(executions, 2);
assert.equal(requests, count + 1);
assert.equal(bodies.length, 1);
toolMode = true;
threadKey = "dashboard:overflow-cx";
compactionSettings({ adapter: "codex", key: "codex:fixture", compactWindowTokens: 80000, keepPercent: null });
await assert.rejects(turn("one operation", ["codex", "second"]), /not sent/);
assert.equal(executions, 3);
assert.equal(requests, count + 1);
assert.equal(bodies.length, 2);
// Observe adapter entry, not just the eventual winner: a rejected first request
// followed by a successful fallback would otherwise hide a missed capacity skip.
const { mkdirSync } = await import("node:fs");
const { __setAdapterForTest } = await import("../../core/llm-runtime/index.js");
const { runOpenAi } = await import("../../core/llm-runtime/adapters/openai-agents-sdk.js");
const project = path.join(cwd, "capacity-project");
mkdirSync(path.join(project, ".tiguclaw"), { recursive: true });
const small = { adapter: "openai" as const, provider: "first", model: "small-local" };
const large = { ...small, model: "large-local" };
const attempts: string[] = [];
const restore = __setAdapterForTest(async (_, input) => {
  attempts.push(input.model!);
  return runOpenAi(input);
});
try {
  failAfterTool = false;
  const cap = { maxInputChars: 16000 };
  const limited = { "first:small-local": cap };
  const route = async (name: string, limits: object, pool = [small, large]) => {
    attempts.length = 0;
    writeFileSync(path.join(project, ".tiguclaw/settings.json"), JSON.stringify({ models: { limits } }));
    const threadKey = `dashboard:capacity-${name}`;
    await runRegionA({ cwd: project, threadKey, channel: "cli", text: "x".repeat(17000),
      systemPromptOverride: "fixture", toolPolicy: { mode: "none" } }, { chain: [pool] });
    await settleThreadCompaction(threadKey);
  };
  await route("project", limited);
  assert.deepEqual(attempts, [large.model]);
  await assert.rejects(route("all", { ...limited, "first:large-local": cap }), /not sent/);
  assert.deepEqual(attempts, [small.model, large.model]);
  await assert.rejects(route("explicit", limited, [small]), /not sent/);
  assert.deepEqual(attempts, [small.model]);
  await route("unset", {});
  assert.deepEqual(attempts, [small.model]);
  await route("fallback", { "first:small-local": { compactWindowTokens: 1 }, "first:large-local": { maxInputChars: 32000 } });
  assert.deepEqual(attempts, [small.model, large.model]);
} finally { restore(); }
console.log("fixture-wire-ok");
