/**
 * 회귀: **직전 질문과 재전달 안내는 요청마다 한 번 꺼내고, 같은 요청의 폴백이 다시 쓴다** (2026-12-30, docs/decisions/2026-12-30-request-notices-across-fallback.md).
 *
 * 배경: 안내를 꺼내 지우는 자리가 어댑터 시도마다 불리는 조립 함수였다. 첫 모델이 실패하면 이어받은 모델은 «무엇에 대한 답인지» 와 «이미 다시 보내는
 *  중인 보고» 를 모른 채 답했다. 어댑터를 직접 부르는 검사로는 안 보여, 실제 풀 폴백으로 나간 요청을 센다.
 * 등급: 동작(자식 프로세스 하나 — 실모델·네트워크 0) + 진입점 배선 대조 한 건. 안내가 실린다는 것이지 모델이 따른다는 증명은 아니다.
 */
import { assert, assertIsolated, type Assertion, type RegressionCheck } from "./_framework.js";
import { runChildChecks } from "./_child-checks.js";
import { readSourceSync } from "./_wiring.js";

export const check: RegressionCheck = {
  name: "request-notices-survive-fallback",
  guards: "폴백한 모델이 직전 선택지 질문과 작업 보고 재전달 안내를 못 받던 것 — 반대로 끝난 요청의 안내가 다음 요청·다른 대화·자식에게 새는 것",
  run: async (): Promise<Assertion[]> => {
    assertIsolated();
    const src = readSourceSync("src/index.ts");
    const stop = src.slice(src.indexOf("if (stoppedWhileStarting) {"), src.indexOf("if (hookOut.block) {"));
    const block = src.slice(src.indexOf("if (hookOut.block) {"), src.indexOf("if (hookOut.additionalContext.length"));
    const queued = src.slice(src.indexOf("onQueued: (m, behind) => {"), src.indexOf("onSkipped: (m, skip)"));
    return [
      ...(await runChildChecks(new URL("./_request-notices-child.ts", import.meta.url))),
      assert("[배선] 시작 중 멈춤은 그 요청의 안내를 끝내고, 훅 차단·줄 취소는 돌려놓고, 새 턴으로 줄 설 때만 메시지에 싣는다",
        /takeOnceNotices\(\{ threadKey: turnSessionOf\(msg\)[^;]*msg\.recoveryNotice[^;]*reportOmittable/.test(stop) && stop.includes("return;") && block.includes("releaseUnstarted(msg);") && /const releaseUnstarted = [^\n]*\n  returnRecoveryNotice\(msg\);/.test(src) && src.includes("onCancel: () => releaseUnstarted(msg),") && queued.includes("if (steerable(m)) attachRecoveryNotice(m);"),
        { stop: stop.slice(0, 300), queued: queued.slice(0, 200) }),
    ];
  },
};
