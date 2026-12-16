/**
 * `job-notice-turn-boundary` 의 자식 — **egress 를 끈 턴에서 띄운 잡의 제한이 다음 발사까지 따라가나**를 실경로로 잰다(2026-12-15).
 *
 * 사슬: `noEgress` 잡 A 완료(`onWorkerComplete`) → 합성 턴 메시지(`turnReachOf`)를 **실제 `route()`** 로 돌린다
 *  → 라우터가 `RegionAInput.noEgress` 로 싣는다 → 가짜 codex 가 `run_in_background` 를 부른다 → 실제 발사 도구가 B 를 띄운다 → B 기록의 `noEgress`.
 * 네트워크·실채널 0. ★자식인 이유: `globalThis.fetch`·auth provider·모델 고정이 프로세스 전역이다(`_report-dest-chain-child` 와 같은 이유).
 * 출력: 마지막 줄 `NOEGRESS_RESULT <json>`.
 */
import { assertIsolated, fakeNetwork, pinModelForTest } from "./_framework.js";
import { registerAuthProvider } from "../../core/llm-runtime/auth-registry.js";
import { initStore } from "../../store/sessions.js";
import { initEventBus } from "../../core/eventbus.js";
import { registerChannelOutbound } from "../../core/channel-outbound.js";
import type { IncomingMessage } from "../../channels/types.js";

assertIsolated();
pinModelForTest("codex:gpt-5.6-sol");
initStore();
initEventBus();
registerAuthProvider({ provider: "codex", getAccessToken: async () => "regression-fake-token" });

const sse = (events: unknown[]): Response =>
  new Response(events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join(""), { status: 200 });
const textReply = (t: string): Response =>
  sse([
    { type: "response.output_text.delta", delta: t },
    { type: "response.completed", response: { id: "r", status: "completed", output: [], usage: { input_tokens: 1, output_tokens: 1 } } },
  ]);

const A_MARK = "A노이그레스표식";
const B_TASK = "B노이그레스작업";
globalThis.fetch = fakeNetwork(async (_url, init) => {
  const body = JSON.parse(String(init?.body)) as { input?: unknown; tools?: { name?: string }[] };
  const input = JSON.stringify(body.input ?? []);
  if (input.includes("function_call_output")) return textReply("B 를 띄웠습니다");
  if (input.includes(B_TASK)) return textReply("B 결과");
  const m = input.match(new RegExp(`${A_MARK}:([a-z]+)`));
  const tool = (body.tools ?? []).map((t) => t.name ?? "").find((n) => n.endsWith("run_in_background"));
  if (m !== null && tool !== undefined) {
    const args = JSON.stringify({ task: `${B_TASK}:${m[1]}`, label: `B-${m[1]}` });
    return sse([
      { type: "response.output_item.added", item: { type: "function_call", id: "fc1", call_id: "c1", name: tool } },
      { type: "response.function_call_arguments.delta", delta: args },
      { type: "response.output_item.done", item: { type: "function_call", id: "fc1", call_id: "c1", name: tool, arguments: args } },
      { type: "response.completed", response: { id: "r1", output: [] } },
    ]);
  }
  return textReply(m !== null ? "도구 없음" : "기타");
});
const realLog = console.log.bind(console);
console.log = () => {};
console.warn = () => {};

const wj = await import("../../core/worker-jobs.js");
const { route } = await import("../../core/router.js");
await import("../../core/llm-runtime/capabilities/worker-registry.js"); // 매니저 러너 자기 등록

registerChannelOutbound("http-bridge", { defaultOutboundTarget: () => null, deliver: async () => ({ messageIds: [1] }) });

let bDone: (() => void) | undefined;
const doneTurnNoEgress: Record<string, unknown> = {};
wj.registerWorkerHandler(async (msg: IncomingMessage) => {
  if (msg.text.includes(B_TASK) || /B-[a-z]+/.test(msg.text)) {
    await msg.reply("B 보고");
    bDone?.();
    return;
  }
  const name = msg.text.match(new RegExp(`${A_MARK}:([a-z]+)`))?.[1] ?? "?";
  doneTurnNoEgress[name] = msg.noEgress ?? null; // 완료 합성 턴 메시지가 실은 제한
  const out = await route({ ...msg }, { ...(msg.session !== undefined ? { session: msg.session } : {}) });
  await msg.reply(out.text);
});

const runCase = async (name: string, noEgress: boolean): Promise<Record<string, unknown>> => {
  wj.__resetJobsForTest();
  const THREAD = `dashboard:regr-noegress-${name}`;
  const done = new Promise<void>((r) => { bDone = r; });
  const aId = wj.registerJob({
    label: `A-${name}`, task: "A 작업", threadKey: THREAD, channel: "http-bridge" as never, channelUserId: THREAD,
    notifyDest: { channel: "http-bridge", target: THREAD } as never,
    ...(noEgress ? { noEgress: true as const } : {}),
  });
  await wj.onWorkerComplete(aId, { result: `${A_MARK}:${name}` });
  await Promise.race([done, new Promise((r) => setTimeout(r, 15_000))]);
  const b = wj.listJobs().find((j) => j.label === `B-${name}`);
  return { bSpawned: b !== undefined, bNoEgress: b?.noEgress ?? null, doneTurn: doneTurnNoEgress[name] ?? null };
};

const out: Record<string, unknown> = {};
let error = "";
try {
  out.off = await runCase("off", true);
  out.on = await runCase("on", false);
} catch (e) {
  error = e instanceof Error ? `${e.message}\n${e.stack ?? ""}` : String(e);
}
realLog("NOEGRESS_RESULT " + JSON.stringify({ ...out, error }));
process.exit(0);
