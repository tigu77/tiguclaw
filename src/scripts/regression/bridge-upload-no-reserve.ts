/**
 * 회귀: **대시보드 첨부의 디스크 예비 강제 제거** (2026-12-13 정태님 «그냥 기본 제한만 없애는걸로 하자»).
 *
 * 종전엔 생성 때 max(2GiB, 볼륨 5%), 조각 때 1GiB 를 남겨 두라고 강제해 파일이 들어갈 공간이 있어도 그 아래면 507 이었다.
 * 지키는 것: 들어갈 공간이 있으면 종전 기준 아래여도 전송 성공 · 실제 쓰기 공간 부족(ENOSPC)은 그 조각 507 `disk-full`(화면은 재시도하지 않고
 *  초안·첨부를 돌려준다 — `dashboard-send-order`·`dashboard-upload-composer` 의 507 복원) · 앞 조각·다른 정상 파일 보존 · 파일/메시지 크기·
 *  쿼터·동시성 등 다른 제한은 그대로(`bridge-upload-verdicts`).
 * 등급: 동작(자식 프로세스 + 실제 HTTP 브리지 · 남은 공간은 기존 시험 갈고리 · ENOSPC 는 `node:fs` 쓰기 지점 주입 — 제품 훅 없음).
 */
import { assertIsolated, type Assertion, type RegressionCheck } from "./_framework.js";
import { runChildChecks } from "./_child-checks.js";

export const check: RegressionCheck = {
  name: "bridge-upload-no-reserve",
  guards: "대시보드 첨부가 파일이 들어갈 공간이 있어도 디스크 예비(생성 max(2GiB,5%)·조각 1GiB) 아래면 거절되던 것 — 걷으면서 실제 쓰기 공간 부족이 조용히 재시도·일반 오류가 되거나 받은 조각·다른 파일을 잃는 것",
  run: async (): Promise<Assertion[]> => {
    assertIsolated();
    return runChildChecks(new URL("./_bridge-upload-no-reserve-child.ts", import.meta.url), 120_000);
  },
};
