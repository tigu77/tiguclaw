/**
 * 회귀: **외부 실행기의 상대 대화 이어 쓰기** (2026-12-24, `docs/decisions/2026-12-24-executor-session-reuse.md` 검증 1~5).
 *
 * 상대 대화를 기억하는 모의 실행기로 실제 턴·저장·요약 경로를 돈다(모델·네트워크 0). 실제 `agy` 의 모양은 `antigravity-plugin` 이 본다. 등급: 동작.
 */
import { runChildChecks } from "./_child-checks.js";
import type { RegressionCheck } from "./_framework.js";

export const check: RegressionCheck = {
  name: "executor-resume",
  guards:
    "상대가 우리 기록과 다른 대화를 이어 써 다른 모델의 답·초기화·실패를 모른 채 답함 · 이력이 두 번 실림 · 멀쩡한 대화가 매번 새로 열려 앞부분을 다시 냄 · 이어 쓰면서도 요약을 기다림 · 커진 대화를 끝없이 이음 · 앞 턴의 도구 주소가 살아 있음",
  run: async () => runChildChecks(new URL("./_executor-resume-child.ts", import.meta.url)),
};
