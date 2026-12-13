/**
 * 회귀: **같은 대화의 접수 순서 — `orderAfter`** (2026-12-13 v0.91.0 후보 ② · `plugins/http-bridge/message-order.ts`).
 *
 * 지키는 것: 앞 첨부 메시지가 첨부를 옮기는 동안 «그 다음» 을 실은 뒤 메시지는 핸들러에 가지 않고, 앞 메시지가 넘어가면(답변 완료가 아니라)
 *  곧바로 간다 · 앞 메시지가 거절돼도 뒤 메시지는 간다 · 앞 메시지가 끝내 안 오면 시한 뒤 간다 · 필드가 없으면 종전과 같다(역전 대조).
 * 등급: 동작(자식 프로세스 + 실제 HTTP 브리지 · 이동 지연은 업로드 시험 갈고리 `afterMove`).
 */
import { assertIsolated, type Assertion, type RegressionCheck } from "./_framework.js";
import { runChildChecks } from "./_child-checks.js";

export const check: RegressionCheck = {
  name: "bridge-message-order",
  guards:
    "첨부 메시지가 브리지에서 첨부를 옮기는 사이 뒤 글·선택지 답이 먼저 핸들러에 닿아 순서가 뒤집히던 것 · 고치면서 뒤 메시지를 앞 답변 완료까지 붙들거나 앞 거절·유실에 무기한 붙드는 것",
  run: async (): Promise<Assertion[]> => {
    assertIsolated();
    return runChildChecks(new URL("./_bridge-message-order-child.ts", import.meta.url), 120_000);
  },
};
