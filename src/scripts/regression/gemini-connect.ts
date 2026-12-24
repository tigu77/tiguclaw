/**
 * 회귀: **플러그인 화면에서 Gemini 구독 연결** — 설치·로그인·모델 등록·해제(2026-12-23, `docs/decisions/2026-12-23-gemini-connect-from-dashboard.md`).
 *
 * 실제 플러그인 코드에 가짜 배포 서버(`fetch`)·가짜 `agy`·가짜 `codesign` 을 물린다. 실제 `agy`·구글에는 가지 않는다. 등급: 동작(모델·네트워크 0).
 */
import { runChildChecks } from "./_child-checks.js";
import { assert, type RegressionCheck } from "./_framework.js";

export const check: RegressionCheck = {
  name: "gemini-connect",
  guards:
    "검증하지 않은 파일이 설치됨 · 사용자의 agy 를 덮음 · 실패 뒤 찌꺼기가 남아 다시 못 함 · 로그인 주소·코드가 로그에 남음 · 취소하거나 플러그인을 꺼도 로그인 자식이 남음 · Gemini 를 연결했더니 쓰던 기본 모델이 바뀜 · 해제가 사용자의 설정까지 지움",
  run: async () =>
    process.platform === "win32"
      ? [assert("Windows 는 실행 가능한 가짜 agy.exe 가 없어 이 검사를 건너뛴다(미검증)", true, null)]
      : [...runChildChecks(new URL("./_gemini-connect-child.ts", import.meta.url)), ...runChildChecks(new URL("./_executor-model-child.ts", import.meta.url))],
};
