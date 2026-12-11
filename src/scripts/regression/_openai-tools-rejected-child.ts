/**
 * `openai-tools-rejected-is-honest` 의 **동작** 검사용 자식 — 퍼사드(`runRegionA`) → OpenAI 어댑터 → 실제 SDK 루프를 가짜 Model 로 끝까지 돈다.
 *
 * ★왜 자식인가: 가짜 Model 주입·인증 env·`fetch` 차단을 전역으로 바꾼다(`_openai-run-child` 와 같은 이유). 시나리오 하나 = 프로세스 하나.
 * 출력: 마지막 줄에 JSON 한 줄.
 */
process.env.OPENAI_API_KEY = "sk-regression-not-a-key";

import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import path from "node:path";
import { assertIsolated } from "./_framework.js";

const scenario = process.argv[2] ?? "";
const usage = { inputTokens: 1, outputTokens: 1, totalTokens: 2, requests: 1 };
const message = (text: string) => ({ type: "message", id: "m", role: "assistant", status: "completed", content: [{ type: "output_text", text }] });
const call = (name: string, args = "{}") => ({ type: "function_call", id: "fc1", callId: "c1", name, arguments: args, status: "completed" });
const TOOLS_REJECTED = "400 this model does not support tools";

const main = async (): Promise<void> => {
  assertIsolated();
  process.env.TIGUCLAW_HOME = mkdtempSync(path.join(process.env.TIGUCLAW_HOME!, "openai-tools-rejected-"));
  const home = process.env.TIGUCLAW_HOME;
  writeFileSync(path.join(home, "marker.txt"), "READ_MARKER_7f3\n");
  (globalThis as unknown as { fetch: unknown }).fetch = async () => {
    throw new Error("REGRESSION_NETWORK_BLOCKED");
  };
  const { injectRegressionModel } = await import("../../core/llm-runtime/regression-model-guard.js");
  const { initStore } = await import("../../store/sessions.js");
  const { loadThreadHistory } = await import("../../store/memory.js");
  const { getEventBus } = await import("../../core/eventbus.js");
  const { runRegionA } = await import("../../core/llm-runtime/index.js");
  const { replayBlockOf, partialReportOf } = await import("../../core/llm-runtime/partial-failure.js");
  const { presentFailure } = await import("../../core/llm-runtime/swallowed-failure.js");
  const { translate } = await import("../../core/i18n.js");
  initStore();

  const threadKey = `cli:openai-tools-rejected-${scenario}`;
  const requests: Array<{ tools: number }> = [];
  type Req = { tools?: unknown[] };
  // n = 이 프로세스의 모델 호출 순번(후보가 바뀌어도 이어 센다 — 폴백이 원 질문을 다시 돌리면 늘어난다).
  const behave: (req: Req, n: number) => AsyncGenerator<unknown> = {
    // 첫 요청(도구 있음)에서 거부 → 도구 없이 다시 묻는다(기존 호환).
    "first-reject": async function* (req: Req, n: number) {
      if (n === 1 && (req.tools?.length ?? 0) > 0) throw new Error(TOOLS_REJECTED);
      yield { type: "output_text_delta", delta: "도구없이" };
      yield { type: "response_done", response: { id: "r", usage, output: [message("도구없이")] } };
    },
    // Read 가 성공한 뒤 후속 요청에서 거부 — 읽은 결과를 버린 «성공» 이 되면 안 된다.
    "reject-after-read": async function* (_req: Req, n: number) {
      if (n === 1) {
        yield { type: "response_done", response: { id: "r1", usage, output: [call("Read", JSON.stringify({ path: "marker.txt" }))] } };
        return;
      }
      if (n === 2) throw new Error(TOOLS_REJECTED);
      yield { type: "output_text_delta", delta: "원질문재실행" };
      yield { type: "response_done", response: { id: "r", usage, output: [message("원질문재실행")] } };
    },
    // 글을 흘린 뒤 도구를 부르고, 후속 요청에서 거부 — 보인 글이 부분 보고로 남는다.
    "reject-after-text": async function* (_req: Req, n: number) {
      if (n === 1) {
        yield { type: "output_text_delta", delta: "먼저 읽어 보겠습니다" };
        yield { type: "response_done", response: { id: "r1", usage, output: [message("먼저 읽어 보겠습니다"), call("Read", JSON.stringify({ path: "marker.txt" }))] } };
        return;
      }
      if (n === 2) throw new Error(TOOLS_REJECTED);
      yield { type: "response_done", response: { id: "r", usage, output: [message("원질문재실행")] } };
    },
    // 도구 없이 글만 흘린 뒤 같은 요청 안에서 거부 — 글만으로도 «진행» 이다(GPT R1 F4).
    "reject-mid-text": async function* (_req: Req, n: number) {
      if (n === 1) {
        yield { type: "output_text_delta", delta: "먼저 생각해 보면" };
        throw new Error(TOOLS_REJECTED);
      }
      yield { type: "response_done", response: { id: "r", usage, output: [message("원질문재실행")] } };
    },
    // Read 뒤 거부인데 오류가 프로파일 간 폴백의 «구조적 실패»(404 + model)로도 읽힌다 — 바깥(`runRegionA`)도 다음 프로파일로 가면 안 된다(GPT R1 F4).
    "reject-after-read-structural": async function* (_req: Req, n: number) {
      if (n === 1) {
        yield { type: "response_done", response: { id: "r1", usage, output: [call("Read", JSON.stringify({ path: "marker.txt" }))] } };
        return;
      }
      if (n === 2) throw new Error("404 model gpt-regression does not support tools");
      yield { type: "response_done", response: { id: "r", usage, output: [message("원질문재실행")] } };
    },
    // 되돌릴 수 없는 도구(Write) 뒤 거부 — 기존 재실행 차단 사유(«어느 도구가 시작됐나»)를 덮지 않는다(GPT R1 F2).
    "reject-after-write": async function* (_req: Req, n: number) {
      if (n === 1) {
        yield { type: "response_done", response: { id: "r1", usage, output: [call("Write", JSON.stringify({ path: "written.txt", content: "W" }))] } };
        return;
      }
      if (n === 2) throw new Error(TOOLS_REJECTED);
      yield { type: "response_done", response: { id: "r", usage, output: [message("원질문재실행")] } };
    },
    // 대조군 — 도구 미지원이 아닌 일반 400 은 종전대로 다음 후보로 간다.
    "hard-400": async function* (_req: Req, n: number) {
      if (n === 1) throw new Error("400 fixture failure without retry");
      yield { type: "output_text_delta", delta: "둘째후보" };
      yield { type: "response_done", response: { id: "r", usage, output: [message("둘째후보")] } };
    },
    // 대조군 — 도구 없는 턴(toolsNone)은 재시도 대상이 아니다.
    "tools-none": async function* (_req: Req, n: number) {
      if (n === 1) throw new Error(TOOLS_REJECTED);
      yield { type: "response_done", response: { id: "r", usage, output: [message("안 나와야 한다")] } };
    },
    // 대조군 — 정상 도구 경로(Read → 답)는 안내 없이 그대로.
    "normal-tools": async function* (_req: Req, n: number) {
      if (n === 1) {
        yield { type: "response_done", response: { id: "r1", usage, output: [call("Read", JSON.stringify({ path: "marker.txt" }))] } };
        return;
      }
      yield { type: "output_text_delta", delta: "읽었습니다" };
      yield { type: "response_done", response: { id: "r", usage, output: [message("읽었습니다")] } };
    },
  }[scenario === "first-reject-internal" || scenario === "first-reject-route" ? "first-reject" : scenario] as never;
  if (behave === undefined) throw new Error(`unknown scenario ${scenario}`);
  injectRegressionModel({
    getResponse: async () => {
      throw new Error("스트림만 쓴다");
    },
    async *getStreamedResponse(req: Req) {
      requests.push({ tools: req.tools?.length ?? 0 });
      yield { type: "response_started" };
      yield* behave(req, requests.length);
    },
  });

  const events: string[] = [];
  const toolEnds: string[] = [];
  getEventBus().subscribe((ev) => {
    const p = ev.payload as { threadKey?: unknown; phase?: unknown; label?: unknown } | undefined;
    if (p?.threadKey !== threadKey) return;
    if (ev.type === "llm.turn_done" || ev.type === "llm.turn_error") events.push(ev.type);
    if (ev.type === "llm.activity" && p.phase === "end" && typeof p.label === "string") toolEnds.push(p.label);
  });
  const a = { adapter: "openai", model: "gpt-regression", provider: "openai" };
  const b = { adapter: "openai", model: "gpt-regression-b", provider: "openai" };
  // 후보 둘 = 폴백이 원 질문을 다시 돌리는지 보는 시나리오만. 나머지는 후보 하나.
  const specs = ["reject-after-read", "reject-after-text", "reject-mid-text", "reject-after-write", "hard-400"].includes(scenario) ? [a, b] : [a];
  // 프로파일 두 개를 명시한 체인 — 바깥(`runRegionA`)의 프로파일 간 폴백까지 원 질문을 다시 돌리지 않는지 본다.
  const poolOpts = scenario === "reject-after-read-structural" ? { chain: [[a], [b]] } : { specs };
  const notice = translate("srv.openai.answeredWithoutTools", { model: "gpt-regression" });
  const rejected = translate("srv.openai.toolsRejectedAfterProgress");
  const count = (hay: string, needle: string): number => hay.split(needle).length - 1;
  let out: Record<string, unknown>;
  try {
    // `first-reject-route` — 채널 턴이 실제로 지나는 라우터(`route`)를 거친다: 런타임 안내 글자(`runtimeNotice`)가 핸들러까지 넘어가야
    //  기록 화면이 본문과 가를 수 있다(`deliverTurnReply`). 기본 프로필을 이 가짜 모델로 둔다.
    const r: { text: string; toolsDropped?: true; runtimeNotice?: string } = scenario === "first-reject-route"
      ? await (async () => {
          writeFileSync(path.join(home, "settings.json"), JSON.stringify({ models: { profiles: { default: { pool: ["openai:gpt-regression"] } } } }));
          const { route } = await import("../../core/router.js");
          return route({ channel: "cli", channelUserId: "u", threadKey, text: "마커를 읽어 줘", receivedAt: Date.now(), reply: async () => {} } as never);
        })()
      : await runRegionA(
          {
            text: "마커를 읽어 줘",
            threadKey,
            channel: "cli",
            cwd: home,
            ...(scenario === "tools-none" ? { toolPolicy: { mode: "none" } } : {}),
            ...(scenario === "first-reject-internal" ? { internal: true } : {}),
          } as never,
          poolOpts as never,
        );
    out = { outcome: "returned", text: r.text, noticeCount: count(r.text, notice), toolsDropped: r.toolsDropped === true, runtimeNotice: r.runtimeNotice ?? null };
  } catch (e) {
    const shown = presentFailure(e, e instanceof Error ? e.message : String(e));
    out = {
      outcome: "threw",
      message: String((e as Error).message).slice(0, 120),
      replay: replayBlockOf(e) ?? null,
      partial: partialReportOf(e) ?? null,
      rejectedShownCount: count(shown, rejected),
    };
  }
  const history = loadThreadHistory("cli" as never, threadKey).map((t) => ({ role: t.role, content: t.content }));
  process.stdout.write(
    JSON.stringify({
      ...out,
      requests,
      events,
      toolEnds,
      history,
      historyHasNotice: history.some((t) => t.content.includes(notice)),
      written: existsSync(path.join(home, "written.txt")),
      rejectedIsExpected: out.replay === rejected,
    }) + "\n",
  );
  process.exit(0);
};

main().catch((e) => {
  console.log(JSON.stringify({ outcome: "harness-error", message: String((e as Error)?.stack ?? e).slice(0, 400) }));
  process.exit(0);
});
