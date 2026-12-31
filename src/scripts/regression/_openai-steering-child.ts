/**
 * `history-keeps-instructions` 의 자식 — 작업 중 추가 지시가 **받은 턴에서 저장되고 다음 턴 입력에 실리는지** 를 퍼사드(`runRegionA`) →
 * OpenAI 어댑터 → 실제 SDK 루프 → 저장소 → 다음 턴으로 잇는다. 모델은 가짜(호출 0), 도구는 실제 `Read`.
 *
 * 자식인 이유: 가짜 Model 주입·인증 env·`fetch` 차단이 전역이다(`_openai-run-child` 와 같다). 출력: 마지막 줄에 JSON 한 줄.
 */
process.env.OPENAI_API_KEY = "sk-regression-not-a-key";

import { mkdtempSync, writeFileSync } from "node:fs";
import path from "node:path";
import { assertIsolated } from "./_framework.js";

const usage = { inputTokens: 1, outputTokens: 1, totalTokens: 2, requests: 1 };
const message = (text: string) => ({ type: "message", id: "m", role: "assistant", status: "completed", content: [{ type: "output_text", text }] });
const read = (n: number) => ({ type: "function_call", id: `fc${n}`, callId: `c${n}`, name: "Read", arguments: JSON.stringify({ path: "marker.txt" }), status: "completed" });

const main = async (): Promise<void> => {
  assertIsolated();
  process.env.TIGUCLAW_HOME = mkdtempSync(path.join(process.env.TIGUCLAW_HOME!, "openai-steering-"));
  const home = process.env.TIGUCLAW_HOME;
  writeFileSync(path.join(home, "marker.txt"), "READ_MARKER\n");
  (globalThis as unknown as { fetch: unknown }).fetch = async () => { throw new Error("REGRESSION_NETWORK_BLOCKED"); };
  const { injectRegressionModel } = await import("../../core/llm-runtime/regression-model-guard.js");
  const { initStore } = await import("../../store/sessions.js");
  const { loadThreadHistoryWithIds } = await import("../../store/memory.js");
  const { createSteeringChannel } = await import("../../core/steering.js");
  const { runRegionA } = await import("../../core/llm-runtime/index.js");
  initStore();

  let steps: ((n: number) => unknown[])[] = [];
  let calls = 0;
  let last: unknown[] = [];
  injectRegressionModel({
    getResponse: async () => { throw new Error("스트림만 쓴다"); },
    async *getStreamedResponse(req: { input?: unknown }) {
      last = req.input as unknown[];
      calls += 1;
      yield { type: "response_started" };
      yield { type: "response_done", response: { id: `r${calls}`, usage, output: steps[calls - 1]!(calls) } };
    },
  } as never);
  const run = async (threadKey: string, text: string, todo: typeof steps, steering?: unknown): Promise<string> => {
    steps = todo;
    calls = 0;
    return runRegionA({ text, threadKey, channel: "cli", cwd: home, ...(steering !== undefined ? { steering } : {}) } as never, { specs: [{ adapter: "openai", model: "gpt-regression", provider: "openai" }] })
      .then((r) => r.text, (e: unknown) => `ERR ${String((e as Error).message).slice(0, 80)}`);
  };
  /** 이 턴의 저장 항목 — 호출·결과는 이름만, 추가 지시는 글 그대로. */
  const stored = (tk: string): string[] => loadThreadHistoryWithIds("cli", tk, { after: 0, itemsAfter: 0 }).flatMap((t) => (t.items ?? []).map((it) => (it.type === "function_call" ? `호출 ${it.call_id}` : it.type === "function_call_output" ? `결과 ${it.call_id}` : `${it.role} ${it.text}`)));
  /** 마지막 요청의 입력 — 휘발 블록이 붙는 이번 메시지는 뒤 글자만. */
  const input = (): string[] => last.map((i) => {
    const it = i as { role?: string; content?: string | { text?: string }[] };
    const text = typeof it.content === "string" ? it.content : (it.content ?? []).map((c) => c.text ?? "").join("");
    return `${it.role}:${text.slice(-40)}`;
  });
  const say = (text: string) => ({ text });

  const out: Record<string, unknown> = {};
  {
    const tk = "cli:openai-steering-kept";
    const ch = createSteeringChannel();
    ch.push(say("지시A") as never);
    const first = await run(tk, "정리해줘", [
      (n) => { ch.push(say("지시B") as never); ch.push(say("지시C") as never); return [read(n)]; },
      (n) => { ch.push(say("지시D") as never); return [read(n)]; },
      () => [message("정리했습니다")],
    ], ch);
    const next = await run(tk, "다음 부탁", [() => [message("네")]]);
    out.kept = { first, next, stored: stored(tk), input: input() };
  }
  {
    // 도구를 거부해 도구 없이 다시 물은 턴 — 지난 시도의 도구 기록은 버려도 추가 지시는 한 번 남는다.
    const tk = "cli:openai-steering-retry";
    const ch = createSteeringChannel();
    ch.push(say("지시A") as never);
    const first = await run(tk, "정리해줘", [() => { throw new Error("400 this model does not support tools"); }, () => [message("도구없이")]], ch);
    out.retry = { first: first.slice(0, 4), calls, stored: stored(tk) };
  }
  {
    // 실패한 턴은 지시를 채널에 되돌린다 — 다음 턴이 받아 한 번만 저장한다.
    const tk = "cli:openai-steering-failed";
    const ch = createSteeringChannel();
    ch.push(say("지시A") as never);
    const first = await run(tk, "정리해줘", [(n) => [read(n)], () => { throw new Error("400 fixture failure without retry"); }], ch);
    const left = ch.pending();
    const next = await run(tk, "다시", [() => [message("했습니다")]], ch);
    out.failed = { failed: first.startsWith("ERR"), left, next, stored: stored(tk) };
  }
  process.stdout.write(JSON.stringify(out) + "\n");
  process.exit(0);
};
main().catch((e) => { console.error(e); process.exit(1); });
