/**
 * 회귀: **"알려진 상류 한계" 해설이 아직 참인가** (2026-08-31 · 2026-12-01 개정).
 *
 * ★이 목록은 **부채다.** 우리가 못 고치는 실패를 사용자에게 설명해 주는 대신, 사실이 바뀌는
 *  순간 **거짓말이 된다.** 거짓 설명은 없느니만 못하다 — 사용자가 되는 걸 안 된다고 믿고 우회한다.
 *
 * ★2026-12-01 개정 — 종전 판은 SDK 소스를 **정규식으로** 읽어 «스트리밍은 providerData 를 안
 *  만든다» 를 확인했다. `@openai/agents` 0.23.0 은 조립 뒤에 `call.providerData = …` 로 따로
 *  대입해 그 정규식에 안 걸렸고, 그래서 전제가 틀렸는데도 초록이었다(해설은 «SDK 가 값을
 *  버린다» 고 말하고 있었다). 소스 모양 대신 **실제로 돌려 본다**: 제품과 같은 방식(Chat
 *  Completions 강제 provider + 제품 실행 옵션의 스트리밍)으로 합성 응답을 흘리고, SDK 가 만든
 *  **다음 요청 본문**에 도구 호출 서명이 실리는지 본다. 네트워크 0 — 가짜 클라이언트다.
 *  ★이 검사는 실제 공급자 요청의 성공을 보장하지 않는다(그건 실모델로만 안다).
 *
 * 등급: **동작**(해설 함수 실행 + 설치된 SDK 직렬화 실행).
 */
import { Agent, OpenAIProvider, run, tool } from "@openai/agents";
import { z } from "zod";
import { upstreamLimitNote } from "../../core/llm-runtime/index.js";
import { openAiTurnRunOptions } from "../../core/llm-runtime/adapters/openai-agents-sdk.js";
import { assert, type Assertion, type RegressionCheck } from "./_framework.js";

const SIG = "sig-regression-1";

type Body = {
  stream?: boolean;
  messages?: Array<{ role?: string; tool_calls?: Array<Record<string, unknown>>; tool_call_id?: string; content?: unknown }>;
};

/** 합성 스트림: 1번째 요청 = 서명 붙은 도구 호출(인자는 둘째 조각) · 2번째 = 텍스트. 받은 요청 본문을 모은다. */
const roundTrip = async (): Promise<Body[]> => {
  const bodies: Body[] = [];
  const chunk = (delta: unknown, finish: string | null = null) => ({
    id: "chatcmpl-regression",
    object: "chat.completion.chunk",
    created: 0,
    model: "m",
    choices: [{ index: 0, delta, finish_reason: finish }],
  });
  async function* streamOf(chunks: unknown[]): AsyncGenerator<unknown> {
    for (const c of chunks) yield c;
  }
  const client = {
    baseURL: "http://regression.invalid/v1",
    chat: {
      completions: {
        create: (body: Body) => {
          // 제품은 스트리밍만 쓴다 — 비스트리밍 요청이 오면 그 사실로 바로 실패한다(다른 이유로 돌다 멈추지 않게).
          if (body.stream !== true) return Promise.reject(new Error("non-streaming request"));
          bodies.push(structuredClone(body));
          const chunks =
            bodies.length === 1
              ? [
                  chunk({
                    role: "assistant",
                    tool_calls: [
                      {
                        index: 0,
                        id: "call_1",
                        type: "function",
                        function: { name: "echo", arguments: "" },
                        extra_content: { google: { thought_signature: SIG } },
                      },
                    ],
                  }),
                  chunk({ tool_calls: [{ index: 0, function: { arguments: '{"x":1}' } }] }, "tool_calls"),
                ]
              : [chunk({ role: "assistant", content: "done" }), chunk({}, "stop")];
          return Promise.resolve(streamOf(chunks));
        },
      },
    },
  };
  // 제품과 같은 모양 — Chat Completions 강제 provider 에서 모델을 받는다(어댑터의 baseURL 경로).
  const model = await new OpenAIProvider({ openAIClient: client as never, useResponses: false }).getModel("gemini-regression");
  const agent = new Agent({
    name: "upstream-limits",
    instructions: "x",
    model,
    tools: [tool({ name: "echo", description: "echo", parameters: z.object({ x: z.number() }), execute: async () => "ok" })],
  });
  const ac = new AbortController();
  const streamed = await run(agent, "hi", openAiTurnRunOptions(ac.signal));
  for await (const _ of streamed) {
    // 소비해야 루프가 진행한다.
  }
  await streamed.completed;
  return bodies;
};

export const check: RegressionCheck = {
  name: "upstream-limits-are-current",
  guards:
    "상류 실패를 설명하는 해설이 사실이 바뀐 뒤에도 남아, 되는 걸 안 된다고 하거나 확인되지 않은 원인을 단정하는 것(거짓 설명은 없느니만 못하다)",
  run: async (): Promise<Assertion[]> => {
    const out: Assertion[] = [];

    // ① 해설이 실제로 붙고, 원인을 SDK 로 단정하지 않는다 — 문자열 존재가 아니라 실행으로.
    const note = upstreamLimitNote(
      '400 {"error":{"message":"Function call is missing a thought_signature in functionCall parts."}}',
    );
    out.push(
      assert(
        "★알려진 상류 한계에 **해설이 붙는다** — 상류 원문만 보면 사용자가 자기 설정을 의심한다",
        note !== "" && note.includes("thought_signature"),
        note === "" ? "★해설 0" : `${note.slice(0, 60)}…`,
      ),
    );
    out.push(
      assert(
        "★해설이 **원인을 SDK 로 단정하지 않는다** — 설치된 SDK 는 서명을 보존한다(②)",
        !/\bSDK\b|\bdrop/i.test(note),
        `해설="${note}"`,
      ),
    );
    out.push(
      assert(
        "★반대 방향 — **모르는 오류엔 해설을 지어내지 않는다**(아무 데나 붙이면 그 자체가 오정보다)",
        upstreamLimitNote("404 model not found") === "",
        `무관 오류 해설 = "${upstreamLimitNote("404 model not found")}"`,
      ),
    );

    // ② 설치된 SDK 의 실제 직렬화 — 스트리밍 응답의 도구 호출 서명이 다음 요청에 실리는가.
    let bodies: Body[] = [];
    let failure = "";
    try {
      bodies = await roundTrip();
    } catch (e) {
      failure = e instanceof Error ? e.message : String(e);
    }
    const streamedBoth = bodies.length === 2 && bodies.every((b) => b.stream === true);
    const call = bodies[1]?.messages?.find((m) => m.role === "assistant" && Array.isArray(m.tool_calls))?.tool_calls?.[0];
    const sent = (call?.extra_content as { google?: { thought_signature?: unknown } } | undefined)?.google?.thought_signature;
    // 같은 요청에 그 호출의 도구 결과가 이어진다(서명만 실리고 대화가 끊긴 요청이 아니다).
    const result = bodies[1]?.messages?.find((m) => m.role === "tool" && m.tool_call_id === "call_1");
    const resultLinked = result?.content === "ok";
    out.push(
      assert(
        "★★설치된 SDK 가 **스트리밍 응답의 도구 호출 서명을 다음 요청에 되돌린다**(합성 응답 → 다음 요청 본문) — 빨개지면 SDK 가 다시 값을 잃는 것이니 해설·이 검사를 함께 다시 보라",
        failure === "" && streamedBoth && sent === SIG && call?.id === "call_1" && resultLinked,
        failure !== ""
          ? `★실행 실패: ${failure.slice(0, 120)}`
          : `요청 ${bodies.length}회 · 스트리밍=${String(streamedBoth)} · 둘째 요청 서명=${JSON.stringify(sent ?? null)} · 도구 결과 연결=${String(resultLinked)}`,
      ),
    );
    return out;
  },
};
