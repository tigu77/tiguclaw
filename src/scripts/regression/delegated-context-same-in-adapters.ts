/**
 * 회귀: **맡긴 대화의 연결 프로젝트가 네 실행 경로의 서브에 똑같이 닿는다** (2026-12-30, docs/decisions/2026-12-30-delegated-project-context.md).
 *
 * 배경: 연결 상속은 공용 함수에 있었지만 Codex·OpenAI 호환·외부 실행기(Gemini)는 서브 턴에서 그 함수를 부르지 않았다. 기존 검사
 *  (`session-project-links`)는 함수를 직접 불러 이 차이를 못 봤다. 그래서 여기선 **모델에 보내기 직전의 글**을 본다.
 *  같은 자리에서 반대쪽도 지킨다 — 다른 대화의 연결, 메인의 목적지·직전 질문·전달 복구가 자식에게 새거나 먼저 지워지지 않는다.
 * 등급: 동작(자식 프로세스 하나 — 실모델·네트워크 0). 글이 실린다는 것이지 모델이 그대로 쓴다는 증명은 아니다.
 */
import { assertIsolated, type Assertion, type RegressionCheck } from "./_framework.js";
import { runChildChecks } from "./_child-checks.js";

export const check: RegressionCheck = {
  name: "delegated-context-same-in-adapters",
  guards: "Codex·OpenAI 호환·외부 실행기로 도는 서브에이전트만 맡긴 대화의 연결 프로젝트를 모르던 것 — 반대로 메인의 목적지·질문이 자식에게 새는 것",
  run: async (): Promise<Assertion[]> => {
    assertIsolated();
    return runChildChecks(new URL("./_delegated-context-child.ts", import.meta.url));
  },
};
