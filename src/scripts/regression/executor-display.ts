/**
 * 회귀: **외부 실행기의 표시** (2026-12-23, `docs/decisions/2026-12-23-executor-plugin-structure.md` 검증 7 의 화면 몫·2 의 안내).
 *
 * 실제 `runRegionA` 이벤트 → 잡 장부 → 실제 카드 함수, 실제 모듈 카드·`/providers`·로그인 안내·`doctor`. 등급: 동작(모델·네트워크 0).
 */
import { runChildChecks } from "./_child-checks.js";
import type { RegressionCheck } from "./_framework.js";

export const check: RegressionCheck = {
  name: "executor-display",
  guards:
    "모르는 호출 수를 «API 호출 0회·1회» 로 보임 · 등록만 된 외부 실행기를 «인증됨» 으로 보임 · 꺼진 실행기에 «키 미설정» 이나 `.env` 키를 권함 · doctor 가 외부 실행기만 쓰는 설치를 치명으로 셈",
  run: async () => runChildChecks(new URL("./_executor-display-child.ts", import.meta.url)),
};
