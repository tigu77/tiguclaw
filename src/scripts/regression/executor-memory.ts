/**
 * 회귀: **외부 실행기의 긴 대화 기억·크기 한계·보조 호출** (2026-12-23, `docs/decisions/2026-12-23-executor-plugin-structure.md` 검증 10·11·13).
 *
 * 저장소·요약 드라이버·조립을 실제로 돌린다. 등급: 동작(모델·네트워크 0).
 */
import { runChildChecks } from "./_child-checks.js";
import type { RegressionCheck } from "./_framework.js";

export const check: RegressionCheck = {
  name: "executor-memory",
  guards:
    "상대가 넘친 요청을 조용히 잘라 현재 질문이 사라짐 · 요약 실패가 크기 탓으로 읽혀 요약 예산이 줄어듦 · 멈춘 요약이 그 대화의 잠금을 재시작까지 쥠 · 구독 모델을 다른 앱의 추론 백엔드로 빌려줌",
  run: async () => runChildChecks(new URL("./_executor-memory-child.ts", import.meta.url)),
};
