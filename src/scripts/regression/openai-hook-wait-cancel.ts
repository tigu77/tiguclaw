/**
 * 회귀: **OpenAI 어댑터 — 승인 훅을 기다리는 사이 취소되면, 훅이 허용해도 도구를 실제로 부르지 않는다** (2026-12-15).
 *
 * 실행 기준은 «도구 시작 표시» 가 아니라 **실제 브리지 호출**이다(SIWC 단계 A 판정 4 ② · Codex 는 같은 날 고침 —
 * `codex-tool-execution-activity` `hook-wait-cancel`). OpenAI 는 SDK 가 `callTool` 을 부르기 직전에만 신호를 보고,
 * 승인 훅은 그 안(`wireToolHooks`)에서 기다리므로 대기 중 /stop 을 못 막았다. 수정 전 실측: Write 1회(병렬 2회)
 * 실제 실행 · 부작용 표식 1(2) · PostToolUse 1(2) — 턴 반환 **전**에 실행됐다(SDK 가 도구를 기다린 뒤 반환).
 *
 * 세는 것: 파일 생성(=브리지가 실제로 불렸나) · replay 부작용 표식 · PostToolUse · 모델 재요청 수 · 취소 사유.
 * 턴 반환 뒤 1.5초를 더 보고 늦은 실행도 0 인지 본다. 대조군 두 개(허용 1회 · 이미 들어간 호출 중 취소)가
 * «실행된 것은 그대로 센다» 를 지킨다 — 그게 재전송·폴백을 막는 입력이다.
 */
import { fileURLToPath } from "node:url";
import { assert, spawnWithin, type Assertion, type RegressionCheck } from "./_framework.js";

type Snap = { written: boolean[]; unsafeCount: number; postRuns: number; hookEntered: boolean; hookAllowed: number; pluginCalls: number };
type Result = {
  mode: string; calls: number; error: string; errorName: string; text?: string;
  abortedAt?: Snap; atReturn: Snap; later: Snap;
};

export const check: RegressionCheck = {
  name: "openai-hook-wait-cancel",
  guards: "OpenAI 어댑터에서 승인 훅 대기 중 /stop 이 와도 훅이 허용하면 도구가 실제로 실행되던 결함(Codex 와 같은 틈)",
  run: async () => {
    const assertions: Assertion[] = [];
    for (const mode of ["allow", "cancel", "parallel-cancel", "plugin-cancel", "plugin-cancel-during"]) {
      const r = await spawnWithin(30_000, `OpenAI 훅 대기 취소 ${mode}`, ["--import", "tsx", fileURLToPath(new URL("./_openai-hook-wait-cancel-child.ts", import.meta.url)), mode]);
      const line = r.out.split(/\r?\n/).find((l) => l.startsWith("OPENAI_HOOK_WAIT_RESULT "));
      assertions.push(assert(`${mode}: 실제 어댑터 자식이 끝난다`, !r.timedOut && line !== undefined, line ?? r.err.slice(-1800)));
      if (line === undefined) continue;
      const v = JSON.parse(line.slice("OPENAI_HOOK_WAIT_RESULT ".length)) as Result;
      const files = mode === "parallel-cancel" ? 2 : 1;
      if (mode === "allow") {
        assertions.push(assert("allow(대조군): 허용된 호출은 1회 실행·부작용 표식 1·PostToolUse 1·정상 답",
          v.later.written[0] === true && v.later.unsafeCount === 1 && v.later.postRuns === 1 && v.later.hookAllowed === 1 &&
          v.error === "" && v.calls === 2 && v.text === "끝", v));
        continue;
      }
      if (mode === "plugin-cancel-during") {
        // 이미 브리지에 들어간 호출은 못 끊는다(기존 한계) — 대신 실행 1 과 부작용 표식 1 이 남아야 재전송·폴백이 막힌다.
        assertions.push(assert("plugin-cancel-during(대조군): 실행 중 취소는 실행 1·부작용 표식 1·재요청 0·취소로 끝남",
          v.later.written[0] === true && v.later.pluginCalls === 1 && v.later.unsafeCount === 1 && v.calls === 1 && v.error.includes("synthetic cancellation"), v));
        continue;
      }
      // 훅에 들어간 뒤·허용 전에 취소했고(시간 순서), 훅은 허용으로 끝났다 — 그래도 실행 0.
      assertions.push(assert(`${mode}: 훅 진입 뒤·허용 전에 취소됐고 훅은 허용으로 끝났다`,
        v.abortedAt?.hookEntered === true && v.abortedAt.hookAllowed === 0 && v.later.hookAllowed === files, v));
      assertions.push(assert(`${mode}: ★승인 대기 중 취소는 실행 0·부작용 표식 0·PostToolUse 0 — 턴 반환 뒤에도`,
        v.atReturn.written.every((w) => !w) && v.later.written.every((w) => !w) &&
        v.later.unsafeCount === 0 && v.later.postRuns === 0 && v.later.pluginCalls === 0, v));
      // 취소를 성공으로 바꾸지 않고, 사유를 보존하며, 모델에 다시 묻지 않는다(재요청 0).
      const reasonOk = mode === "cancel"
        ? v.errorName === "UserCancelledError"
        : v.error.includes("synthetic cancellation");
      assertions.push(assert(`${mode}: 취소 사유 보존·재요청 0`, reasonOk && v.calls === 1 && v.text === undefined, v));
    }
    return assertions;
  },
};
