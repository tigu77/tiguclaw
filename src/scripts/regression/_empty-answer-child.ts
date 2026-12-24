/**
 * `empty-answer-is-not-delivered` 의 자식 — **건넬 것이 없는 턴을 모델 경계부터 진입점 출구까지 실제 경로로 돌린다** (2026-12-18,
 * `docs/decisions/2026-12-18-empty-answer-is-not-delivered.md`).
 *
 * 모델 경계만 가짜다(claude = 가짜 SDK `withFakeClaudeQuery` · openai = 회귀 모델 주입). 그 위는 실제 어댑터 → 실제 퍼사드(`turn_done`·저장) →
 *  실제 `route()` → **진입점 `src/index.ts` 의 try/catch 원문**(잘라내 그대로 실행 — `swallowed-failure-visible` 과 같은 관용구) →
 *  실제 `finishTurnOutput`·`deliverTurnReply`·`replyCommand`·`formatRegionAError` → 실제 이벤트 적재. 채널 전송(`msg.reply`)·사본·훅만 대역이다.
 *  기본 프로파일의 풀에 후보를 **둘** 둔다 — 빈 답이 다음 후보로 넘어가면 모델 호출이 2가 된다.
 *
 * 장면(모델이 차례로 내는 응답):
 *   plainEmpty 글 없음 · plainSpace 공백뿐 · plainTag 제안 태그뿐  ← 건넬 것이 없다(실패 안내 1회 · 저장 0 · 모델 호출 1)
 *   normal 정상 본문 · optEmpty 선택지만 · workEmpty 작업 도구 뒤 무글 · (claude) attachEmpty 첨부만  ← 종전 그대로
 *   hookEmpty 글 없음 + Stop 훅 글 · omitEmpty 글 없음 + 보고 기본 생략 턴  ← 종전 그대로(훅 글 전달 · 내부 처리)
 * 출력: 마지막 줄 JSON `{ rows, direct, after }`.
 */
process.env.OPENAI_API_KEY = "sk-regression-not-a-key";
process.env.ANTHROPIC_API_KEY = "sk-ant-regression-not-a-key"; // 인증 판정 통과용(가짜 SDK 라 쓰이지 않는다)

import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { assertIsolated, fakeNetwork } from "./_framework.js";

type Step = { text?: string; tool?: string };
type Scene = { name: string; steps: Step[][]; hook?: string; omit?: true; synthetic?: true; reinject?: true };
const adapter = process.argv[2] as "claude" | "openai";
assertIsolated();
process.env.TIGUCLAW_HOME = mkdtempSync(path.join(process.env.TIGUCLAW_HOME!, `empty-answer-${adapter}-`));
process.chdir(process.env.TIGUCLAW_HOME);
if (adapter === "claude") process.env.HOME = process.env.TIGUCLAW_HOME;
const POOL = adapter === "claude" ? ["anthropic:claude-fake", "anthropic:claude-fake-b"] : ["openai:gpt-regression", "openai:gpt-regression-b"];
writeFileSync(path.join(process.env.TIGUCLAW_HOME, "settings.json"), JSON.stringify({ models: { default: "pin", profiles: { pin: { pool: POOL } } } }));

const { initStore, getDb } = await import("../../store/sessions.js");
initStore();
const { getEventBus } = await import("../../core/eventbus.js");
const { startEventPersistence } = await import("../../core/event-persist.js");
const RT = await import("../../core/llm-runtime/index.js");
const { route } = await import("../../core/router.js");
const { finishTurnOutput, deliverTurnReply, replyCommand } = await import("../../core/entry/reply-command.js");
const { translate } = await import("../../core/i18n.js");
const { stripInternalRuntimeScaffolding, redactSecrets } = await import("../../core/outbound-sanitize.js");
const { presentFailure } = await import("../../core/llm-runtime/swallowed-failure.js");
const { stoppedByUser, buildReinjectMessage, toSteeringInput } = await import("../../core/steering.js");
const { withResumeNote, noteTurnLimitStop } = await import("../../core/limit-resume.js");
const { failureKind } = await import("../../core/worker-jobs.js");
const { signInGuideFor } = await import("../../core/llm-runtime/sign-in-guide.js");
const { formatResetAt, parseCooldownMs } = await import("../../core/llm-runtime/rate-limit.js");
const bus = getEventBus();
startEventPersistence(bus);

const TAG = (s: string): string => `<next-message>${s}</next-message>`;
const SCENES: Scene[] = [
  { name: "plainEmpty", steps: [[]] },
  { name: "plainSpace", steps: [[{ text: " \n  " }]] },
  { name: "plainTag", steps: [[{ text: TAG("다음 것도 해줘") }]] },
  { name: "normal", steps: [[{ text: "정상" }]] },
  { name: "optEmpty", steps: [[{ tool: "prompt_options" }], []] },
  { name: "workEmpty", steps: [[{ tool: "WORK" }], []] },
  { name: "hookEmpty", steps: [[]], hook: "훅이 덧붙인 안내" },
  { name: "omitEmpty", steps: [[]], omit: true },
  { name: "synthEmpty", steps: [[]], synthetic: true },
  { name: "reinjectSpace", steps: [[{ text: "  " }]], reinject: true },
  ...(adapter === "claude" ? [{ name: "attachEmpty", steps: [[{ tool: "send_file" }], []] }] : []),
];

let scene: Scene = SCENES[0]!;
let modelCalls = 0;
let renders = 0;
let attachSent = 0;
let lastInput: unknown;
const presentOptions = async (): Promise<{ ok: boolean }> => { renders += 1; return { ok: true }; };
const sendAttachment = async (): Promise<{ ok: boolean }> => { attachSent += 1; return { ok: true }; };
const ATTACH = path.join(process.env.TIGUCLAW_HOME, "report.txt");
writeFileSync(ATTACH, "첨부 본문");

type Srv = { instance: { _registeredTools: Record<string, { handler: (a: unknown, e: unknown) => Promise<unknown> }> } };
let wrap: <T>(fn: () => Promise<T>) => Promise<T> = (fn) => fn();
let directSpec: Record<string, unknown>;

if (adapter === "claude") {
  // 네트워크는 막고 «명시적 가짜» 표식만 단다 — 실모델 가드가 가짜 SDK 주입 경로만 연다(`regression-model-guard.ts`).
  (globalThis as unknown as { fetch: unknown }).fetch = fakeNetwork(async () => { throw new Error("REGRESSION_NETWORK_BLOCKED"); });
  const { withFakeClaudeQuery } = await import("../../core/llm-runtime/adapters/claude-agent-sdk.js");
  const fake = ((args: { options: { mcpServers?: Record<string, unknown> } }) => {
    modelCalls += 1;
    const sid = `sess-${scene.name}-${modelCalls}-${Math.random().toString(36).slice(2, 8)}`;
    return (async function* () {
      yield { type: "system", subtype: "init", session_id: sid, model: "claude-fake" };
      let lastText = "";
      let n = 0;
      for (const resp of scene.steps) {
        n += 1;
        let respText = "";
        for (const s of resp) {
          const base = { type: "assistant", session_id: sid, parent_tool_use_id: null };
          if (s.text !== undefined) {
            respText += s.text;
            yield { ...base, message: { id: `m${n}`, role: "assistant", model: "claude-fake", usage: { input_tokens: 100, output_tokens: 7 }, content: [{ type: "text", text: s.text }] } };
          }
          if (s.tool !== undefined) {
            const tool = s.tool === "WORK" ? "Read" : s.tool;
            const tuId = `tu_${n}_${tool}`;
            yield { ...base, message: { id: `m${n}`, role: "assistant", model: "claude-fake", usage: { input_tokens: 100, output_tokens: 7 }, content: [{ type: "tool_use", id: tuId, name: tool === "prompt_options" ? "mcp__prompt-options__prompt_options" : tool === "send_file" ? "mcp__send-file__send_file" : tool, input: {} }] } };
            if (tool === "prompt_options") await (args.options.mcpServers?.["prompt-options"] as Srv).instance._registeredTools.prompt_options!.handler({ question: "만들까요?", options: [{ label: "예" }, { label: "아니요" }] }, {});
            if (tool === "send_file") await (args.options.mcpServers?.["send-file"] as Srv).instance._registeredTools.send_file!.handler({ path: ATTACH }, {});
            yield { type: "user", session_id: sid, parent_tool_use_id: null, message: { role: "user", content: [{ type: "tool_result", tool_use_id: tuId, content: "ok" }] } };
          }
        }
        if (respText !== "") lastText = respText;
        else if (resp.length === 0) lastText = ""; // 글 없는 마지막 응답 — SDK result 는 빈 글
      }
      yield { type: "result", subtype: "success", is_error: false, result: lastText, num_turns: 1, session_id: sid, modelUsage: {}, usage: { input_tokens: 1, output_tokens: 1 } };
    })();
  }) as never;
  wrap = (fn) => withFakeClaudeQuery(fake, fn);
  directSpec = { adapter: "claude", model: "claude-fake", provider: "anthropic" };
} else {
  (globalThis as unknown as { fetch: unknown }).fetch = async () => { throw new Error("REGRESSION_NETWORK_BLOCKED"); };
  const { injectRegressionModel } = await import("../../core/llm-runtime/regression-model-guard.js");
  let turnCalls = 0;
  injectRegressionModel({
    getResponse: async () => { throw new Error("스트림만 쓴다"); },
    async *getStreamedResponse(r: { input?: unknown }) {
      modelCalls += 1;
      turnCalls += 1;
      lastInput = r.input;
      const resp = scene.steps[turnCalls - 1] ?? [{ text: "(대본 밖 요청)" }];
      yield { type: "response_started" };
      const output: unknown[] = [];
      if (resp.length === 0) output.push({ type: "message", id: `m${turnCalls}_0`, role: "assistant", status: "completed", content: [{ type: "output_text", text: "" }] });
      let k = 0;
      for (const s of resp) {
        k += 1;
        if (s.text !== undefined) {
          yield { type: "output_text_delta", delta: s.text };
          output.push({ type: "message", id: `m${turnCalls}_${k}`, role: "assistant", status: "completed", content: [{ type: "output_text", text: s.text }] });
        }
        if (s.tool !== undefined) {
          const name = s.tool === "WORK" ? "find_skills" : s.tool;
          const args = name === "prompt_options" ? { question: "만들까요?", options: [{ label: "예" }, { label: "아니요" }] } : {};
          output.push({ type: "function_call", id: `fc${turnCalls}_${k}`, callId: `c${turnCalls}_${k}`, name, arguments: JSON.stringify(args), status: "completed" });
        }
      }
      yield { type: "response_done", response: { id: `r${turnCalls}`, usage: { inputTokens: 200000, outputTokens: 1, totalTokens: 200001, requests: 1 }, output } };
    },
  });
  wrap = (fn) => { turnCalls = 0; return fn(); };
  directSpec = { adapter: "openai", model: "gpt-regression", provider: "openai" };
}

// ── 진입점 원문 — 턴 결과 처리(try)와 실패 안내(catch), 그리고 실패 문구 함수. 잘라낸 그대로 실행한다. ─────────────────
const ENTRY = readFileSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../index.ts"), "utf8");
const cut = (from: string, to: string): string => {
  const a = ENTRY.indexOf(from);
  const b = ENTRY.indexOf(to, a);
  if (a < 0 || b < 0) throw new Error(`진입점 원문에서 구간을 못 찾았다: ${from.slice(0, 40)} … ${to.slice(0, 40)}`);
  return ENTRY.slice(a, b);
};
const HANDLER_SRC =
  cut("const formatRegionAError = (", "// 빌트인 슬래시 명령(라우터 우회·조기 return)의 응답 통로") +
  cut("  try {\n    const out = await routeP;", "  } finally {\n    // 활동 표시 해제") +
  "  }\n";
const HANDLER_JS = ts.transpileModule(`async function __turn() {\n${HANDLER_SRC}\n}`, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext } }).outputText;

const seen: Array<{ type: string; tk?: string; text?: string }> = [];
bus.subscribe((ev) => {
  const p = (ev.payload ?? {}) as { threadKey?: string; text?: string };
  if (["llm.turn_done", "llm.turn_error", "channel.message.out"].includes(ev.type)) seen.push({ type: ev.type, tk: p.threadKey, text: p.text });
});
const count = (sql: string, ...args: unknown[]): number => (getDb().prepare(sql).get(...args) as { n: number }).n;

const rows: Record<string, unknown>[] = [];
for (const channel of ["http-bridge", "telegram"] as const) {
  for (const s of SCENES) {
    scene = s;
    modelCalls = 0;
    renders = 0;
    attachSent = 0;
    const tk = `${channel === "telegram" ? "telegram" : "dashboard"}:empty-${adapter}-${s.name}`;
    const replies: Array<{ text: string; failed: boolean }> = [];
    const copies: string[] = [];
    let suggestCalls = 0;
    let stopFailureHooks = 0;
    const mark = { kind: "model", asked: false, threw: false };
    const baseMsg = {
      channel,
      channelUserId: "regr-user",
      threadKey: tk,
      text: `질문-${s.name}`,
      receivedAt: Date.now(),
      reply: async (text: string, opts?: { turnFailed?: boolean }): Promise<void> => { replies.push({ text, failed: opts?.turnFailed === true }); },
      presentOptions,
      sendAttachment,
      ...(s.omit === true ? { reportDefault: "omit" as const } : {}),
      ...(s.synthetic === true ? { synthetic: true, turnOrigin: "worker-checkin" as const } : {}),
    };
    // 끼워넣기 잔여 재주입 — 진행 중에 사람이 보낸 말이 소비되지 못해 새 턴이 된다(제품 함수로 만든다 — `synthetic` 이지만 사람 턴).
    const msg = s.reinject === true ? (buildReinjectMessage(baseMsg as never, [toSteeringInput({ ...baseMsg, text: "그럼 두 번째 방법은?" } as never)]) as unknown as typeof baseMsg & { synthetic?: boolean }) : baseMsg;
    bus.publish({ type: "channel.message.in", ts: Date.now(), payload: { channel, threadKey: tk, text: msg.text } });
    const before = seen.length;
    const transcriptsBefore = count("SELECT COUNT(*) AS n FROM transcripts");
    const deps: Record<string, unknown> = {
      routeP: wrap(() => route(msg as never)),
      msg,
      mark,
      bus,
      steeringCh: undefined,
      egressTargets: [],
      turnAc: new AbortController(),
      runStopHooks: async () => ({ additionalContext: s.hook ?? "" }),
      runStopFailureHooks: async () => { stopFailureHooks += 1; },
      fanOutEgress: async (_targets: unknown, text: string) => { copies.push(text); },
      maybeSuggestNextMessage: () => { suggestCalls += 1; },
      STOPPED_NOTICE: () => "중지",
      errorDetail: RT.errorDetail,
      finishTurnOutput, deliverTurnReply, replyCommand, translate, stripInternalRuntimeScaffolding, redactSecrets, presentFailure, stoppedByUser,
      withResumeNote, noteTurnLimitStop, failureKind, signInGuideFor, formatResetAt, parseCooldownMs,
    };
    let err: string | undefined;
    // 진입점의 실패 로그(`handler route failed` + 스택)는 이 자식의 결과 줄을 흐리지 않게 모아만 둔다.
    const logged: string[] = [];
    const quiet = { ...console, error: (...a: unknown[]) => { logged.push(a.map(String).join(" ").slice(0, 200)); } };
    try {
      // eslint-disable-next-line @typescript-eslint/no-implied-eval
      await (new Function(...Object.keys(deps), "console", `${HANDLER_JS}\nreturn __turn();`) as (...a: unknown[]) => Promise<void>)(...Object.values(deps), quiet);
    } catch (e) {
      err = (e instanceof Error ? e.message : String(e)).slice(0, 300);
    }
    await new Promise((r) => setTimeout(r, 150)); // 델타·적재 타이머
    const ev = seen.slice(before).filter((e) => e.tk === tk);
    rows.push({
      channel,
      scene: s.name,
      synthetic: (msg as { synthetic?: boolean }).synthetic === true,
      ...(err !== undefined ? { err } : {}),
      markKind: mark.kind,
      modelCalls,
      renders,
      attachSent,
      replies,
      copies,
      suggestCalls,
      stopFailureHooks,
      failureLogged: logged.filter((l) => l.includes("handler route failed")).length,
      turnDone: ev.filter((e) => e.type === "llm.turn_done").length,
      turnError: ev.filter((e) => e.type === "llm.turn_error").length,
      outEvents: ev.filter((e) => e.type === "channel.message.out").map((e) => e.text ?? ""),
      transcriptsAdded: count("SELECT COUNT(*) AS n FROM transcripts") - transcriptsBefore,
      threadSaved: count("SELECT COUNT(*) AS n FROM threads WHERE channel_thread_id = ?", tk),
      indexed: count("SELECT COUNT(*) AS n FROM transcript_index WHERE thread_key = ?", tk),
      chatLog: (getDb().prepare("SELECT text FROM chat_log WHERE thread_key = ? AND role = 'assistant' ORDER BY id").all(tk) as Array<{ text: string }>).map((r) => r.text),
    });
  }
}

// ── 퍼사드 직접 — 명시 풀([요청 풀, 기본 풀] 체인)에서도 빈 답은 던지지 않고 한 번에 반환한다(풀 안·풀 간 재시도 0). ──────────
const direct: Record<string, unknown> = {};
for (const s of [SCENES[0]!, SCENES[1]!]) {
  scene = s;
  modelCalls = 0;
  const tk = `dashboard:empty-${adapter}-direct-${s.name}`;
  const before = seen.length;
  try {
    const out = (await wrap(() => RT.runRegionA({ channel: "http-bridge", threadKey: tk, text: "직접", cwd: process.env.TIGUCLAW_HOME } as never, { specs: [directSpec, directSpec] } as never))) as { text?: string; emptyAnswer?: boolean };
    direct[s.name] = { modelCalls, emptyAnswer: out.emptyAnswer === true, text: out.text ?? null, turnDone: seen.slice(before).filter((e) => e.tk === tk && e.type === "llm.turn_done").length, threadSaved: count("SELECT COUNT(*) AS n FROM threads WHERE channel_thread_id = ?", tk) };
  } catch (e) {
    direct[s.name] = { err: (e instanceof Error ? e.message : String(e)).slice(0, 300), modelCalls };
  }
}

// ── 풀 폴백 — 요청 풀을 구조적으로 못 써(자격 없음) 기본 풀로 넘어간 턴. 공백뿐인 답엔 고지를 붙이지 않는다(본문엔 붙는다). ─────────
const fallback: Record<string, unknown> = {};
// 고지는 퍼사드(어댑터 무관) 한 곳이라 OpenAI 대역으로만 본다 — 못 쓰는 요청 풀을 가짜 주입 없이 만들 수 있는 쪽이다.
for (const s of (adapter === "openai" ? [{ name: "space", steps: [[{ text: "   " }]] }, { name: "body", steps: [[{ text: "정상" }]] }] : []) as Scene[]) {
  scene = s;
  modelCalls = 0;
  try {
    const out = (await wrap(() => RT.runRegionA({ channel: "http-bridge", threadKey: `dashboard:empty-${adapter}-fallback-${s.name}`, text: "직접", cwd: process.env.TIGUCLAW_HOME } as never, { specs: [{ adapter: "openai", model: "missing-model", provider: "regr-no-such-provider" }] } as never))) as { text?: string; emptyAnswer?: boolean; modelOverrideRejected?: unknown };
    fallback[s.name] = { modelCalls, emptyAnswer: out.emptyAnswer === true, text: out.text ?? "", rejected: out.modelOverrideRejected !== undefined };
  } catch (e) {
    fallback[s.name] = { err: (e instanceof Error ? e.message : String(e)).slice(0, 300), modelCalls };
  }
}

// ── 다음 턴 — 공백뿐인 답으로 끝난 대화에 이어 물으면, 요청 이력에 빈 비서 글이 없다(OpenAI: 요청 입력 항목). ─────────────
scene = { name: "after", steps: [[{ text: "다음 턴" }]] };
modelCalls = 0;
lastInput = undefined;
let afterErr: string | undefined;
try {
  await wrap(() => route({ channel: "http-bridge", channelUserId: "regr-user", threadKey: `dashboard:empty-${adapter}-plainSpace`, text: "이어서", receivedAt: Date.now(), reply: async () => {} } as never));
} catch (e) {
  afterErr = (e instanceof Error ? e.message : String(e)).slice(0, 300);
}
const items = Array.isArray(lastInput) ? (lastInput as Array<Record<string, unknown>>) : [];
const textOf = (it: Record<string, unknown>): string => {
  const c = it.content;
  if (typeof c === "string") return c;
  return Array.isArray(c) ? (c as Array<{ text?: unknown }>).map((x) => (typeof x.text === "string" ? x.text : "")).join("") : "";
};
const after = {
  ...(afterErr !== undefined ? { err: afterErr } : {}),
  modelCalls,
  inputItems: items.length,
  blankAssistantMsgs: items.filter((it) => it.role === "assistant" && textOf(it).trim() === "").length,
};

console.log(JSON.stringify({ rows, direct, fallback, after, notice: translate("srv.turn.emptyAnswer") }));
process.exit(0);
