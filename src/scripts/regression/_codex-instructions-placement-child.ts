/** `codex-instructions-placement` 의 자식 — 역할·중립 호출·계측·저장·요약을 실제 `runOpenAiCodex` 로, 보조 호출은 제품의 진입점으로 본다. 네트워크 0. */
import { readFileSync, writeFileSync, writeSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { assertIsolated, fakeNetwork, pinModelForTest } from "./_framework.js";
assertIsolated();
const LEAD = "gpt-6.3-astra", PLAIN = "gpt-5.6-sol";
pinModelForTest(`codex:${LEAD}`);
process.env.CODEX_CACHE_CURVE = "1";
const cwd = process.env.TIGUCLAW_HOME!;
const { initStore, getDb } = await import("../../store/sessions.js");
initStore();
const { registerAuthProvider } = await import("../../core/llm-runtime/auth-registry.js");
registerAuthProvider({ provider: "codex", getAccessToken: async () => "regression-fake-token" });
type Item = { type: string; role?: string; content?: Array<{ text?: string }> };
type Body = { model: string; instructions: string; input: Item[]; tools: unknown[]; prompt_cache_key?: string };
const bodies: Body[] = [];
globalThis.fetch = fakeNetwork(async (_url, init) => {
  const body = JSON.parse(String(init?.body)) as Body;
  bodies.push(body);
  const n = bodies.length;
  const item = body.input.at(-1)?.type !== "function_call_output" && JSON.stringify(body.input.at(-1)).includes("도구를 써")
    ? { type: "function_call", id: `fc${n}`, call_id: `c${n}`, name: "Read", arguments: JSON.stringify({ path: fileURLToPath(import.meta.url), limit: 3 }), status: "completed" }
    : { type: "message", id: `m${n}`, role: "assistant", status: "completed", content: [{ type: "output_text", text: "합성 답", annotations: [] }] };
  return new Response([
    { type: "response.output_item.added", output_index: 0, item },
    ...(item.type === "message" ? [{ type: "response.output_text.delta", delta: "합성 답" }] : []),
    { type: "response.output_item.done", output_index: 0, item },
    { type: "response.completed", response: { id: `r${n}`, status: "completed", output: [item], usage: { input_tokens: 10, output_tokens: 2 } } },
  ].map((e) => `data: ${JSON.stringify(e)}\n\n`).join(""));
});
const curves: string[] = [];
console.log = (...a: unknown[]) => { const s = a.map(String).join(" "); if (s.startsWith("[cache-curve]")) curves.push(s); };
console.warn = () => {};
const { runOpenAiCodex } = await import("../../core/llm-runtime/adapters/openai-codex-oauth.js");
const call = async (o: Record<string, unknown>): Promise<Body> => {
  await runOpenAiCodex({ channel: "cli", threadKey: "regr:place", text: "안녕", cwd, ...o } as never);
  return bodies.at(-1)!;
};
const leadText = (b: Body): string | undefined => (b.input[0]?.role === "developer" ? b.input[0].content?.[0]?.text : undefined);
const rest = (b: Body): Item[] => (leadText(b) === undefined ? b.input : b.input.slice(1));
// 시각처럼 초마다 바뀌는 값은 비교에서 뺀다.
const stable = (v: unknown): string => JSON.stringify(v).replace(/\d{4}-\d\d-\d\d[T ][\d:.]+Z?|\b\d{1,2}:\d\d(:\d\d)?\b/g, "T");

// ① 역할 셋(직접 호출)과 보조 호출 둘(제품의 실제 진입점) — 비대상 모델이 `instructions` 로 보낸 글과 같은가, 나머지 본문은 그대로인가
const { summarizeJobProgress } = await import("../../core/llm-runtime/classify.js");
const { createPluginHost } = await import("../../core/plugins/host.js");
const settings = path.join(cwd, "settings.json"), pinned = readFileSync(settings, "utf8");
const direct = (extra: Record<string, unknown>) => (model: string) => call({ model, ...extra });
/** 모델을 인자로 받지 않는 진입점 — 기본 프로파일로 고른다. 답까지 돌아와야 그 경로가 돈 것이다. */
const entry = (run: (model: string) => Promise<string | undefined>) => async (model: string): Promise<Body> => {
  writeFileSync(settings, JSON.stringify({ models: { default: "pin", profiles: { pin: { pool: [`codex:${model}`] } } } }));
  const from = bodies.length, text = await run(model);
  writeFileSync(settings, pinned);
  if (text !== "합성 답" || bodies.length !== from + 1 || bodies[from]!.model !== model) throw new Error(`진입점이 돌지 않음: ${JSON.stringify({ text, 요청: bodies.length - from, model: bodies[from]?.model })}`);
  return bodies[from]!;
};
/** 진입점 호출은 설정의 프로파일 목록과 갈라 둔 대화 이름에 모델 이름이 실린다 — 그 이름만 맞춰 견준다. */
const named = (s: string): string => s.replaceAll(LEAD, "<모델>").replaceAll(PLAIN, "<모델>");
const roles = [];
for (const [role, send] of [["메인", direct({})], ["매니저", direct({ workerDepth: 1 })], ["서브", direct({ subagentDepth: 1 })],
  // 앱 지침을 그대로 받는 보조 호출
  ["진행 요약", entry(() => summarizeJobProgress("안녕", { jobId: "regr-place" }))],
  ["플러그인 ask", entry(async (scope) => { const r = await createPluginHost("regr-place", { llm: true }).ask({ prompt: "안녕", scope }); // 대화를 갈라 앞 호출이 이력으로 실리지 않게
    return r.ok ? r.text : r.error; })]] as const) {
  const plain = await send(PLAIN);
  const lead = await send(LEAD);
  roles.push({ role, plainHasLead: leadText(plain) !== undefined, chars: plain.instructions.length, field: lead.instructions.slice(0, 80),
    same: named(leadText(lead) ?? "") === named(plain.instructions), restSame: stable(rest(lead)) === stable(plain.input), toolsSame: stable(lead.tools) === stable(plain.tools),
    keySame: lead.prompt_cache_key !== undefined && named(lead.prompt_cache_key) === named(plain.prompt_cache_key ?? "") });
}
const distinct = new Set(bodies.filter((b) => b.model === PLAIN).map((b) => b.instructions)).size;

// ② 중립 호출 — 앱 지침도 연결 문구도 섞이지 않는다(빈 문자열 포함)
const neutral = [];
for (const text of ["중립 지침", ""]) {
  const b = await call({ model: LEAD, systemPromptOverride: text });
  neutral.push({ asked: text, field: b.instructions.slice(0, 80), lead: leadText(b) !== undefined, developers: b.input.filter((i) => i.role === "developer").length });
}

// ③ 계측 — 도구 왕복 두 요청 + 지침만 바뀐 다음 턴
const measure = (b: Body, line: string | undefined) => {
  const m = /\(i([\d,]+)\/n([\d,]+)\/t([\d,]+)\)/.exec(line ?? "");
  const num = (s: string | undefined) => Number((s ?? "-1").replaceAll(",", ""));
  const comp = JSON.parse(/inputComposition=(\{.*?\}) attribution=/.exec(line ?? "")?.[1] ?? "{}") as { items?: number; chars?: number };
  const leads = b.input.slice(0, b.input.length - rest(b).length);
  const input = JSON.stringify(rest(b)).length;
  return { i: num(m?.[1]), wantI: b.instructions.length + leads.reduce((n, it) => n + JSON.stringify(it).length, 0), n: num(m?.[2]), wantN: input,
    items: comp.items, wantItems: rest(b).length, chars: comp.chars, instr: /instr=[^ ]+/.exec(line ?? "")?.[0], instrWant: `instr=${(b.instructions + (leadText(b) ?? "")).length.toLocaleString()}자/` };
};
const metrics: Record<string, ReturnType<typeof measure>[]> = {};
for (const model of [LEAD, PLAIN]) {
  writeFileSync(path.join(cwd, "AGENT.md"), "이름: 가나다\n");
  const from = bodies.length, lines = curves.length;
  await call({ model, threadKey: `regr:metric-${model}`, text: "도구를 써" });
  writeFileSync(path.join(cwd, "AGENT.md"), "이름: 라마바\n");
  await call({ model, threadKey: `regr:metric-${model}`, text: "안녕" });
  metrics[model] = bodies.slice(from).map((b, i) => measure(b, curves[lines + i]));
}

// ④ 저장과 요약 — 실제 router 로 두 턴을 돌리고, 쌓인 이력을 요약시킨다
const { route } = await import("../../core/router.js");
const base = { channel: "dashboard" as const, channelUserId: "u", receivedAt: Date.now(), reply: async () => {} };
const routedFrom = bodies.length;
for (const text of ["도구를 써", "둘째"]) await route({ ...base, threadKey: "dashboard:regr-place", text } as never);
const routed = bodies.slice(routedFrom);
const { appendTranscript, indexCodexTurn } = await import("../../store/memory.js");
const { compactThreadNow } = await import("../../core/llm-runtime/adapters/openai-codex-oauth-history.js");
indexCodexTurn({ channel: "cli", threadKey: "regr:place-sum", claudeSessionId: "regr-place-sum" });
for (let i = 0; i < 80; i++) appendTranscript({ claudeSessionId: "regr-place-sum", role: i % 2 ? "assistant" : "user", content: `합성 이력 ${i} `.repeat(40), ts: 1700000000000 + i });
const summaryFrom = bodies.length;
await compactThreadNow("cli", "regr:place-sum", LEAD, "regression-fake-token", undefined).catch(() => undefined);
const summaryBodies = bodies.slice(summaryFrom);
const db = getDb();
const appText = leadText(routed[0]!) ?? "";
const probes = [JSON.stringify("developer"), "Follow the developer instructions below.", appText.slice(0, 120), JSON.stringify(appText.slice(0, 120)).slice(1, -1)];
const stored: string[] = [];
let turnItems = 0;
for (const { name } of db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE '%fts%' AND name NOT LIKE 'sqlite_%'").all() as { name: string }[]) {
  const rows = (db.prepare(`SELECT * FROM "${name}"`).all() as unknown[]).map((r) => JSON.stringify(r));
  if (name === "turn_items") turnItems = rows.length;
  if (rows.some((r) => probes.some((p) => p !== "" && (r.includes(p) || r.includes(JSON.stringify(p).slice(1, -1)))))) stored.push(name);
}
// ⑤ 이력 예산 — 옮기며 늘어난 틀까지 셈에 들어야 요청이 그만큼 상한 안에 남는다. 짧은 말이 많아 한 건 단위로 드러난다.
writeFileSync(path.join(cwd, "settings.json"), JSON.stringify({ models: { limits: { [`codex:${LEAD}`]: { maxInputChars: 210_000 }, [`codex:${PLAIN}`]: { maxInputChars: 210_000 } } } }));
const { appendApiTurn } = await import("../../store/memory.js");
for (const model of [PLAIN, LEAD]) {
  const threadKey = `regr:budget-${model}`;
  for (let i = 0; i < 700; i++) appendApiTurn({ channel: "cli", threadKey, claudeSessionId: threadKey, userContent: `질문${i}`, assistantContent: `답${i}` });
}
const fill = async (model: string, chars: number) => {
  const b = await call({ model, threadKey: `regr:budget-${model}`, text: "로".repeat(chars) });
  return { model, items: rest(b).length, chars: JSON.stringify(b).length };
};
// 지침에 임시 폴더 경로가 실려, 이력을 채우고 남는 자리가 실행마다 다르다. 늘어난 틀(약 120자)은 이력 한 건(약 135자)보다 작아, 자리가 많이 남은
//  실행에서는 한 건도 안 줄었다. 그래서 비대상 모델이 한 건을 더 잃는 길이를 먼저 찾고, 두 모델 모두 그보다 60자 짧게 보낸다(남는 자리 약 60자).
let fits = 60_000, over = 60_200;
const most = (await fill(PLAIN, fits)).items;
while (over - fits > 1) {
  const mid = Math.floor((fits + over) / 2);
  if ((await fill(PLAIN, mid)).items === most) fits = mid; else over = mid;
}
const budget = [await fill(PLAIN, fits - 60), await fill(LEAD, fits - 60)];

const report = JSON.stringify({ roles, distinct, neutral, metrics, routed: routed.map((b) => leadText(b) === appText && appText.length > 1000), stored, turnItems,
  summary: summaryBodies.map((b) => ({ developers: b.input.filter((i) => i.role === "developer").length, app: JSON.stringify(b).includes(probes[3]!) || JSON.stringify(b).includes("Follow the developer instructions") })), budget });
let left = Buffer.from(`PLACEMENT ${report}\n`);
while (left.length > 0) left = left.subarray(writeSync(1, left)); // 파이프에서 잘리지 않게 끝까지 쓴다
process.exit(0);
