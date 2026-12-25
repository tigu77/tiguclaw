/** `claude-summary-shared` 의 자식 — 홈(`~/.claude/projects` 포함)을 통째로 격리하고, 세션 파일까지 쓰는 가짜 SDK 로 실제 경로를 돌린다. */
import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { childCollector } from "./_child-checks.js";
import { assertIsolated, fakeNetwork } from "./_framework.js";

assertIsolated();
const home = fs.mkdtempSync(path.join(process.env.TIGUCLAW_HOME!, "claude-summary-"));
process.env.TIGUCLAW_HOME = home;
process.env.HOME = home;
process.env.USERPROFILE = home;
process.env.ANTHROPIC_API_KEY = "regression-fake-key";
globalThis.fetch = fakeNetwork(async () => { throw new Error("regression: network is off"); }) as unknown as typeof fetch;
const projects = path.join(home, ".claude", "projects", "p");
fs.mkdirSync(projects, { recursive: true });

const { initStore, getDb, invalidateResume, setContextBoundary, SESSION_STORAGE_CHANNEL: CH } = await import("../../store/sessions.js");
// 새 칸이 없는 옛 DB 로 시작한다 — 이 파일의 모든 확인이 업데이트한 사용자의 DB 위에서 돈다.
{
  const file = path.join(home, "data", "tiguclaw.db");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const c = new (await import("better-sqlite3")).default(file);
  c.exec(`CREATE TABLE thread_summaries (thread_key TEXT PRIMARY KEY, summary TEXT NOT NULL, compacted_through INTEGER NOT NULL, updated_at INTEGER NOT NULL);
          INSERT INTO thread_summaries VALUES ('dashboard:cs-from-old-db', '옛 요약', 3, 1);`);
  c.close();
}
initStore();
const mem = await import("../../store/memory.js");
const S = await import("../../store/thread-summaries.js");
const { resetThreadContext } = await import("../../store/thread-reset.js");
const { recordChatMessage } = await import("../../store/chat-log.js");
const { forkThread, newForkKey } = await import("../../core/thread-fork.js");
const { runRegionA } = await import("../../core/llm-runtime/index.js");
const { withFakeClaudeQuery } = await import("../../core/llm-runtime/adapters/claude-agent-sdk.js");
const H = await import("../../core/llm-runtime/adapters/openai-codex-oauth-history.js");
const db = getDb();
const { check, done } = childCollector();
const spec = { adapter: "claude", provider: "anthropic", model: "claude-fake" } as const;

/** 겹치지 않는 «지금». */
let last = 0;
const tick = (): number => { while (Date.now() <= last) { /* 1ms */ } return (last = Date.now()); };

// ── 가짜 SDK — 세션 파일에 줄을 쓰고, 압축은 실제 순서(Pre → Post(전문) → 요약 줄 → 경계)로 낸다 ──
const fileOf = (sid: string): string => path.join(projects, `${sid}.jsonl`);
interface Line { uuid: string; type: string; text: string }
const linesOf = (sid: string): Line[] => fs.readFileSync(fileOf(sid), "utf8").trim().split("\n").map((l) => {
  const o = JSON.parse(l) as { uuid: string; type: string; message: { content: string | { text: string }[] } };
  return { uuid: o.uuid, type: o.type, text: typeof o.message.content === "string" ? o.message.content : o.message.content.map((c) => c.text).join("") };
});
const write = (sid: string, type: "user" | "assistant", text: string, extra: Record<string, unknown> = {}): string => {
  const uuid = randomUUID();
  fs.appendFileSync(fileOf(sid), JSON.stringify({ type, uuid, timestamp: new Date(tick()).toISOString(), message: { role: type, content: type === "user" ? text : [{ type: "text", text }] }, ...extra }) + "\n");
  return uuid;
};
type Meta = { preserved_segment?: { head_uuid: string }; preserved_messages?: { uuids: string[] } };
interface Compact {
  summary: string;
  /** 원문으로 남긴 구간의 표시 — 세션 파일의 지금 줄들을 보고 정한다. */
  kept?: (lines: Line[]) => Meta;
  between?: () => void;
  /** 전문만 오고 끝난 압축(실패) · 전문 없이 경계만 온 압축. */
  only?: "text" | "boundary";
}
interface Script { compacts?: Compact[]; answer?: string; fail?: boolean; afterResult?: Compact; failResume?: boolean }
interface Call { resume?: string; prompt: string }
const calls: Call[] = [];
type Hooks = Record<"PreCompact" | "PostCompact", [{ hooks: [(i: Record<string, unknown>) => Promise<unknown>] }]>;
const fakeFor = (text: string, s: Script) => ({ prompt, options: o }: { prompt: unknown; options: { resume?: string; hooks: Hooks } }) =>
  (async function* () {
    const sent = typeof prompt === "string" ? prompt : JSON.stringify((await (prompt as AsyncIterable<unknown>)[Symbol.asyncIterator]().next()).value);
    calls.push({ ...(o.resume !== undefined ? { resume: o.resume } : {}), prompt: sent });
    if (s.failResume === true && o.resume !== undefined) throw new Error("claude-agent-sdk error: process exited with code 1");
    const sid = o.resume ?? randomUUID();
    const sys = { type: "system", session_id: sid };
    yield { ...sys, subtype: "init", model: spec.model };
    write(sid, "user", text);
    const compact = async function* (c: Compact) {
      await o.hooks.PreCompact[0].hooks[0]({ session_id: sid, trigger: "auto" });
      const meta = c.kept?.(linesOf(sid)) ?? {};
      if (c.only !== "boundary") await o.hooks.PostCompact[0].hooks[0]({ session_id: sid, trigger: "auto", transcript_path: fileOf(sid), compact_summary: c.summary });
      c.between?.();
      if (c.only === "text") return;
      write(sid, "user", `This session is being continued. ${c.summary}`, { isCompactSummary: true });
      tick();
      yield { ...sys, subtype: "compact_boundary", compact_metadata: { trigger: "auto", pre_tokens: 9, post_tokens: 1, ...meta } };
    };
    for (const c of s.compacts ?? []) yield* compact(c);
    if (s.fail === true) throw new Error("synthetic stream error");
    const answer = s.answer ?? `답(${text})`;
    const uuid = write(sid, "assistant", answer);
    const usage = { input_tokens: 10, output_tokens: 1 };
    yield { type: "assistant", uuid, session_id: sid, parent_tool_use_id: null, message: { id: uuid, role: "assistant", model: spec.model, content: [{ type: "text", text: answer }] } };
    yield { type: "result", subtype: "success", is_error: false, result: answer, session_id: sid, num_turns: 1, modelUsage: {}, usage };
    if (s.afterResult !== undefined) {
      yield* compact(s.afterResult);
      yield { type: "assistant", session_id: sid, parent_tool_use_id: null, message: { id: "auto", role: "assistant", model: spec.model, content: [{ type: "text", text: "자동 턴" }] } };
      yield { type: "result", subtype: "success", is_error: false, result: "자동 턴", session_id: sid, num_turns: 1, modelUsage: {}, usage };
    }
  })();

const logs: string[] = [];
const realLog = console.log.bind(console);
console.log = (...a: unknown[]) => { const t = a.map(String).join(" "); if (t.startsWith("[claude-compact]")) logs.push(t); else realLog(...a); };
/** Claude 턴 하나 — 화면 기록까지 남기고 완료 턴 id 를 돌려준다. */
const claude = async (tk: string, text: string, s: Script = {}): Promise<string | undefined> => {
  tick();
  try {
    const out = await withFakeClaudeQuery(fakeFor(text, s) as never, () =>
      runRegionA({ threadKey: tk, channel: "dashboard", sessionChannel: CH, text, cwd: home } as never, { specs: [spec] } as never));
    recordChatMessage({ threadKey: tk, channel: "dashboard", role: "user", text, ts: tick() } as never);
    recordChatMessage({ threadKey: tk, channel: "dashboard", role: "assistant", text: out.text, ts: tick(), ...(out.turn !== undefined ? { turn: out.turn } : {}) } as never);
    return out.turn?.id;
  } catch (e) {
    if (s.fail !== true) throw e;
    return undefined;
  }
};
/** 다른 모델의 턴 하나. */
const other = (tk: string, text: string, answer = `답(${text})`, items?: unknown[], sent?: string): void => {
  tick();
  mem.appendApiTurn({ channel: CH, threadKey: tk, claudeSessionId: `codex-${randomUUID()}`, userContent: text, assistantContent: answer, ...(items !== undefined ? { items } : {}), ...(sent !== undefined ? { userSent: sent } : {}) } as never);
};
const TOOL = [{ type: "function_call", call_id: "c1", name: "Read", arguments: "{}" }, { type: "function_call_output", call_id: "c1", output: "x" }];
const TOLD = [{ role: "user", text: "작업 중에 한 말" }];

/** 다른 모델이 지금 이 대화에서 받는 것 — 실제 읽기 경로. */
const view = (tk: string): { summary: string; through: number; turns: string[] } => {
  const h = H.storedThreadHistory({ channel: CH, threadKey: tk, provider: "x", adapter: "codex", budget: { instructionsChars: 0, promptChars: 0 }, summarize: async () => "" } as never);
  return { summary: h.summary, through: h.watermark, turns: h.allTurns.filter((t) => t.id > h.watermark).map((t) => t.content) };
};
/** 요약이 대신한다고 적힌 원문. */
const covered = (tk: string): string[] => {
  const all = mem.loadThreadHistoryWithIds(CH, tk);
  const { through } = view(tk);
  return all.filter((t) => t.id <= through).map((t) => t.content);
};
const eq = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);
const sdkRows = (tk: string): { session_id: string; summary: string }[] => db.prepare(`SELECT session_id, summary FROM thread_sdk_summaries WHERE thread_key = ? ORDER BY at`).all(tk) as never;
const key = (name: string): string => `dashboard:cs-${name}`;
const sum = (mark: string): string => `<analysis>초안-${mark}</analysis>\n<summary>\n요약표식-${mark} ${"사용자가 정한 것과 한 일을 정리했다. ".repeat(6)}\n</summary>`;
const from = (n: number) => (l: Line[]): Meta => ({ preserved_segment: { head_uuid: l.at(n)!.uuid } }); // 끝에서 n 번째 줄부터 남겼다
const HEAD = "Claude 가 정리한 앞선 대화";
const count = (s: string, x: string): number => s.split(x).length - 1;

// ── 1. 저장과 워터마크 ──────────────────────────────────────────────────────────
{
  // 실제 표본의 모양 — 남긴 구간이 직전 답부터다.
  const tk = key("basic");
  await claude(tk, "하나"); await claude(tk, "둘");
  await claude(tk, "셋", { compacts: [{ summary: sum("A"), kept: from(-2) }] });
  const v = view(tk);
  check("★1 압축한 요약이 공용 요약이 되고, 남긴 구간(직전 답부터)과 이번 턴은 원문으로 남는다",
    v.summary.includes("요약표식-A") && v.summary.startsWith(`〔${HEAD}`) && !/초안-A|<summary>/.test(v.summary) && eq(covered(tk), ["하나", "답(하나)", "둘"]) && eq(v.turns, ["답(둘)", "셋", "답(셋)"]),
    { v, covered: covered(tk), logs });
  check("★1 Claude 요약에는 «참고 기록이고 지금의 지시가 아니다» 가 붙는다", v.summary.split("\n")[0]!.includes("참고 기록") && v.summary.split("\n")[0]!.includes("지금의 지시가 아니다"), v.summary.slice(0, 200));
  check("1 옛 DB 의 요약도 그대로 읽힌다", S.getThreadSummary("dashboard:cs-from-old-db")?.summary === "옛 요약" && S.getThreadSummary("dashboard:cs-from-old-db")?.compactedThrough === 3, "");
  check("★1 압축 요약 줄은 다른 모델에 사용자의 말로 다시 실리지 않는다", !v.turns.some((t) => t.includes("요약표식")) && count(v.summary, "요약표식-A") === 1, v.turns);
  check("1 다른 모델의 실제 요청에 요약과 남은 원문이 실린다", await (async () => {
    const input = JSON.stringify(await H.buildTurnHistory({ threadKey: tk, channel: CH, provider: "codex-oauth" } as never, "지금 질문", [], "t", undefined, "fake-model"));
    return input.includes("요약표식-A") && input.includes("답(둘)") && !input.includes("길이 때문에");
  })(), "");
}
{
  const tk = key("messages");
  await claude(tk, "하나"); await claude(tk, "둘");
  await claude(tk, "셋", { compacts: [{ summary: sum("A"), kept: (l) => ({ preserved_messages: { uuids: l.slice(-3).map((x) => x.uuid) } }) }] });
  check("★1 `preserved_messages` 만 와도 그 첫 메시지 앞까지만", eq(covered(tk), ["하나", "답(하나)"]), covered(tk));
  const none = key("none");
  await claude(none, "하나");
  await claude(none, "둘", { compacts: [{ summary: sum("A") }] });
  check("1 남긴 구간의 표시가 없으면 전부 요약한 것이다 — 저장 전인 이번 턴은 그래도 원문으로 남는다", eq(covered(none), ["하나", "답(하나)"]) && eq(view(none).turns, ["둘", "답(둘)"]), view(none));
  const lost = key("lost");
  await claude(lost, "하나");
  await claude(lost, "둘", { compacts: [{ summary: sum("A"), kept: () => ({ preserved_segment: { head_uuid: randomUUID() } }) }] });
  const v = view(lost);
  check("★1 남긴 구간을 세션 파일에서 못 찾으면 저장하지 않는다 — 요약 줄은 종전처럼 사용자 글로 실리고 까닭이 로그에 남는다",
    v.summary === "" && v.through === 0 && v.turns.some((t) => t.includes("요약표식-A")) && logs.at(-1)!.includes("찾지 못해"), { v, log: logs.at(-1) });
}
{
  // 늦게 적재된 행 — 실패한 Claude 턴의 줄이 다른 모델의 턴 **뒤** 번호로 들어온다.
  const tk = key("late");
  await claude(tk, "하나");
  await claude(tk, "실패한 말", { fail: true });
  other(tk, "다른 모델에게");
  await claude(tk, "셋", { compacts: [{ summary: sum("A"), kept: from(-1) }] });
  const first = covered(tk);
  await claude(tk, "넷", { compacts: [{ summary: sum("B"), kept: (l) => ({ preserved_segment: { head_uuid: l.find((x) => x.text === "실패한 말")!.uuid } }) }] });
  const second = covered(tk);
  await claude(tk, "다섯", { compacts: [{ summary: sum("C"), kept: from(-1) }] });
  check("★1 늦게 적재된 행: 이 세션이 받았는지 아직 모르는 다른 모델의 구간, 남긴 구간보다 늦은 구간 앞에서 멈추고, 다 확인되면 넘어간다",
    eq(first, ["하나", "답(하나)"]) && eq(second, ["하나", "답(하나)"]) && covered(tk).includes("다른 모델에게") && covered(tk).includes("실패한 말") && covered(tk).at(-1) === "답(넷)",
    { first, second, third: covered(tk) });
}
{
  /** Claude → 다른 모델의 구간 → Claude → (압축). 그 구간을 넘어가나. */
  const passes = async (name: string, mid: (tk: string) => void): Promise<boolean> => {
    const tk = key(`mid-${name}`);
    await claude(tk, "하나");
    mid(tk);
    await claude(tk, "둘");
    await claude(tk, "셋", { compacts: [{ summary: sum("A"), kept: from(-1) }] });
    const c = covered(tk);
    if (!eq(c.slice(0, 2), ["하나", "답(하나)"]) || (c.length !== 2 && c.at(-1) !== "답(둘)")) throw new Error(`${name}: ${JSON.stringify(c)}`);
    return c.length > 2;
  };
  const got = {
    "글만": await passes("text", (tk) => { for (let i = 0; i < 20; i++) other(tk, `엑스${i}`); }),
    "보낸 그대로의 사본": await passes("sent", (tk) => other(tk, "엑스", "답", undefined, "조립된 엑스")),
    "41행 넘음": await passes("rows", (tk) => { for (let i = 0; i < 21; i++) other(tk, `엑스${i}`); }),
    "20만 자 넘음": await passes("chars", (tk) => { other(tk, "가".repeat(100_000), "나".repeat(100_001)); }),
    "도구 기록": await passes("tool", (tk) => other(tk, "엑스", "답", TOOL)),
    "작업 중 추가 지시": await passes("told", (tk) => other(tk, "엑스", "답", TOLD)),
    "글 없이 도구만 쓴 답": await passes("empty", (tk) => other(tk, "엑스", "", TOOL)),
  };
  check("★1 다른 모델의 구간은 Claude 가 통째로 받은 것만 요약이 대신한다(상한 밖·도구 기록·추가 지시·글 없는 답이 있으면 그 앞에서 멈춘다)",
    eq(got, { "글만": true, "보낸 그대로의 사본": true, "41행 넘음": false, "20만 자 넘음": false, "도구 기록": false, "작업 중 추가 지시": false, "글 없이 도구만 쓴 답": false }), got);
}
{
  const tk = key("twice");
  await claude(tk, "하나"); await claude(tk, "둘");
  await claude(tk, "셋", { compacts: [{ summary: sum("A"), kept: from(-3) }, { summary: sum("B"), kept: from(-2) }] });
  const v = view(tk);
  check("1 한 턴에 두 번 압축하면 같은 세션의 줄은 하나이고 나중 요약이 남는다", sdkRows(tk).length === 1 && v.summary.includes("요약표식-B") && !v.summary.includes("요약표식-A"), { rows: sdkRows(tk), v });
}

// ── 2. 저장하지 않는 것 ─────────────────────────────────────────────────────────
{
  const failed = key("failed");
  await claude(failed, "하나");
  await claude(failed, "둘", { fail: true, compacts: [{ summary: sum("A"), kept: from(-1) }] });
  check("2 압축 뒤 턴이 실패해도 이미 만든 요약은 남는다", view(failed).summary.includes("요약표식-A") && eq(covered(failed), ["하나", "답(하나)"]), view(failed));

  const stale = key("stale-text");
  await claude(stale, "하나"); await claude(stale, "둘");
  await claude(stale, "셋", { compacts: [{ summary: sum("실패"), kept: from(-3), only: "text" }, { summary: sum("전문없음"), kept: from(-1), only: "boundary" }] });
  check("★2 끝나지 못한 압축의 글을 다음 압축의 범위와 짝지어 저장하지 않는다", S.getThreadSummary(stale) === undefined, view(stale));

  const cleared = key("cleared");
  await claude(cleared, "하나");
  await claude(cleared, "둘", { compacts: [{ summary: sum("A"), kept: from(-1), between: () => { tick(); resetThreadContext(CH, cleared); } }] });
  check("★2 압축 중 대화를 비우면 저장하지 않는다(지운 대화가 요약으로 되살아나지 않는다)", S.getThreadSummary(cleared) === undefined, view(cleared));
  await claude(cleared, "셋"); await claude(cleared, "넷");
  await claude(cleared, "다섯", { compacts: [{ summary: sum("B"), kept: from(-1) }] });
  check("2 비운 적 있는 대화의 다음 압축은 비운 뒤의 기록만 대신한다", !covered(cleared).includes("하나") && covered(cleared).includes("셋") && covered(cleared).at(-1) === "답(넷)", covered(cleared));
  resetThreadContext(CH, cleared);
  check("★2 비우면 Claude 요약도 지운다", S.getThreadSummary(cleared) === undefined && sdkRows(cleared).length === 0, sdkRows(cleared));
  // 이 표를 모르는 옛 버전으로 되돌려 비웠다 — 줄은 남지만 경계 앞의 것이라 다시 올려도 되살아나지 않고, 그 뒤 압축은 다시 실린다.
  const old = key("cleared-by-old");
  await claude(old, "지울 말", { compacts: [{ summary: sum("OLD"), kept: from(-1) }] });
  const had = view(old).summary.includes("요약표식-OLD");
  setContextBoundary(CH, old, Date.now());
  const gone = S.getThreadSummary(old);
  await new Promise((r) => setTimeout(r, 5));
  await claude(old, "새 말", { compacts: [{ summary: sum("NEW"), kept: from(-1) }] });
  check("2 옛 버전에서 비운 대화는 다시 올려도 지운 요약이 되살아나지 않는다", had && gone === undefined && !view(old).summary.includes("요약표식-OLD") && view(old).summary.includes("요약표식-NEW"), { had, gone, now: view(old) });

  const auto = key("auto");
  await claude(auto, "하나");
  await claude(auto, "둘", { afterResult: { summary: sum("A"), kept: from(-1) } });
  check("2 누구 것인지 모르는 신호(첫 답 뒤 자동 턴의 압축)는 저장하지 않는다", S.getThreadSummary(auto) === undefined, view(auto));

  const short = key("short");
  await claude(short, "하나");
  await claude(short, "둘", { compacts: [{ summary: `<analysis>${"길게 ".repeat(50)}</analysis><summary>짧음</summary>`, kept: from(-1) }] });
  check("2 본문이 너무 짧은 요약은 저장하지 않는다(초안은 세지 않는다)", S.getThreadSummary(short) === undefined, view(short));

  const derived = "agent:cs-derived";
  await claude(derived, "하나");
  await claude(derived, "둘", { compacts: [{ summary: sum("A"), kept: from(-1) }] });
  check("2 파생 스레드는 저장하지 않고 종전처럼 요약 줄을 글로 싣는다", S.getThreadSummary(derived) === undefined && view(derived).turns.some((t) => t.includes("요약표식-A")), view(derived));
}

// ── 3. 세션이 바뀐 대화 · 우리 접기와의 만남 ─────────────────────────────────────────
{
  const tk = key("sessions");
  await claude(tk, "하나"); await claude(tk, "둘");
  await claude(tk, "셋", { compacts: [{ summary: sum("A"), kept: from(-1) }] });
  const before = view(tk).through;
  invalidateResume(CH, tk);
  await claude(tk, "넷");
  await claude(tk, "다섯", { compacts: [{ summary: sum("B"), kept: from(-1) }] });
  const v = view(tk);
  check("★3 세션이 바뀐 뒤의 요약은 앞 세션의 요약을 지우지 않는다 — 시간순으로 둘 다 실리고 범위는 이어진다",
    sdkRows(tk).length === 2 && count(v.summary, HEAD) === 2 && count(v.summary, S.SUMMARY_SECTION_SEP) === 1 && v.summary.indexOf("요약표식-A") >= 0 && v.summary.indexOf("요약표식-A") < v.summary.indexOf("요약표식-B") && v.through >= before && eq(v.turns.slice(-2), ["다섯", "답(다섯)"]), { v, before });

  // 답한 뒤 접기 — 합쳐 저장한다.
  const budget = { instructionsChars: 0, promptChars: 0 };
  const fold = (summarize: () => Promise<string>, k = tk) => H.compactThreadHistory({ channel: CH, threadKey: k, provider: `cs-${k}`, adapter: "codex", postTurn: true, budget, summarize });
  for (let i = 0; i < 40; i++) other(tk, `긴말${i} ${"가".repeat(2_500)}`, `긴답${i} ${"나".repeat(2_500)}`);
  await fold(async () => `접은조각 ${"정리했다 ".repeat(30)}`);
  const f = view(tk);
  check("★3 답한 뒤 접기는 Claude 요약 뒤에 이어 붙이고 합쳐 저장한다 — 글은 한 번씩, 요약 줄은 계속 빠진다",
    count(f.summary, "요약표식-A") === 1 && count(f.summary, "요약표식-B") === 1 && f.summary.includes("접은조각") && sdkRows(tk).length === 0 && f.through > v.through && !mem.loadThreadHistoryWithIds(CH, tk).some((t) => t.content.includes("요약표식")),
    { sum: f.summary.slice(0, 200), rows: sdkRows(tk).length });

  // 접는 사이 Claude 가 압축했다.
  const race = key("race");
  await claude(race, "하나");
  for (let i = 0; i < 40; i++) other(race, `긴말${i} ${"가".repeat(2_500)}`, `긴답${i} ${"나".repeat(2_500)}`);
  let release: () => void = () => {};
  let entered: () => void = () => {};
  const inside = new Promise<void>((r) => { entered = r; });
  const folding = fold(async () => { entered(); await new Promise<void>((r) => { release = r; }); return `접은조각 ${"정리했다 ".repeat(30)}`; }, race);
  await inside;
  await claude(race, "둘", { compacts: [{ summary: sum("R"), kept: from(-1) }] });
  release();
  await folding;
  check("★3 접는 사이 저장된 Claude 요약을 옛 상태의 접기가 덮지 않는다", view(race).summary.includes("요약표식-R") && !view(race).summary.includes("접은조각"), view(race).summary.slice(0, 200));
}

// ── 4. Claude 의 입력은 그대로 ─────────────────────────────────────────────────────
{
  /** 같은 대화를 요약 저장 있음/없음으로 돌려 다음 턴이 받은 것을 비교한다. */
  const nextInput = async (stored: boolean, before: (tk: string) => void, s: Script = {}): Promise<Call[]> => {
    const tk = key("input"); // 같은 이름이어야 상황 안내까지 같은 글이 된다
    for (const t of ["transcripts", "transcript_index", "threads", "thread_sdk_summaries", "thread_summaries", "context_boundaries", "chat_log"]) db.prepare(`DELETE FROM ${t}`).run();
    await claude(tk, "하나"); await claude(tk, "둘");
    await claude(tk, "셋", { compacts: [{ summary: sum("A"), kept: from(-1) }] });
    if (S.getThreadSummary(tk) === undefined) throw new Error("재현 조건: 저장되지 않았다");
    if (!stored) S.clearThreadSummary(CH, tk);
    before(tk);
    calls.length = 0;
    await claude(tk, "넷", s);
    return calls.slice();
  };
  /** 시각·세션 id 는 돌릴 때마다 다르다. */
  const norm = (cs: Call[]) => cs.map((c) => ({ resumed: c.resume !== undefined, prompt: c.prompt.replace(/[0-9a-f]{8}-[0-9a-f-]{27}/g, "ID").replace(/\d{1,2}:\d{2}(:\d{2})?/g, "T").replace(/\d{4}-\d{2}-\d{2}T?[\d:.Z]*/g, "D") }));
  /** 업데이트로 작동 지침이 바뀐 것과 같다 — 저장된 세션의 지침 해시가 지금과 다르다. */
  const rules = (tk: string): void => { db.prepare(`UPDATE threads SET system_prompt_hash = 'old' WHERE channel_thread_id = ?`).run(tk); };
  const cases = {
    "이어 가기": [() => {}, {}] as const,
    "지침이 바뀌어 새로 시작": [rules, {}] as const,
    "이어 열기 실패 뒤 새로 시작": [() => {}, { failResume: true }] as const,
  };
  const bad: unknown[] = [];
  for (const [name, [before, s]] of Object.entries(cases)) {
    const [a, b] = [norm(await nextInput(true, before, s)), norm(await nextInput(false, before, s))];
    const fresh = a.at(-1)!;
    const shape = name === "이어 가기" ? fresh.resumed && !fresh.prompt.includes("요약표식") : !fresh.resumed && count(fresh.prompt, "요약표식-A") === 1 && !fresh.prompt.includes(HEAD) && fresh.prompt.includes("답(둘)");
    if (!eq(a, b) || !shape) bad.push({ name, a: a.map((c) => [c.resumed, c.prompt.slice(-600)]), b: b.map((c) => [c.resumed, c.prompt.slice(-600)]) });
  }
  check("★4 공용 요약이 있든 없든 다음 Claude 턴이 받는 것은 같다(이어 가기·지침 변경 뒤 새로 시작·이어 열기 실패)", bad.length === 0, bad);
}

// ── 5. 가지치기 ──────────────────────────────────────────────────────────────────
{
  /** 실제처럼 — uuid 는 새로, **마지막 줄만** 복제한 시각으로, 물려받은 줄에 표시. */
  const sdk = {
    forkSession: async (sid: string, opts: { upToMessageId?: string } = {}) => {
      const src = fs.readFileSync(fileOf(sid), "utf8").trim().split("\n").map((l) => JSON.parse(l) as Record<string, unknown>);
      const end = opts.upToMessageId === undefined ? src.length : src.findIndex((l) => l.uuid === opts.upToMessageId) + 1;
      const now = new Date(tick()).toISOString();
      const ns = randomUUID();
      fs.writeFileSync(fileOf(ns), src.slice(0, end).map((l, i) => JSON.stringify({ ...l, uuid: randomUUID(), forkedFrom: { sessionId: sid, messageUuid: l.uuid }, ...(i === end - 1 ? { timestamp: now } : {}) })).join("\n") + "\n");
      return { sessionId: ns };
    },
    sessionKnown: async () => true,
  };
  const fork = async (tk: string, turn?: string) => { const k = newForkKey(); const r = await forkThread(tk, k, sdk as never, turn); tick(); return { k, r }; };

  const P = key("fork");
  const one = await claude(P, "하나"); const two = await claude(P, "둘");
  await claude(P, "셋", { compacts: [{ summary: sum("P"), kept: from(-1) }] });
  await claude(P, "넷");
  const old = await fork(P, one);
  const oldView = view(old.k);
  check("★5 Claude 만 쓴 대화는 압축 뒤에도 옛 답에서 갈라지고, 뒤 내용을 담은 요약은 물려주지 않는다", old.r.ok && eq(oldView, { summary: "", through: 0, turns: ["하나", "답(하나)"] }), { r: old.r, oldView });
  const end = await fork(P);
  check("5 끝에서 가르면 요약과 범위를 그대로 물려받는다", end.r.ok && eq(view(end.k), view(P)) && view(end.k).summary.includes("요약표식-P"), { child: view(end.k), parent: view(P) });

  // 가지의 첫 턴 압축 — 남긴 구간이 복제본의 마지막 답부터(그 줄의 시각은 복제한 시각이다).
  const kid = await fork(P, two);
  await claude(kid.k, "가지-1", { compacts: [{ summary: sum("K1"), kept: from(-2) }] });
  const k1 = covered(kid.k);
  await claude(kid.k, "가지-2", { compacts: [{ summary: sum("K2"), kept: from(-1) }] });
  check("★5 가지의 첫 턴 압축: 복제하며 바뀐 시각에 속지 않고 남긴 답(둘)은 원문으로 남는다 · 그 뒤 압축은 가지의 말까지 대신한다",
    kid.r.ok && eq(k1, ["하나", "답(하나)", "둘"]) && eq(covered(kid.k), ["하나", "답(하나)", "둘", "답(둘)", "가지-1", "답(가지-1)"]), { r: kid.r, k1, k2: covered(kid.k) });

  // 가지의 가지 — 1차 가지에서 더 말한 뒤 다시 가른다. 남긴 구간은 1차 복제의 마지막 답(옮겨 온 복제 시각)부터.
  const mid = await fork(P, two);
  await claude(mid.k, "가지-1"); await claude(mid.k, "가지-2");
  const grand = await fork(mid.k);
  await claude(grand.k, "손자-1", { compacts: [{ summary: sum("G"), kept: (l) => ({ preserved_segment: { head_uuid: l.find((x) => x.text === "답(둘)")!.uuid } }) }] });
  const g = covered(grand.k);
  await claude(grand.k, "손자-2", { compacts: [{ summary: sum("G2"), kept: from(-1) }] });
  check("★5 가지의 가지: 남긴 구간이 1차 복제의 마지막 답부터면 그 답부터 원문으로 남고, 그 뒤 압축은 모두 대신한다",
    grand.r.ok && eq(g, ["하나", "답(하나)", "둘"]) && covered(grand.k).at(-1) === "답(손자-1)" && covered(grand.k).includes("가지-2"), { g, g2: covered(grand.k) });

  // 우리 요약과 섞인 대화 · 합쳐진 뒤
  const M = key("fork-mixed");
  const m1 = await claude(M, "하나"); const m2 = await claude(M, "둘");
  const upTo = mem.loadThreadHistoryWithIds(CH, M).find((t) => t.content === "답(하나)")!.id;
  S.upsertThreadSummary({ threadKey: M, summary: "우리 요약", compactedThrough: upTo });
  await claude(M, "셋", { compacts: [{ summary: sum("M"), kept: from(-1) }] });
  const m3 = await claude(M, "넷");
  const a = await fork(M, m2);
  const b = await fork(M, m3);
  check("★5 섞인 대화: 압축 전 답에서 가르면 우리 요약만, 뒤의 답에서 가르면 둘 다 물려받는다",
    a.r.ok && eq({ ...view(a.k), turns: 0 }, { summary: "우리 요약", through: upTo, turns: 0 }) && b.r.ok && eq({ ...view(b.k), turns: 0 }, { ...view(M), turns: 0 }) && view(b.k).summary.includes("요약표식-M"), { a: [a.r, view(a.k)], b: [b.r, view(b.k)] });
  // 답한 뒤 접기가 합쳐 저장했다 — 워터마크는 «둘» 의 답 뒤가 아니어도 글은 압축 때까지의 내용을 품는다.
  const cur = S.getThreadSummary(M)!;
  db.prepare(`UPDATE thread_sdk_summaries SET through = ? WHERE thread_key = ?`).run(upTo, M); // 범위를 못 넓힌 압축(겹치기만 한다)
  S.upsertThreadSummary({ threadKey: M, summary: cur.summary, compactedThrough: upTo });
  const merged = await fork(M, m2);
  // 끝에서 가른 가지도 «언제까지의 내용을 품었나» 를 물려받는다 — 가지를 옛 답에서 다시 가르면 역시 거절한다.
  const whole = await fork(M);
  const nested = await fork(whole.k, m2);
  await claude(M, "다섯", { compacts: [{ summary: sum("M2"), kept: from(-1) }] });
  const again = await fork(M, m2);
  S.upsertThreadSummary({ threadKey: M, summary: S.getThreadSummary(M)!.summary, compactedThrough: S.getThreadSummary(M)!.compactedThrough });
  const later = await fork(M);
  check("★5 합쳐진 요약이 갈라낼 답 뒤의 내용을 품었으면 거절하고(같은 세션이 다시 압축해도), 끝에서는 갈라진다",
    !merged.r.ok && merged.r.reason === "summarized" && whole.r.ok && !nested.r.ok && nested.r.reason === "summarized" && !again.r.ok && again.r.reason === "summarized" && later.r.ok && view(later.k).summary.includes("요약표식-M2") && m1 !== undefined, { whole: whole.r, merged: merged.r, nested: nested.r, again: again.r, later: later.r });
}
done();
