/**
 * `openai-hook-wait-cancel` 의 자식 — 실제 OpenAI 어댑터(`runOpenAi`)에서 **승인 훅을 기다리는 사이 취소**가 오면,
 * 훅이 허용해도 도구가 실제로 불리지 않는지 센다. Codex `hook-wait-cancel`(SIWC 단계 A 판정 4 ②)의 OpenAI 쪽 짝이다.
 * 모델 호출 0(회귀 모델 주입) · 네트워크 차단 · 합성 자식 홈만 쓴다.
 * - 부작용 도구 Write 로 «브리지가 실제로 불렸나»(파일 생성)·replay 부작용 표식·PostToolUse 발행을 직접 센다.
 * - 승인 훅 = 진입 표식 → 0.5초 대기 → 허용(exit 0)·허용 표식. 훅은 Node 픽스처(`nodeCommand`)라 Windows `cmd` 에서도 같다.
 * - 플러그인 갈래는 핸들러 진입 횟수를 직접 센다(파일 존재만으로는 횟수를 못 가른다).
 * - ★턴이 돌아온 **뒤에도** 1.5초 더 보고(훅 허용 뒤), 늦게 실행된 쓰기가 있는지 따로 남긴다.
 * 인자: `cancel`(훅 진입 뒤 턴 취소) | `allow`(대조군, 취소 없음) | `parallel-cancel`(두 Write 를 한 스텝에, 첫째 훅 진입 뒤 취소)
 *  | `plugin-cancel`(플러그인 공유 브리지 도구 — 자체 file-ops 와 다른 브리지 갈래, 같은 래퍼를 지나는지)
 *  | `plugin-cancel-during`(대조군 — 브리지에 이미 들어간 호출 중 취소: 실행 1·부작용 표식 1 이 남아야 재전송·폴백이 막힌다).
 * 출력: 마지막 줄 `OPENAI_HOOK_WAIT_RESULT <JSON>`.
 */
process.env.OPENAI_API_KEY = "sk-regression-not-a-key";

import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { createSdkMcpServer, tool } from "@anthropic-ai/claude-agent-sdk";
import { assertIsolated } from "./_framework.js";
import { nodeCommand } from "./_shell-fixture.js";

const mode = process.argv[2] ?? "";
const pluginMode = mode === "plugin-cancel" || mode === "plugin-cancel-during";
if (!["cancel", "allow", "parallel-cancel", "plugin-cancel", "plugin-cancel-during"].includes(mode)) throw new Error(`unknown mode ${mode}`);
assertIsolated();
if (process.env.TIGUCLAW_DISABLE_ENV_FILE !== "1" || process.env.TIGUCLAW_REGRESSION_NO_LIVE_MODEL !== "1") {
  throw new Error("OpenAI 훅 대기 취소 검사는 env 파일과 실모델을 차단한 러너에서만 실행한다");
}
const home = mkdtempSync(path.join(process.env.TIGUCLAW_HOME!, "openai-hook-wait-"));
process.env.TIGUCLAW_HOME = home;
const cwd = path.join(home, "work");
mkdirSync(cwd);
const written = [path.join(cwd, "written.txt"), path.join(cwd, "written-second.txt")];
const hookEntered = path.join(home, "hook-entered");
const hookAllowed = path.join(home, "hook-allowed");
const postMark = path.join(home, "post-runs");
const pluginCallsMark = path.join(home, "plugin-calls");
writeFileSync(
  path.join(home, "settings.json"),
  JSON.stringify({
    hooks: {
      PreToolUse: [{ matcher: "^(Write|regr_side_write)$", hooks: [{ type: "command", command: nodeCommand(`const fs = require("fs"); fs.writeFileSync(${JSON.stringify(hookEntered)}, ""); setTimeout(() => fs.appendFileSync(${JSON.stringify(hookAllowed)}, "x"), 500);`) }] }],
      PostToolUse: [{ matcher: "^(Write|regr_side_write)$", hooks: [{ type: "command", command: nodeCommand(`require("fs").appendFileSync(${JSON.stringify(postMark)}, "x");`) }] }],
    },
  }),
);

const { initStore } = await import("../../store/sessions.js");
initStore();
(globalThis as unknown as { fetch: unknown }).fetch = async () => {
  throw new Error("REGRESSION_NETWORK_BLOCKED");
};
let calls = 0;
const usage = { inputTokens: 1, outputTokens: 1, totalTokens: 2, requests: 1 };
const write = (id: string, file: string) => ({
  type: "function_call", id: `fc_${id}`, callId: id, name: "Write", status: "completed",
  arguments: JSON.stringify({ path: file, content: "synthetic write" }),
});
const { injectRegressionModel } = await import("../../core/llm-runtime/regression-model-guard.js");
injectRegressionModel({
  getResponse: async () => {
    throw new Error("스트림만 쓴다");
  },
  async *getStreamedResponse() {
    calls += 1;
    yield { type: "response_started" };
    if (calls === 1) {
      const output = pluginMode
        ? [{ type: "function_call", id: "fc_plugin", callId: "plugin", name: "regr_side_write", status: "completed", arguments: "{}" }]
        : [write("first", "written.txt"), ...(mode === "parallel-cancel" ? [write("second", "written-second.txt")] : [])];
      yield { type: "response_done", response: { id: "r1", usage, output } };
      return;
    }
    yield { type: "output_text_delta", delta: "끝" };
    yield { type: "response_done", response: { id: "r2", usage, output: [{ type: "message", id: "m", role: "assistant", status: "completed", content: [{ type: "output_text", text: "끝" }] }] } };
  },
});
// 플러그인 도구 — 부르면 첫 결과 파일을 만든다(브리지가 실제로 불렸나 = 파일).
const plugins = pluginMode
  ? {
    "regr-side-plug": createSdkMcpServer({
      name: "regr-side-plug",
      version: "1",
      tools: [tool("regr_side_write", "회귀용 부작용 도구", {}, async () => {
        appendFileSync(pluginCallsMark, "x");
        writeFileSync(written[0]!, "plugin write");
        if (mode === "plugin-cancel-during") await new Promise((r) => setTimeout(r, 300)); // 실행 중에 취소가 온다
        return { content: [{ type: "text" as const, text: "plugin-written" }] };
      })],
    }),
  }
  : undefined;
const { runOpenAi } = await import("../../core/llm-runtime/adapters/openai-agents-sdk.js");
const { createReplayGuard } = await import("../../core/llm-runtime/replay-safety.js");
const replay = createReplayGuard();
const { UserCancelledError } = await import("../../core/steering.js");
const { getEventBus } = await import("../../core/eventbus.js");
// 도구 시작/끝 표시 — 관측만 한다(OpenAI 는 취소된 run 의 도구 끝 표시를 수정 전에도 내지 않았다 — 이 검사의 판정 밖).
const tools: Array<{ phase: string; label: string; isError?: boolean; text?: string }> = [];
getEventBus().subscribe((ev) => {
  if (ev.type !== "llm.activity") return;
  const p = ev.payload as { kind?: string; phase?: string; label?: string; output?: { isError?: boolean; text?: string } };
  if (p.kind === "tool") tools.push({ phase: p.phase ?? "start", label: p.label ?? "", isError: p.output?.isError, text: p.output?.text?.slice(0, 200) });
});
const ac = new AbortController();
// 사유 두 갈래 — `cancel` 은 제품 /stop 과 같은 `UserCancelledError`, `parallel-cancel` 은 일반 Error(기존 Codex 검사와 같은 모양).
const reason = (): Error => (mode === "cancel" ? new UserCancelledError() : new Error("synthetic cancellation"));
const snap = () => ({
  written: written.map((f) => existsSync(f)),
  unsafeCount: replay.unsafeCount ?? 0,
  postRuns: existsSync(postMark) ? readFileSync(postMark, "utf8").length : 0,
  hookEntered: existsSync(hookEntered),
  hookAllowed: existsSync(hookAllowed) ? readFileSync(hookAllowed, "utf8").length : 0,
  pluginCalls: existsSync(pluginCallsMark) ? readFileSync(pluginCallsMark, "utf8").length : 0,
});
let abortedAt: ReturnType<typeof snap> | undefined;
if (mode !== "allow") {
  const until = Date.now() + 5_000;
  const poll = setInterval(() => {
    if (existsSync(mode === "plugin-cancel-during" ? written[0]! : hookEntered) || Date.now() > until) {
      clearInterval(poll);
      abortedAt = snap();
      ac.abort(reason());
    }
  }, 5);
}
let error = "";
let errorName = "";
let text: string | undefined;
try {
  const r = await runOpenAi({
    text: "합성 훅 대기 취소 검사", channel: "cli", cwd, threadKey: `regr:openai-hook-wait:${mode}`,
    model: "gpt-regression", provider: "openai", abortSignal: ac.signal, replay,
    ...(plugins !== undefined ? { extraMcpServers: plugins } : {}),
  } as never);
  text = (r as { text?: string }).text;
} catch (e) {
  error = String(e instanceof Error ? e.message : e).slice(0, 300);
  errorName = e instanceof Error ? e.name : typeof e;
}
const atReturn = snap();
// 훅(0.5초)이 허용으로 끝나고도 남을 시간 — 턴 반환 뒤 늦게 도는 호출을 잡는다.
await new Promise((r) => setTimeout(r, 1_500));
const later = snap();
console.log("OPENAI_HOOK_WAIT_RESULT " + JSON.stringify({ mode, calls, error, errorName, text, abortedAt, atReturn, later, tools }));
process.exit(0);
