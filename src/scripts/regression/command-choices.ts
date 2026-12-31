/**
 * 회귀: **커맨드 파일만으로 보기와 확인 문구를 정하고, 고르는 것은 승인이 아니다** (2026-12-30, docs/decisions/2026-12-30-command-choices.md).
 *
 * 지키는 것:
 *  ① `/프로젝트관리` → `/빌드` → `/build-aab` — 두 채널(진짜 http-bridge · 진짜 텔레그램 채널+가짜 Bot API)에서 매 단계 사용자가 고르고,
 *     비서에게 가는 것은 `prompt` 보기와 프롬프트형 커맨드뿐이다. 인자는 끝까지 그대로 간다.
 *  ② 확인 카드 문구를 바꿔도 실제로 돌 줄과 «어느 버튼이 실행인지» 는 코어가 늘 보인다. 플러그인 승인 카드는 못 바꾼다.
 *  ③ 카드가 뜬 뒤 정의·대상이 바뀐 버튼은 아무것도 돌리지 않고 비서에게도 안 간다. 일회 확인이 영속 승인으로 기록되지 않는다.
 *  ④ 틀린 정의는 이유 한 줄로 끝난다 — 같은 이름의 다른 커맨드가 대신 돌거나 글이 비서에게 가지 않는다.
 *  ⑤ `register_command` 가 같은 검사를 거쳐 만든다.
 *
 * 등급: **동작** — 자식 프로세스의 격리 홈. 외부 전송 0.
 */
import { runChildChecks } from "./_child-checks.js";
import type { Assertion, RegressionCheck } from "./_framework.js";

export const check: RegressionCheck = {
  name: "command-choices",
  guards: "선택형 커맨드의 고르기가 승인·모델을 우회하거나, 바뀐·틀린 정의의 버튼이 엉뚱한 것을 돌리는 것",
  run: async (): Promise<Assertion[]> => runChildChecks(new URL("./_command-choices-child.ts", import.meta.url)),
};
