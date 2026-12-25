/**
 * 회귀: **Claude 가 압축하며 만든 요약을 다른 모델이 이어받는다** (2026-12-25, `docs/decisions/2026-12-25-answer-first-and-claude-summary.md` §4).
 *
 * 사고: Claude 로 길게 나눈 대화를 다른 모델로 바꾸면, 이미 있는 Claude 의 요약을 버리고 원문 81턴을 처음부터 다시 접었다(545초).
 * 지키는 것: 요약에도 원문에도 없는 구간이 조용히 생기지 않는다(워터마크) · 비운 대화가 되살아나지 않는다 · Claude 의 입력은 그대로다 ·
 *  메시지 지점 가지치기가 지금 되던 곳에서 계속 된다.
 * 등급: **실행** — 가짜 SDK 스트림(세션 파일·훅·경계까지) → 실제 `runRegionA`·적재·저장·가지치기·접기. 모델 호출 0.
 */
import { runChildChecks } from "./_child-checks.js";
import type { RegressionCheck } from "./_framework.js";

export const check: RegressionCheck = {
  name: "claude-summary-shared",
  guards:
    "Claude 가 이미 만든 요약을 버리고 다른 모델이 원문을 처음부터 다시 접던 것 · 요약이 덮지 않은 구간을 덮었다고 적어 조용히 잃는 것 · 비운 대화의 요약 부활 · 압축 요약이 사용자의 말로 두 번 실리던 것 · 가지에 갈라낸 뒤 내용이 새는 것",
  run: async () => runChildChecks(new URL("./_claude-summary-child.ts", import.meta.url)),
};
