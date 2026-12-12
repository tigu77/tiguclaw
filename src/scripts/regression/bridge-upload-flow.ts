/**
 * 회귀: **조각 업로드의 확정·넘김·release·겹친 쓰기·재시작·볼륨·수명** — 실제 HTTP(임시 홈·임시 포트 브리지, 핸들러 계수 스텁).
 *  설계 `docs/decisions/2026-12-11-dashboard-large-attachments-design.md` §11-2·3·4·8 서버 몫 + §11-10 `formatAttachments` 모양.
 *
 * 매 경우 응답 + 핸들러 호출 수 + 업로드 상태 + release 관측을 함께 본다. 파일은 수 KiB 합성 데이터뿐이고,
 *  실패·시계·EXDEV·pid 확인·삭제 실패는 `uploadTestHooks` 주입으로 만든다(제품 기본 동작은 비어 있는 훅).
 * 등급: 동작(자식 프로세스 + 실제 HTTP · 다른 프로세스 브리지 1회 · 수명 짧은 sleep 프로세스 2개).
 */
import { assertIsolated, type Assertion, type RegressionCheck } from "./_framework.js";
import { runChildChecks } from "./_child-checks.js";

export const check: RegressionCheck = {
  name: "bridge-upload-flow",
  guards:
    "대시보드 조각 업로드가 핸들러에 넘기지 않은 메시지를 «넘김» 으로 남기거나(또는 그 반대) · 다른 방 업로드를 끌어오거나 · 겹친 쓰기로 파일 길이와 size 가 갈리거나 · 이동 실패에 첨부가 사라지거나 · 살아 있는 다른 브리지·진행 중 작업의 스테이징을 지우거나 · 타이머가 둘 생기던 것",
  run: async (): Promise<Assertion[]> => {
    assertIsolated();
    return runChildChecks(new URL("./_bridge-upload-flow-child.ts", import.meta.url), 240_000);
  },
};
