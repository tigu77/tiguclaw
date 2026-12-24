/**
 * 회귀: **외부 실행기 플러그인의 등록과 한 턴** (2026-12-23, `docs/decisions/2026-12-23-executor-plugin-structure.md` 검증 1~4·6·7·9).
 *
 * 임시 홈의 모의 실행기 플러그인을 **실제 로더·배선·`runRegionA`** 로 돌린다(모델·네트워크 0). 등급: 동작.
 */
import { runChildChecks } from "./_child-checks.js";
import type { RegressionCheck } from "./_framework.js";

export const check: RegressionCheck = {
  name: "executor-turn",
  guards:
    "외부 실행기에 요청을 넘긴 뒤 단절·한도·예외가 났을 때 다른 모델로 다시 돌려 같은 일을 두 번 하던 것 — 그리고 꺼진 실행기가 조용히 기본 모델로 바뀜 · 상대 원문이 한도·인증 판정에 걸림 · 추가 지시의 유실과 중복 · 끊긴 턴을 완료로 적음 · 모르는 호출 수를 0/1 로 적음",
  run: async () => runChildChecks(new URL("./_executor-turn-child.ts", import.meta.url)),
};
