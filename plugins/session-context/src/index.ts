/**
 * **현재 세션 컨텍스트 플러그인** — 지금 보는 대화의 마지막 완료 메인 요청 측정을 위젯 패널에 (2026-12-19).
 *
 * ★서버 코드가 없다(`running-work` 와 같은 경계). 값은 화면에서 `ctx.resource("session-context")` 로 온다 —
 *  측정·무효화·순서는 코어(`src/core/session-context.ts`·대시보드 `session-context.js`)가 한 번 정하고, 표현은 위젯 몫이다.
 *  같은 리소스로 숫자·잔량·막대 등 다른 표현의 사용자 위젯을 만들 수 있다(`docs/plugins.*.md` §8 예시).
 */
export default class SessionContextPlugin {
  readonly name = "session-context";
  async startService(): Promise<void> {}
  async stop(): Promise<void> {}
}
