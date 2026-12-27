/**
 * `model-effort-display` 의 자식 — 실제 어댑터를 가짜 경계로 돌려 **요청·카드 알림·반환·기억**을 함께 본다(모델 호출 0).
 * ★자식인 이유: 홈의 카탈로그 파일·인증 전역·`fetch` 를 바꾸고, 재시작 뒤 복원은 새 프로세스라야 본다(끝에 자기를 한 번 더 띄운다).
 */
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { childCollector, runChildChecks } from "./_child-checks.js";
import { assertIsolated, fakeNetwork } from "./_framework.js";

assertIsolated();
const reload = process.env.REGR_EFFORT_RELOAD === "1";
const home = reload ? process.env.TIGUCLAW_HOME! : mkdtempSync(path.join(process.env.TIGUCLAW_HOME!, "effort-display-"));
process.env.TIGUCLAW_HOME = home;
process.env.ANTHROPIC_API_KEY = "regression-fake-key";
process.env.OPENAI_API_KEY = "sk-regression-not-a-key";
const file = path.join(home, "model-catalog.json");
const disk = (): Record<string, string> => (existsSync(file) ? ((JSON.parse(readFileSync(file, "utf8")) as { observedReasoning?: Record<string, string> }).observedReasoning ?? {}) : {});
const { check, done } = childCollector();
const cat = await import("../../core/llm-runtime/model-catalog.js");
const settings = (extra: Record<string, unknown>): void => writeFileSync(path.join(home, "settings.json"), JSON.stringify(extra));
const log = console.log;

if (reload) {
  // 되살리지 않는 필드가 있는 옛 파일 — 첫 갱신 전에 기억해도 나머지를 지우지 않는다(시작 시점의 파일은 앞 프로세스가 남긴 것).
  const before = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
  const rest = { ...before, reasoningFloor: { "codex:x": "low" }, context: { "codex:x": 1000 }, tools: { "codex:x": true }, unranked: ["openai"] };
  writeFileSync(file, JSON.stringify(rest));
  // ── 재시작 뒤 — 새 프로세스가 디스크만 보고 같은 값을 말하고, 요청 값으로는 새지 않는다.
  check("★재시작 뒤에도 기억한 강도가 프로필 값으로 나온다(출처 «실행») · 요청 강도로는 새지 않는다",
    cat.modelCapsFor("anthropic:m-plain")?.reasoning === "high" && cat.modelCapsFor("anthropic:m-plain")?.reasoningFrom === "실행" && cat.resolveReasoningEffort("anthropic", "m-plain", home) === undefined,
    { caps: cat.modelCapsFor("anthropic:m-plain"), sent: cat.resolveReasoningEffort("anthropic", "m-plain", home) ?? null, disk: disk() });
  cat.rememberObservedReasoning("anthropic", "m-new", "low");
  const now = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
  check("★★재시작 뒤 첫 목록 갱신 전에 기억해도 목록 파일의 다른 값은 그대로다", disk()["anthropic:m-new"] === "low" && disk()["anthropic:m-plain"] === "high" && JSON.stringify({ ...now, observedReasoning: 0 }) === JSON.stringify({ ...rest, observedReasoning: 0 }), now);
  done();
}

settings({ models: { reasoning: { "anthropic:m-set": "xhigh" } } });
const { initStore } = await import("../../store/sessions.js");
initStore();
const { getEventBus } = await import("../../core/eventbus.js");
const { registerAuthProvider } = await import("../../core/llm-runtime/auth-registry.js");
registerAuthProvider({ provider: "codex", getAccessToken: async () => "regression.fake.token", isAuthenticated: () => true });
const metas: Array<{ tk: string; model: unknown; reasoning: unknown }> = [];
getEventBus().subscribe((e: { type: string; payload: Record<string, unknown> }) => {
  if (e.type === "llm.turn_meta") metas.push({ tk: String(e.payload.threadKey), model: e.payload.model, reasoning: e.payload.reasoning ?? null });
});
const metaOf = (tk: string): string => metas.filter((m) => m.tk === tk).map((m) => String(m.reasoning)).join(",");

// ── Claude — 훅에 실린 실제 강도 ─────────────────────────────────────────────────
const { runClaude, withFakeClaudeQuery } = await import("../../core/llm-runtime/adapters/claude-agent-sdk.js");
type Hook = { on: "PreToolUse" | "Stop"; extra: Record<string, unknown> };
type Ran = { effort: unknown; hasEffort: boolean; out?: string; model?: unknown; hookOut: unknown[]; err: string };
let n = 0;
const claude = async (model: string, hooks: Hook[], input: Record<string, unknown> = {}): Promise<Ran & { tk: string }> => {
  const tk = `dashboard:effort-${++n}`;
  const seen: Array<Record<string, unknown>> = [];
  const hookOut: unknown[] = [];
  const fake = ((args: { prompt: unknown; options?: Record<string, unknown> }) => {
    const o = args.options ?? {};
    seen.push(o);
    const it = typeof args.prompt === "string" ? undefined : (args.prompt as AsyncIterable<unknown>)[Symbol.asyncIterator]();
    return (async function* () {
      if (it !== undefined) await it.next();
      yield { type: "system", subtype: "init", session_id: tk, model: `${model}-full` };
      yield { type: "assistant", session_id: tk, parent_tool_use_id: null, message: { role: "assistant", model: `${model}-full`, content: [{ type: "text", text: "답" }] } };
      for (const h of hooks) {
        const list = (o.hooks as Record<string, Array<{ hooks: Array<(i: unknown, id: unknown, c: unknown) => Promise<unknown>> }>>)[h.on] ?? [];
        for (const m of list) for (const f of m.hooks) hookOut.push(await f({ hook_event_name: h.on, session_id: tk, tool_name: "Read", tool_input: {}, stop_hook_active: false, ...h.extra }, undefined, { signal: new AbortController().signal }));
      }
      yield { type: "result", subtype: "success", is_error: false, result: "답", num_turns: 1, session_id: tk, modelUsage: {}, usage: { input_tokens: 1, output_tokens: 1 } };
    })();
  }) as never;
  let out: { reasoning?: string; model?: unknown } | undefined;
  let err = "";
  try {
    await withFakeClaudeQuery(fake, async () => { out = await runClaude({ text: "q", threadKey: tk, channel: "cli", provider: "anthropic", model, cwd: home, ...input } as never) as never; });
  } catch (e) { err = String(e).slice(0, 200); }
  return { tk, effort: seen[0]?.effort ?? null, hasEffort: seen[0] !== undefined && "effort" in seen[0], ...(out?.reasoning !== undefined ? { out: out.reasoning } : {}), model: out?.model, hookOut, err };
};
const level = (l: unknown, extra: Record<string, unknown> = {}): Record<string, unknown> => ({ effort: { level: l }, ...extra });
console.log = () => {};

const none = await claude("m-none", [{ on: "Stop", extra: {} }]);
check("★값이 오지 않으면 «기본» 표식 그대로 — 지어내지도 기억하지도 않는다", none.err === "" && !none.hasEffort && none.out === "default" && metaOf(none.tk) === "default" && !("anthropic:m-none" in disk()), { none, metas: metaOf(none.tk), disk: disk() });

const plain = await claude("m-plain", [{ on: "Stop", extra: level("high") }]);
check("★★도구를 안 쓴 답도 Stop 이 알려 준 실제 강도로 바로잡는다 — 카드 알림·반환이 그 값이고 종료를 막지 않는다",
  plain.err === "" && plain.out === "high" && metaOf(plain.tk) === "default,high" && JSON.stringify(plain.hookOut) === "[{}]" && metas.filter((m) => m.tk === plain.tk).at(-1)?.model === "m-plain-full",
  { plain, metas: metas.filter((m) => m.tk === plain.tk) });
check("★정하지 않은 턴의 실제 강도를 모델별로 기억한다(디스크) · 프로필은 출처 «실행»", disk()["anthropic:m-plain"] === "high" && cat.modelCapsFor("anthropic:m-plain")?.reasoningFrom === "실행", { disk: disk(), caps: cat.modelCapsFor("anthropic:m-plain") });

const again = await claude("m-plain", []);
check("★★기억은 다음 요청에 실리지 않는다 — effort 키 없음 · 확인하지 않은 턴의 기록에 기억값을 적지 않는다", !again.hasEffort && again.out === "default" && metaOf(again.tk) === "default", { again, metas: metaOf(again.tk) });

const chosen = await claude("m-low", [{ on: "PreToolUse", extra: level("medium") }, { on: "PreToolUse", extra: level("medium") }], { reasoning: "max" });
check("★★정한 강도와 실제가 다르면 카드는 실제 값(도구 직전부터) · 요청은 정한 값 · 같은 값은 다시 알리지 않는다 · 모델의 기본으로 기억하지 않는다",
  chosen.effort === "max" && chosen.out === "medium" && metaOf(chosen.tk) === "max,medium" && !("anthropic:m-low" in disk()), { chosen, metas: metaOf(chosen.tk), disk: disk() });
const bySetting = await claude("m-set", [{ on: "Stop", extra: level("high") }]);
const notKept = !("anthropic:m-set" in disk());
cat.rememberObservedReasoning("anthropic", "m-set", "low"); // 설정하기 전에 돌아 기억이 있던 모델
check("★설정에서 정한 모델도 기억하지 않고, 앞선 기억이 있어도 프로필은 설정값을 보인다", bySetting.effort === "xhigh" && bySetting.out === "high" && notKept && cat.modelCapsFor("anthropic:m-set")?.reasoning === "xhigh" && cat.modelCapsFor("anthropic:m-set")?.reasoningFrom === "설정", { bySetting, disk: disk() });

const odd = await claude("m-odd", [{ on: "PreToolUse", extra: level("low", { agent_id: "sub-1" }) }, { on: "PreToolUse", extra: level("  ") }, { on: "PreToolUse", extra: level(3) }, { on: "Stop", extra: { effort: null } }]);
check("★서브에이전트의 강도·빈 값·모르는 모양은 이 턴의 값이 아니다", odd.err === "" && odd.out === "default" && metaOf(odd.tk) === "default" && !("anthropic:m-odd" in disk()), { odd, metas: metaOf(odd.tk) });

// ── Codex·OpenAI — 안 보내면 요청에 강도 필드가 없고, 카드·반환은 «기본» 표식 ───────────────────
const bodies: Array<Record<string, unknown>> = [];
globalThis.fetch = fakeNetwork(async (url: unknown, init?: RequestInit) => {
  if (!String(url).includes("/responses")) return new Response("not found", { status: 404 });
  bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
  return new Response([
    { type: "response.output_text.delta", delta: "답" },
    { type: "response.output_item.done", item: { type: "message", id: "m1", role: "assistant", content: [{ type: "output_text", text: "답" }] } },
    { type: "response.completed", response: { id: "r1", usage: { input_tokens: 1, output_tokens: 1 } } },
  ].map((e) => `data: ${JSON.stringify(e)}\n\n`).join(""), { status: 200 });
}) as never;
const { runOpenAiCodex } = await import("../../core/llm-runtime/adapters/openai-codex-oauth.js");
const { runOpenAi } = await import("../../core/llm-runtime/adapters/openai-agents-sdk.js");
const { injectRegressionModel } = await import("../../core/llm-runtime/regression-model-guard.js");
const asked: unknown[] = [];
injectRegressionModel({
  getResponse: async () => { throw new Error("스트림만 쓴다"); },
  async *getStreamedResponse(req: { modelSettings?: unknown }) {
    asked.push(req.modelSettings);
    yield { type: "response_started" };
    yield { type: "response_done", response: { id: "r", usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2, requests: 1 }, output: [{ type: "message", id: "m", role: "assistant", status: "completed", content: [{ type: "output_text", text: "답" }] }] } };
  },
} as never);
for (const [name, run, sent] of [
  ["Codex", (i: object) => runOpenAiCodex({ ...i, model: "gpt-regr" } as never), () => bodies.map((b) => (b.reasoning as { effort?: unknown } | undefined)?.effort ?? null)],
  ["OpenAI", (i: object) => runOpenAi({ ...i, model: "gpt-regr", provider: "openai" } as never), () => asked.map((m) => (m as { reasoning?: { effort?: unknown } } | undefined)?.reasoning?.effort ?? null)],
] as const) {
  const outs: unknown[] = [];
  const tks = [`cli:effort-${name}-1`, `cli:effort-${name}-2`];
  let err = "";
  try {
    outs.push((await run({ text: "q", threadKey: tks[0], channel: "cli", cwd: home }) as { reasoning?: string }).reasoning);
    outs.push((await run({ text: "q", threadKey: tks[1], channel: "cli", cwd: home, reasoning: "low" }) as { reasoning?: string }).reasoning);
  } catch (e) { err = String(e).slice(0, 200); }
  check(`★${name}: 안 정했고 카탈로그도 모르면 요청에 강도가 없고 카드·반환은 «기본» 표식 · 정하면 셋 다 그 값`,
    err === "" && JSON.stringify(sent()) === '[null,"low"]' && JSON.stringify(outs) === '["default","low"]' && metaOf(tks[0]!) === "default" && metaOf(tks[1]!) === "low" && !JSON.stringify([bodies, asked]).includes('"effort":"default"'),
    { err, sent: sent(), outs, metas: tks.map(metaOf) });
}

// ── 목록 갱신 — 조회를 기다리는 사이 기억한 값까지 남고, 순서는 설정 → 실행 → 목록 ─────────────────
globalThis.fetch = fakeNetwork(async (url: unknown) => {
  if (!String(url).includes("/models")) return new Response("not found", { status: 404 });
  cat.rememberObservedReasoning("codex", "m-mid", "high"); // 조회가 끝나기 전에 실행이 기억했다
  return new Response(JSON.stringify({ models: [{ slug: "m-mid", default_reasoning_level: "medium" }, { slug: "m-list", default_reasoning_level: "low" }], data: [] }), { status: 200, headers: { "content-type": "application/json" } });
}) as never;
await cat.refreshModelCatalog();
const caps = (s: string): string => { const c = cat.modelCapsFor(s); return `${c?.reasoning ?? "-"}/${c?.reasoningFrom ?? "-"}`; };
check("★★목록 갱신이 기억을 지우지 않는다 — 갱신 전 것도, 조회 중에 생긴 것도 메모리와 디스크에 남는다", disk()["anthropic:m-plain"] === "high" && disk()["codex:m-mid"] === "high" && caps("anthropic:m-plain") === "high/실행", disk());
check("★프로필 순서: 실행이 알려 준 값이 목록 기본보다 먼저 · 없으면 목록 기본 · 다 모르면 없음 — 요청은 목록 기본 그대로",
  caps("codex:m-mid") === "high/실행" && caps("codex:m-list") === "low/모델기본" && caps("codex:m-unknown") === "-/-" && cat.resolveReasoningEffort("codex", "m-mid", home) === "medium",
  [caps("codex:m-mid"), caps("codex:m-list"), caps("codex:m-unknown"), cat.resolveReasoningEffort("codex", "m-mid", home)]);

// ── 프로필 응답 — 화면이 쓸 강도와 출처를 서버가 준다 ────────────────────────────────────
settings({ models: { reasoning: { "anthropic:m-set": "xhigh" }, profiles: { p: { pool: [{ model: "codex:m-own", reasoning: "max" }, "anthropic:m-set", "codex:m-mid", "codex:m-list", "codex:m-unknown"] } } } });
const { handleGetModelProfiles } = (await import(new URL("../../../plugins/http-bridge/routes-settings.js", import.meta.url).href)) as { handleGetModelProfiles: (ctx: unknown) => Promise<void> };
let body = "";
const res = { writeHead: () => res, end: (b: string) => { body = b; } };
await handleGetModelProfiles({ req: {}, res, url: new URL("http://x/model-profiles") });
const pool = (JSON.parse(body) as { profiles?: Array<{ pool: Array<Record<string, unknown>> }> }).profiles?.[0]?.pool ?? [];
check("★프로필 응답: 풀이 정한 값은 그대로 · 나머지는 설정/실행/목록 값과 출처 · 모르면 싣지 않는다",
  JSON.stringify(pool.map((e) => [e.reasoning ?? null, e.shownReasoning ?? null, e.shownReasoningFrom ?? null])) === JSON.stringify([["max", null, null], [null, "xhigh", "settings"], [null, "high", "run"], [null, "low", "catalog"], [null, null, null]]), body.slice(0, 600));
process.env.REGR_EFFORT_RELOAD = "1";
for (const a of runChildChecks(new URL(import.meta.url))) check(a.name, a.ok, a.got);
console.log = log;
done();
