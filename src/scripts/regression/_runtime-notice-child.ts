/**
 * `runtime-notice-shown-once` 의 서버 쪽 자식 — 실제 `deliverTurnReply` → 실제 버스 → `event-persist` → 대화 기록(chat_log)을 격리 저장소에서 돈다.
 * ★왜 자식인가: `startEventPersistence` 가 전역 버스를 구독한다 — 같은 프로세스의 다른 검사에 새지 않게.
 * 출력: 마지막 줄에 JSON 한 줄 — 시나리오별 채널 답 · 송신 이벤트(ts·payload) · 저장 행.
 */
import { mkdtempSync } from "node:fs";
import path from "node:path";
import { assertIsolated } from "./_framework.js";

const NOTICE = "ℹ️ RUNTIME_NOTICE_FIXTURE";

const main = async (): Promise<void> => {
  assertIsolated();
  process.env.TIGUCLAW_HOME = mkdtempSync(path.join(process.env.TIGUCLAW_HOME!, "runtime-notice-"));
  const { initStore } = await import("../../store/sessions.js");
  const { getEventBus } = await import("../../core/eventbus.js");
  const { startEventPersistence } = await import("../../core/event-persist.js");
  const { getRecentChatLog, chatIdAtExactTs, findTurnRow } = await import("../../store/chat-log.js");
  const { deliverTurnReply } = await import("../../core/entry/reply-command.js");
  initStore();
  const bus = getEventBus();
  startEventPersistence(bus);
  const outs: Array<{ ts: number; payload: Record<string, unknown> }> = [];
  bus.subscribe((ev) => {
    if (ev.type === "channel.message.out") outs.push({ ts: ev.ts, payload: ev.payload as Record<string, unknown> });
  });

  const scenarios: Record<string, { text: string; runtimeNotice?: string; tie?: true }> = {
    notice: { text: `답\n\n${NOTICE}`, runtimeNotice: NOTICE },
    // 시계를 멈춰 «방금 낸 텍스트 세그먼트와 같은 ms» 를 결정적으로 만든다 — 통지가 세그먼트보다 뒤 시각이어야 새로고침에서 답 아래에 남는다(GPT R4).
    tie: { text: `답\n\n${NOTICE}`, runtimeNotice: NOTICE, tie: true },
    // 본문이 기록 상한(5만 자)에 꽉 차도 안내는 따로 남는다(GPT R2).
    long: { text: `${"가".repeat(50_000)}\n\n${NOTICE}`, runtimeNotice: NOTICE },
    // 모델 답이 비었으면 안내가 곧 답 행 — 가르지 않는다.
    "empty-body": { text: NOTICE, runtimeNotice: NOTICE },
    // 안내 뒤에 다른 꼬리(모델 폴백 고지)가 붙은 경우 — 안내만 빼고 나머지는 본문 행에 둔다.
    "fallback-after": { text: `답\n\n${NOTICE}\n\n⚠️ fallback`, runtimeNotice: NOTICE },
    // 대조 — 안내 없는 답은 종전 그대로(행 하나, 글자 그대로).
    plain: { text: `답\n\n${NOTICE}` },
  };
  const result: Record<string, unknown> = {};
  let n = 0;
  for (const [name, o] of Object.entries(scenarios)) {
    const threadKey = `dashboard:runtime-notice-${name}`;
    const sent: string[] = [];
    const before = outs.length;
    n += 1;
    const realNow = Date.now;
    let segTs: number | null = null;
    if (o.tie === true) {
      const frozen = realNow();
      Date.now = () => frozen;
      segTs = frozen;
      bus.publish({ type: "llm.activity", ts: Date.now(), payload: { threadKey, adapter: "openai", kind: "text", seq: 0, label: "text", detail: "", text: "답" } });
    }
    try {
      await deliverTurnReply({
        msg: { channel: "http-bridge", threadKey, reply: async (text: string) => { sent.push(text); } },
        out: { text: o.text, ...(o.runtimeNotice !== undefined ? { runtimeNotice: o.runtimeNotice } : {}), model: "fixture-model", turn: { id: `turn-${n}`, through: 2 } } as never,
        replyText: o.text,
        bus,
        turnMarkable: () => true,
        fanOut: async () => {},
        suggest: () => {},
      });
    } finally {
      Date.now = realNow;
    }
    // 긴 글은 길이·안내 횟수로 줄여 싣는다(5만 자 본문을 그대로 내면 출력이 잘린다).
    const brief = (t: string): Record<string, unknown> => ({ text: t.length > 1000 ? t.slice(0, 100) : t, len: t.length, notices: t.split(NOTICE).length - 1 });
    const rows = getRecentChatLog({ limit: 20, threadKey }).map((e) => ({ ...e, ...brief(e.text) }));
    result[name] = {
      sent: sent.map(brief),
      outs: outs.slice(before).map((o) => ({ ts: o.ts, payload: { ...o.payload, ...brief(String(o.payload.text ?? "")) } })),
      rows,
      // 소비처 좌표(GPT R3) — 실시간 답글의 «시각 → 행» 조회(행마다 자기 id) · 갈라내기가 물려받는 상한(턴 표식 행 id).
      exact: rows.map((r) => chatIdAtExactTs(threadKey, r.ts, "assistant") ?? null),
      turnRowId: findTurnRow(threadKey, `turn-${n}`)?.id ?? null,
      segTs,
    };
  }
  process.stdout.write(JSON.stringify({ outcome: "ok", notice: NOTICE, result }) + "\n");
  process.exit(0);
};

main().catch((e) => {
  console.log(JSON.stringify({ outcome: "harness-error", message: String((e as Error)?.stack ?? e).slice(0, 400) }));
  process.exit(0);
});
