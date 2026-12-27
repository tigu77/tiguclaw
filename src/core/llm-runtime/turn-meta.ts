/**
 * **턴을 시작할 때 «이 모델 · 이 강도» 를 한 번 알린다** — `llm.turn_meta` (2026-09-30 정태님).
 *
 * ★왜: 강도는 turn_done 에만 실렸다. 매니저 잡은 긴 턴 하나로 도는 일이 많아 **잡이 끝날 때까지 잡 카드에
 *  강도가 안 떴고**, 채팅 카드도 턴이 끝나야 붙었다. 강도는 턴을 시작할 때 이미 정해진다.
 * ★값은 **어댑터가 실제로 보낼 변수 그대로**다(부르는 자리 = 그 변수를 정한 자리). 파사드가 따로 계산하면 codex 의
 *  빈 모델 → 환경변수·기본 모델 같은 어댑터 규칙과 갈린다. 끝의 turn_done 이 최종값이다(여기는 먼저 보이는 것뿐).
 *  상대가 실제 강도를 알려 주는 어댑터는 다시 낸다(2026-12-27) — Claude 는 훅의 `effort`, 외부 실행기는 `ExecutorSession.applied`.
 *  앞 실행에서 기억한 값(`rememberObservedReasoning`)은 여기 싣지 않는다 — 이 실행이 보내지도 확인하지도 않은 값이다(모델 프로필 화면만 쓴다).
 * ★강도를 모르면 네 어댑터 모두 `REASONING_NOT_SENT` 를 **명시**한다(«강도 기본»). 필드가 없는 것은 옛 기록뿐이고 화면은 아무것도 안 붙인다.
 */
import { getEventBus } from "../eventbus.js";

/**
 * «강도를 모른다 — 안 보냈고 상대도 알려 주지 않았다(모델의 기본)» 표식 (2026-10-01). 화면은 이 값일 때만 «강도 기본» 을 붙인다.
 * ★종전엔 «강도 없음 + claude 모델» 을 «기본» 으로 읽어, **모름**(옛 기록·새로고침 중 진행 턴·모델 미지정 턴)까지
 *  «기본» 이라 단언했다 — 실제로 high 를 보낸 턴도 그렇게 보였다(적대 검토). 요청의 `effort` 에는 절대 싣지 않는다.
 */
export const REASONING_NOT_SENT = "default";

export const publishTurnMeta = (input: {
  threadKey: string;
  internal?: boolean;
  adapter: string;
  model: string | undefined;
  reasoning: string | undefined;
}): void => {
  // 분류성 내부 호출은 턴 이벤트를 안 낸다(turn_done 과 같은 규칙).
  if (input.internal === true || typeof input.model !== "string" || input.model.trim() === "") return;
  try {
    getEventBus().publish({
      type: "llm.turn_meta",
      ts: Date.now(),
      payload: {
        threadKey: input.threadKey,
        adapter: input.adapter,
        model: input.model.trim(),
        ...(typeof input.reasoning === "string" && input.reasoning !== "" ? { reasoning: input.reasoning } : {}),
      },
    });
  } catch (e) {
    console.error("llm-runtime: turn_meta publish failed:", e);
  }
};
