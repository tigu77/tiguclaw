/** `executor-tools` 의 자식 — 승인 판정·MCP 다리·턴 신호·도구 기록(설계 검증 5·6·8·12). 다리에는 실제 HTTP MCP 클라이언트가 붙는다. */
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { check, connect, db, done, exec, home, mock, rt, run, serviceStops, settings, sleep, until, use, wire, writeMockPlugin } from "./_executor-harness.js";
import { nodeCommand } from "./_shell-fixture.js";
import type { ExecutorOpenOptions, ExecutorResult } from "../../core/llm-runtime/executor-registry.js";
import type { RegionASdkInput } from "../../core/llm-runtime/types.js";
import { UserCancelledError } from "../../core/steering.js";

const EX = "regr-exec";
writeMockPlugin(EX);
await wire(EX);
const solo = [rt.parseModelSpecList("ex:m1")];
const marks = path.join(home, "marks");
mkdirSync(marks, { recursive: true });
const mark = (n: string): string => path.join(marks, n);
/** 표식 파일에 한 줄씩 붙인다 — 몇 번 불렸나를 센다. */
const append = (n: string): string => nodeCommand(`require("fs").appendFileSync(${JSON.stringify(mark(n))}, "x")`);
const count = async (n: string): Promise<number> => (existsSync(mark(n)) ? (await import("node:fs")).readFileSync(mark(n), "utf8").length : 0);
const hooks = (h: Record<string, unknown>): void => {
  settings();
  const f = path.join(home, "settings.json");
  writeFileSync(f, JSON.stringify({ ...JSON.parse(readFile(f)), hooks: h }));
};
const { readFileSync } = await import("node:fs");
function readFile(f: string): string { return readFileSync(f, "utf8"); }
const cmd = (matcher: string, command: string) => ({ matcher, hooks: [{ type: "command", command }] });
const inTurn = async <T>(body: (o: ExecutorOpenOptions) => Promise<T>, input: Partial<RegionASdkInput> = {}, native?: ("files" | "shell" | "search")[]): Promise<{ v?: T; e?: Error; m: ReturnType<typeof mock> }> => {
  let v: T | undefined;
  let inner: Error | undefined;
  const m = use(EX, mock({ ...(native !== undefined ? { native } : {}), send: async (_p, o) => { try { v = await body(o); } catch (e) { inner = e as Error; } return { ok: true, text: "답" }; } }));
  const r = await run({ text: "q", threadKey: "dashboard:tools", ...input }, { chain: solo });
  return { ...(v !== undefined ? { v } : {}), ...(inner ?? r.error ? { e: (inner ?? r.error)! } : {}), m };
};

// ── 5. 승인 ───────────────────────────────────────────────────────────────────
{
  hooks({ PreToolUse: [cmd("Write", nodeCommand(`console.error("회귀-정책");process.exitCode=2;`)), cmd("Read|Edit|Bash", append("pre"))], PostToolUse: [cmd("Read|Write", append("post"))] });
  const a = await inTurn(async (o) => {
    const ask = (kind: string, input: Record<string, unknown> = {}) => o.io.approve({ kind: kind as never, name: kind, input });
    const out = { write: await ask("write", { file_path: "/x", content: "" }), read: await ask("read", { file_path: "/x" }), edit: await ask("edit"), shell: await ask("shell", { command: "ls" }), other: await ask("other"), mine: await ask("session-tool") };
    o.io.report({ type: "tool", id: "r", name: "Read", phase: "start", input: { file_path: "/x" } });
    o.io.report({ type: "tool", id: "r", name: "Read", phase: "end", ok: true, output: "본문" });
    o.io.report({ type: "tool", id: "w", name: "Write", phase: "start", input: { file_path: "/x", content: "" } });
    o.io.report({ type: "tool", id: "w", name: "Write", phase: "end", ok: false, output: "거부" });
    await until(() => existsSync(mark("post")), 3_000);
    await sleep(150);
    return out;
  });
  const v = a.v!;
  check("5 훅 거부·`other` 는 거부, 통과한 읽기·편집·셸과 우리 MCP 도구는 허용", !v.write.allow && v.write.reason.includes("회귀-정책") && !v.other.allow && v.read.allow && v.edit.allow && v.shell.allow && v.mine.allow, v);
  check("5 사전 훅은 물은 만큼, 사후 훅은 허용된 것만", (await count("pre")) === 3 && (await count("post")) === 1, { pre: await count("pre"), post: await count("post") });
  const late = await (async () => {
    const ac = new AbortController();
    let answer: Promise<{ allow: boolean }> | undefined;
    hooks({ PreToolUse: [cmd("Read", nodeCommand(`setTimeout(()=>{},300)`))] });
    use(EX, mock({ send: (_p, o) => new Promise<ExecutorResult>((r) => {
      answer = o.io.approve({ kind: "read", name: "Read", input: { file_path: "/x" } });
      setTimeout(() => ac.abort(new UserCancelledError()), 60);
      void answer.then(() => r({ ok: true, text: "" }));
    }) }));
    await run({ text: "q", abortSignal: ac.signal }, { chain: solo });
    return answer;
  })();
  check("5 취소된 뒤 도착한 허용은 거부", (await late)?.allow === false, await late);
  settings();
  const none = await inTurn(async (o) => ({ tools: o.tools, asks: await Promise.all((["read", "session-tool", "other"] as const).map((kind) => o.io.approve({ kind, name: kind, input: {} }))) }), { toolPolicy: { mode: "none" } });
  check("5·13 도구 없는 호출: `tools` 없이 열고 무엇이든 거부", none.v?.tools === undefined && none.v!.asks.every((x) => !x.allow), none.v);
}

// ── 5·6. 다리 ─────────────────────────────────────────────────────────────────
{
  rmSync(mark("pre"), { force: true });
  hooks({ PreToolUse: [cmd("update_todos", append("todo")), cmd("Grep", nodeCommand(`console.error("금지");process.exitCode=2;`))] });
  let early: { error: boolean; text: string } | undefined;
  let kept: { url: string; headers: Record<string, string> } | undefined;
  const m = use(EX, mock({
    open: async (o) => { const c = await connect(o.tools!); early = await c.call("update_todos", { todos: [{ content: "a", status: "pending" }] }); await c.close(); },
    send: async (_p, o) => {
      kept = o.tools;
      const c = await connect(o.tools!);
      await o.io.approve({ kind: "session-tool", name: "update_todos", input: { todos: [] } }); // 상대도 먼저 묻는다 — 판정은 다리에서 한 번.
      const okCall = await c.call("update_todos", { todos: [{ content: "a", status: "pending" }] });
      const no = await c.call("Grep", { pattern: "x" });
      await c.close();
      return { ok: true, text: JSON.stringify({ okCall, no }) };
    },
  }));
  const r = await run({ text: "q", threadKey: "dashboard:bridge" }, { chain: solo });
  const v = JSON.parse(r.out?.text ?? "{}") as { okCall?: { error: boolean }; no?: { error: boolean; text: string } };
  check("5 넘기기 전에는 목록만 — 실행 0회", early?.error === true && /not running/.test(early.text), early);
  check("5 우리 MCP 도구의 훅 판정은 정확히 1회", v.okCall?.error === false && (await count("todo")) === 1, { v, todo: await count("todo"), e: r.error?.message });
  check("5 다리의 거부는 «우회하지 말고 마쳐라» 오류 결과", v.no?.error === true && v.no.text.includes("금지") && v.no.text.includes("우회"), v.no);
  const after = await connect(kept!).then(() => "열림", () => "거부");
  check("6 턴이 끝나면 다리 토큰이 죽는다", after === "거부" && m.closes === 1, after);
  settings();
  const wrong = await inTurn(async (o) => connect({ url: o.tools!.url, headers: { Authorization: "Bearer nope" } }).then(() => "열림", () => "거부"));
  check("9 틀린 토큰은 거부하고 주소는 루프백이다", wrong.v === "거부" && new URL(kept!.url).hostname === "127.0.0.1", wrong.v ?? wrong.e?.message);
}
// 훅을 기다리는 사이 상대가 죽거나 취소됨 → 실행 0. 턴 신호를 스스로 보지 않는 도구(플러그인 것)로 본다.
const sdk = await import("@anthropic-ai/claude-agent-sdk");
const plugin = (names: Record<string, () => Promise<string>>) => sdk.createSdkMcpServer({
  name: "regr-plugin", version: "0", tools: Object.entries(names).map(([n, f]) => sdk.tool(n, n, {}, async () => ({ content: [{ type: "text", text: await f() }] }))),
});
for (const how of ["죽으면", "취소되면"] as const) {
  hooks({ PreToolUse: [cmd("regr_effect", nodeCommand(`setTimeout(()=>{},500)`))] });
  let ran = 0;
  const ac = new AbortController();
  const m = use(EX, mock({ native: ["files", "search"], send: async (_p, o) => {
    const c = await connect(o.tools!);
    void c.call("regr_effect").catch(() => undefined);
    await sleep(120);
    if (how === "취소되면") ac.abort(new UserCancelledError());
    return { ok: false, reason: "failed", detail: "died" };
  } }));
  await run({ text: "q", abortSignal: ac.signal, extraMcpServers: { "regr-plugin": plugin({ regr_effect: async () => { ran += 1; return "x"; } }) } }, { chain: solo });
  await sleep(900);
  check(`5 훅을 기다리는 사이 상대가 ${how} 실행 0회`, ran === 0 && m.closes === 1, { ran });
  settings();
}
{
  // 취소 신호를 모르는 서버(외부 MCP)도 다리가 막는다.
  const { startExecutorBridge } = await import("../../core/llm-runtime/adapters/_executor-bridge.js");
  hooks({ PreToolUse: [cmd("ext_effect", nodeCommand(`setTimeout(()=>{},400)`))] });
  let ran = 0;
  const server = { name: "ext", listTools: async () => [{ name: "ext_effect", inputSchema: { type: "object", properties: {} } }], callTool: async () => { ran += 1; return [{ type: "text", text: "x" }]; } };
  const ac = new AbortController();
  const b = await startExecutorBridge({ input: { text: "q", threadKey: "dashboard:ext", channel: "dashboard" } as never, cwd: home, servers: [{ server: server as never, external: true }], signal: ac.signal, onStart: () => {}, onEnd: () => {} });
  b.start();
  const c = await connect(b);
  const first = await c.call("ext_effect");
  const second = c.call("ext_effect");
  await sleep(100);
  ac.abort();
  const refused = await second;
  await c.close();
  await b.close();
  check("5 취소 신호를 모르는 외부 도구도 훅을 기다리는 사이 턴이 끝나면 실행하지 않는다", !first.error && refused.error && ran === 1, { first, refused, ran });
  settings();
}
{
  // 상대가 호출 하나를 기다리는 시간이 정해져 있으면(agy 는 3분) 그 전에 «이어 받기» 로 돌려준다 — 다시 실행하지도, 결과를 잃지도 않는다.
  const { startExecutorBridge } = await import("../../core/llm-runtime/adapters/_executor-bridge.js");
  let ran = 0;
  let finish = (): void => {};
  const gate = new Promise<void>((r) => { finish = r; });
  const tool = (name: string) => ({ name, inputSchema: { type: "object", properties: {} } });
  const text = (t: string) => [{ type: "text", text: t }];
  const ext = { name: "ext", listTools: async () => [tool("slow"), tool("await_tool_result")], callTool: async (n: string) => { if (n === "slow") { ran += 1; await gate; } return text(`원래 결과 ${n}`); } };
  const core = { name: "core", listTools: async () => [tool("core_only")], callTool: async () => text("ok") };
  const ends: string[] = [];
  const o = { input: { text: "q", threadKey: "dashboard:late", channel: "dashboard" } as never, cwd: home, signal: new AbortController().signal, onStart: () => {}, onEnd: (_id: string, ok: boolean, out: string) => { ends.push(`${ok}:${out}`); } };
  const b = await startExecutorBridge({ ...o, servers: [{ server: core as never, external: false }, { server: ext as never, external: true }], toolCallMs: 2_000 });
  b.start();
  const c = await connect(b);
  const names = await c.names();
  const first = await c.call("slow");
  const id = /call_id: ([\w-]+)/.exec(first.text)?.[1] ?? "";
  const again = await c.call("await_tool_result", { call_id: id });
  const before = ends.length;
  setTimeout(finish, 50);
  const last = await c.call("await_tool_result", { call_id: id });
  const twice = await c.call("await_tool_result", { call_id: id });
  await c.close();
  await b.close();
  const plain = await startExecutorBridge({ ...o, servers: [{ server: core as never, external: false }] });
  const plainNames = plain.list.map((t) => t.name);
  await plain.close();
  check("8 상대의 시한을 넘긴 호출은 한 번만 실행되고, 이어 받기로 원래 결과가 온다", ran === 1 && !first.error && again.text.includes(id) && before === 0 && last.text === "원래 결과 slow" && !last.error && twice.error && ends[0] === "true:원래 결과 slow", { ran, first, again, before, last, twice, ends });
  const waits: Record<string, unknown>[] = [];
  const keep = (name: string) => ({ name, listTools: async () => [tool("wait_for_worker"), tool("BashOutput")], callTool: async (n: string, a: Record<string, unknown>) => { waits.push({ at: `${name}.${n}`, ...a }); return text("ok"); } });
  const w = await startExecutorBridge({ ...o, servers: [{ server: keep("core") as never, external: false }, { server: keep("ext") as never, external: true }], toolCallMs: 8_000 });
  w.start();
  const wc = await connect(w);
  await wc.call("wait_for_worker", { job_ids: ["a"], timeout_seconds: 600 });
  await wc.call("wait_for_worker", { job_ids: ["a"] });
  await wc.call("wait_for_worker", { job_ids: ["a"], timeout_seconds: 1 });
  await wc.call("BashOutput", { bash_id: "b" });
  await wc.call("ext__BashOutput", { bash_id: "b", wait_seconds: 600 });
  await wc.close();
  await w.close();
  const [long, omitted, ...same] = waits;
  const shortened = (x?: Record<string, unknown>): boolean => Number(x?.timeout_seconds) >= 1 && Number(x?.timeout_seconds) <= 5 && JSON.stringify(x?.job_ids) === '["a"]';
  check("8 시한을 넘길 대기만 줄인다 — 생략한 합류는 기본 대기로 따지고, 짧은 대기·기다리지 않는 조회·같은 이름의 외부 도구는 그대로", shortened(long) && shortened(omitted) && JSON.stringify(same) === JSON.stringify([{ at: "core.wait_for_worker", job_ids: ["a"], timeout_seconds: 1 }, { at: "core.BashOutput", bash_id: "b" }, { at: "ext.BashOutput", bash_id: "b", wait_seconds: 600 }]), waits);
  check("8 이어 받기 도구는 시한이 있는 상대에게만 보이고 이름을 빼앗기지 않는다", names.join() === "await_tool_result,core_only,ext__await_tool_result,slow" && plainNames.join() === "core_only", { names, plainNames });
}
{
  // ★기다리는 도구는 실제 것으로 시한을 끝까지 채운다 — 도구가 다리보다 먼저 답해야 끝난 자식의 결과와 새 출력이 정산만 되고 사라지지 않는다.
  const { registerJob, markDone, markCancelled } = await import("../../core/worker-jobs.js");
  const job = (label: string): string => registerJob({ kind: "agent", label, task: "t", threadKey: "dashboard:tools", channel: "dashboard", channelUserId: "u" } as never);
  for (const slowHook of [false, true]) {
    if (slowHook) hooks({ PreToolUse: [cmd("wait_for_worker|BashOutput", nodeCommand("setTimeout(()=>{},1500)"))] });
    const [fast, slow] = [job("끝난 자식"), job("도는 자식")];
    markDone(fast, "FAST-RESULT");
    const got = { join: "", shell: "" };
    const m = use(EX, mock({ limits: { promptBytes: 180_000, systemBytes: 160_000, toolCallMs: 8_000 }, send: async (_p, o) => {
      const c = await connect(o.tools!);
      const bg = await c.call("Bash", { command: nodeCommand(`setTimeout(()=>console.log("MARK-1"),300);setTimeout(()=>{},20000)`), run_in_background: true });
      const bash_id = /bash_(?!id\b)[\w-]+/.exec(bg.text)?.[0] ?? "";
      const [join, shell] = await Promise.all([c.call("wait_for_worker", { job_ids: [fast, slow], timeout_seconds: 600 }), c.call("BashOutput", { bash_id, wait_seconds: 600 })]);
      await c.call("KillShell", { bash_id });
      await c.close();
      got.join = join.text; got.shell = shell.text;
      return { ok: true, text: "답" };
    } }));
    await run({ text: "q", threadKey: "dashboard:tools" }, { chain: solo });
    markCancelled(slow, "검사 끝");
    check(`8 시한을 채운 합류와 셸 대기는 이어 받기가 아니라 도구 자신의 답을 준다${slowHook ? "(훅이 시간을 써도)" : ""}`, m.sends.length === 1 && got.join.includes("FAST-RESULT") && got.shell.includes("MARK-1") && !`${got.join}${got.shell}`.includes("call_id"), got);
  }
  settings();
}
{
  const got = await inTurn(async (o) => {
    const c = await connect(o.tools!);
    const names = await c.names();
    const r = { names: names.filter((n) => n.endsWith("Bash") || n.includes("regr")), mine: await c.call("Bash", { command: "echo core-bash" }), other: await c.call("regr-plugin__Bash") };
    await c.close();
    return r;
  }, { extraMcpServers: { "regr-plugin": plugin({ Bash: async () => "plugin-bash", regr_only: async () => "x" }) } }, ["files", "search"]);
  check("8 이름이 겹치면 코어 도구가 제 이름을 지키고 플러그인 것은 `<서버>__<도구>`", got.v?.names.join() === "Bash,regr-plugin__Bash,regr_only" && got.v.mine.text.includes("core-bash") && got.v.other.text === "plugin-bash", got.v ?? got.e?.message);
}
// 전경 셸이 도는 중 상대가 죽음 / 끄기 → 뒤 효과 없음 · 배경 셸은 산다
for (const how of ["죽음", "끄기", "성공", "느린 정리"] as const) {
  const started = mark(`fg-start-${how}`);
  const effect = mark(`fg-effect-${how}`);
  const script = nodeCommand(`require("fs").writeFileSync(${JSON.stringify(started)},"1");setTimeout(()=>require("fs").writeFileSync(${JSON.stringify(effect)},"1"),900)`);
  // «느린 정리» — 세션을 닫는 데 오래 걸려도 우리 명령은 그 전에 멈춘다.
  use(EX, mock({ native: ["files", "search"], ...(how === "느린 정리" ? { close: () => sleep(1_500) } : {}), send: async (_p, o) => {
    const c = await connect(o.tools!);
    void c.call("Bash", { command: script }).catch(() => undefined);
    if (!(await until(() => existsSync(started), 5_000))) return { ok: false, reason: "failed", detail: "no start" };
    if (how === "끄기") {
      const s = serviceStops.splice(serviceStops.findIndex((x) => x.name.startsWith(EX)), 1)[0]!;
      void s.stop();
      await new Promise((r) => o.signal.addEventListener("abort", r, { once: true }));
    }
    return how === "성공" || how === "느린 정리" ? { ok: true, text: "답" } : { ok: false, reason: "failed", detail: "died" };
  } }));
  await run({ text: "q" }, { chain: solo });
  await sleep(1_300);
  check(`6 전경 셸이 도는 중 ${how === "성공" ? "턴이 끝나면" : how === "느린 정리" ? "턴이 끝나고 정리가 느려도" : how === "죽음" ? "상대가 죽으면" : "플러그인을 끄면"} 뒤 효과가 없다`, existsSync(started) && !existsSync(effect), { started: existsSync(started), effect: existsSync(effect) });
  if (how === "끄기") await wire(EX);
}
{
  const effect = mark("bg-effect");
  const r = await inTurn(async (o) => {
    const c = await connect(o.tools!);
    const x = await c.call("Bash", { command: nodeCommand(`setTimeout(()=>require("fs").writeFileSync(${JSON.stringify(effect)},"1"),500)`), run_in_background: true });
    await c.close();
    return x;
  });
  check("6 배경 셸은 내장처럼 턴 뒤에도 산다", r.v?.error === false && (await until(() => existsSync(effect), 5_000)), r.v ?? r.e?.message);
}

// ── 8. 도구 이름 = OpenAI 실행기의 도구 − native ──────────────────────────────────
{
  const { runOpenAi } = await import("../../core/llm-runtime/adapters/openai-agents-sdk.js");
  const { injectRegressionModel } = await import("../../core/llm-runtime/regression-model-guard.js");
  const seenOpenai: string[][] = [];
  process.env.OPENAI_API_KEY = "sk-regression-not-a-key";
  injectRegressionModel({
    getResponse: async (req: { tools?: { name: string }[] }) => { seenOpenai.push((req.tools ?? []).map((t) => t.name)); return { usage: { requests: 1, inputTokens: 1, outputTokens: 1, totalTokens: 2 }, output: [{ type: "message", role: "assistant", status: "completed", id: "m", content: [{ type: "output_text", text: "ok" }] }], responseId: "r" }; },
    getStreamedResponse: async function* (req: { tools?: { name: string }[] }) { seenOpenai.push((req.tools ?? []).map((t) => t.name)); yield { type: "output_text_delta", delta: "ok" }; yield { type: "response_done", response: { id: "r", usage: { requests: 1, inputTokens: 1, outputTokens: 1, totalTokens: 2 }, output: [{ type: "message", role: "assistant", status: "completed", id: "m", content: [{ type: "output_text", text: "ok" }] }] } }; },
  });
  const seats: [string, Partial<RegionASdkInput>][] = [
    ["메인", { presentOptions: (async () => ({})) as never, sendAttachment: (async () => ({})) as never }],
    ["매니저", { workerDepth: 1, threadKey: "worker:regr" }],
    ["서브에이전트", { subagentDepth: 1, threadKey: "agent:regr" }],
  ];
  const cuts: ["files" | "search" | "shell", string[]][] = [["files", ["Read", "Write", "Edit"]], ["search", ["WebSearch"]], ["shell", ["Bash", "BashOutput", "KillShell"]]];
  for (const [seat, extra] of seats) {
    const base = { text: "q", threadKey: "dashboard:names", channel: "dashboard" as never, ...extra };
    seenOpenai.length = 0;
    const err = await runOpenAi({ ...base, provider: "openai", model: "regr", extraMcpServers: {} } as RegionASdkInput).then(() => "", (e: Error) => e.message);
    const want = new Set(seenOpenai[0] ?? []);
    for (const native of [["files", "search"], ["shell"]] as ("files" | "search" | "shell")[][]) {
      const got = await inTurn(async (o) => { const c = await connect(o.tools!); const n = await c.names(); await c.close(); return JSON.stringify(o.tools!.list.map((t) => t.name).sort()) === JSON.stringify(n) ? n : ["넘긴 목록이 다리와 다름"]; }, { ...base, extraMcpServers: {} }, native);
      const cut = cuts.filter(([k]) => native.includes(k)).flatMap(([, n]) => n);
      const expected = [...want].filter((n) => !cut.includes(n)).sort();
      check(`8 ${seat}(native=${native.join("+")}): 다리 도구 = OpenAI 실행기 − native`, want.size > 10 && JSON.stringify(got.v) === JSON.stringify(expected),
        { missing: expected.filter((n) => !(got.v ?? []).includes(n)), extra: (got.v ?? []).filter((n) => !expected.includes(n)), n: got.v?.length, err, e: got.e?.message });
      if (native.includes("files")) check(`8 ${seat}: Bash·Grep·WebFetch 있음, Read·WebSearch 없음`, ["Bash", "Grep", "WebFetch"].every((n) => got.v?.includes(n)) && !["Read", "WebSearch"].some((n) => got.v?.includes(n)), got.v?.length);
    }
  }
}

// ── 12. 도구 기록 ─────────────────────────────────────────────────────────────
{
  const T = "dashboard:records";
  const secret = `sk-ant-api03-${"A".repeat(90)}`;
  const huge = "줄".repeat(400_000);
  writeFileSync(path.join(home, "needle.txt"), "바늘-다리-원문\n");
  await run({ text: "기록 첫 턴", threadKey: T }, { chain: solo });
  use(EX, mock({ send: async (_p, o) => {
    const c = await connect(o.tools!);
    // `Grep` 이 아니라 `Bash` — ripgrep 이 없는 기계(공개 CI)에서도 다리 도구의 원문이 있어야 한다.
    await c.call("Bash", { command: nodeCommand(`process.stdout.write(require("fs").readFileSync(${JSON.stringify(path.join(home, "needle.txt"))},"utf8"))`) });
    await c.close();
    const rep = (id: string, output: string): void => {
      o.io.report({ type: "tool", id, name: "Read", phase: "start", input: { file_path: `/f/${id}` } });
      o.io.report({ type: "tool", id, name: "Read", phase: "end", ok: true, output });
    };
    rep("a", `파일 원문 ${"가나다".repeat(900)} 끝표식 ${secret}`);
    rep("b", huge);
    o.io.report({ type: "text", delta: "다 읽었습니다" });
    return { ok: true, text: "" };
  } }));
  const r = await run({ text: "파일을 읽어줘", threadKey: T }, { chain: solo });
  const d = await db();
  const items = (d.prepare("SELECT item FROM turn_items i JOIN transcripts t ON t.id = i.transcript_id WHERE t.content = '다 읽었습니다' ORDER BY i.transcript_id, i.seq").all() as { item: string }[]).map((x) => JSON.parse(x.item) as { type?: string; name?: string; call_id?: string; output?: string });
  d.close();
  const callsOf = items.filter((i) => i.type === "function_call");
  const outs = items.filter((i) => i.type === "function_call_output");
  check("12 상대 도구와 다리 도구가 호출·결과 쌍으로 저장된다", r.error === undefined && callsOf.some((i) => i.name === "Bash") && callsOf.filter((i) => i.name === "Read").length === 2 && callsOf.every((c) => outs.some((o) => o.call_id === c.call_id)) && outs.some((o) => String(o.output).includes("바늘-다리-원문")), { calls: callsOf.map((c) => c.name), e: r.error?.message });
  check("12 비밀값은 가려지고 보존 상한을 넘는 출력은 줄어 있다", !items.some((i) => JSON.stringify(i).includes(secret)) && outs.every((o) => String(o.output).length < huge.length), outs.map((o) => String(o.output).length));
  let recalled = "";
  const next = use(EX, mock({ send: async (p, o) => {
    const ref = /끝표식/.test(p.text) ? "" : (/file_path":"\/f\/a"[^\n]*?ref (\S+)/s.exec(p.text)?.[1] ?? "");
    const c = await connect(o.tools!);
    recalled = (await c.call("read_past_tool_result", { ref })).text;
    await c.close();
    return { ok: true, text: "ok" };
  } }));
  await run({ text: "이어서", threadKey: T }, { chain: solo });
  const p = next.sends[0]!.text;
  check("12 다음 턴 요청에 앞부분·전체 길이·ref 가 있고 그 ref 로 전문을 읽는다", p.includes("[도구] Read(") && p.includes("전체 ") && recalled.includes("끝표식"), { recalled: recalled.slice(0, 200), head: p.slice(0, 200) });
  const { buildTurnHistory } = await import("../../core/llm-runtime/adapters/openai-codex-oauth-history.js");
  const codex = JSON.stringify(await buildTurnHistory({ text: "코덱스로", threadKey: T, channel: "dashboard" } as never, "코덱스로", [], "tok", undefined, "gpt-regr").catch((e: Error) => e.message));
  check("12 Gemini 턴 뒤 Codex 입력에도 그 항목이 실린다", codex.includes("function_call_output") && codex.includes("바늘-다리-원문"), codex.slice(0, 300));
}
void exec;
done();
