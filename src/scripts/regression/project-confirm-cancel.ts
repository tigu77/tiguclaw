/**
 * 회귀: **커맨드 실행 확인에서 «취소» 를 누르면 «취소했어요» 한 줄로 끝난다** (2026-12-30, docs/decisions/2026-12-30-project-confirm-cancel.md).
 *
 * 신고(v0.95.0 대시보드): `confirm: true` 커맨드(/build-aab)의 확인 카드에서 취소를 누르면 취소 값이 `/project` 라 프로젝트 카드가 다시 떴다.
 *
 * 지키는 것(대시보드 = 진짜 http-bridge 의 `POST /messages` · 텔레그램 = 진짜 채널 + 가짜 Bot API):
 *  ① 실행 확인·플러그인 승인 확인 둘 다 — 취소 = 답 한 줄 · 새 카드 0 · 실행 0 · 승인 기록 0 · 비서 전달 0 (한국어·영어)
 *  ② 같은 확인의 «실행» 은 종전대로 돈다(승인도 기록)
 *  ③ 다른 취소는 그대로 — 연결 해제 확인의 취소는 목록으로, 연결은 유지
 *
 * 등급: **동작** — 자식 프로세스의 격리 홈(_child-checks.ts). 외부 전송 0.
 */
import { runChildChecks } from "./_child-checks.js";
import type { Assertion, RegressionCheck } from "./_framework.js";

export const check: RegressionCheck = {
  name: "project-confirm-cancel",
  guards: "커맨드 실행·플러그인 승인 확인에서 취소를 눌렀는데 프로젝트 메뉴 카드가 다시 뜨던 것(대시보드·텔레그램)",
  run: async (): Promise<Assertion[]> => runChildChecks(new URL("./_project-confirm-cancel-child.ts", import.meta.url)),
};
