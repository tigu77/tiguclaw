/**
 * 회귀: **Gemini(Antigravity) 실행기 플러그인** (2026-12-23, `docs/decisions/2026-12-23-executor-plugin-structure.md` 검증 14~18).
 *
 * 가짜 `agy` 자식 프로세스와 실제 플러그인 코드로 돈다. 실제 `agy` 는 띄우지 않는다. 등급: 동작(모델·네트워크 0).
 */
import { runChildChecks } from "./_child-checks.js";
import { assert, type RegressionCheck } from "./_framework.js";

export const check: RegressionCheck = {
  name: "antigravity-plugin",
  guards:
    "API 키로 과금되거나 먼저 묻게 하는 훅 없이 agy 가 시작됨 · 키체인 없는 홈에서 띄워 Mac 에 «키체인을 찾을 수 없음» 창이 뜸 · 승인 없이 돈 도구를 못 끊음 · 추가 지시 때 첫 응답만 보고 답을 잃음 · 거부 뒤 말없이 끝남 · 끊은 턴이 완료로 기록되거나 자식이 남음",
  run: async () =>
    process.platform === "win32"
      ? [assert("Windows 는 실행 가능한 가짜 agy.exe 가 없어 이 검사를 건너뛴다(미검증)", true, null)]
      : runChildChecks(new URL("./_antigravity-plugin-child.ts", import.meta.url)),
};
