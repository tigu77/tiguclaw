/**
 * 회귀: **선택지 카드의 답은 최근 질문이 아니라 그 카드의 질문에 이어진다** (2026-12-30, docs/decisions/2026-12-30-request-notices-across-fallback.md §B).
 *
 * 배경: 모델용 «직전 질문» 은 대화마다 한 칸이라 다른 말에 소진되거나 다음 질문에 덮였다. 카드는 질문 id 를 보내는데 중복 판정에만 쓰고 모델에는
 *  «이거 쉽게 설명해줘봐» 만 갔다. 반대 사고도 본다: 일반 글에 옛 질문을 붙이기, A 의 답이 B 를 소진하기, 직접 쓴 글을 승인으로 적기.
 * 등급: 동작(자식 프로세스 — 실제 도구·대장·HTTP 입구·텔레그램 버튼·라우터·폴백, 실모델·실발송 0) + 진입점 배선 대조.
 */
import { assert, assertIsolated, type Assertion, type RegressionCheck } from "./_framework.js";
import { runChildChecks } from "./_child-checks.js";
import { readSourceSync } from "./_wiring.js";

export const check: RegressionCheck = {
  name: "prompt-answer-original-question",
  guards: "지난 질문의 카드에 답하면 모델이 무엇에 대한 답인지 모르거나 최근 질문의 답으로 읽던 것 — 반대로 일반 글에 옛 질문이 붙거나 다른 질문의 답할 기회가 사라지는 것",
  run: async (): Promise<Assertion[]> => {
    assertIsolated();
    const src = readSourceSync("src/index.ts");
    const qh = src.indexOf("const queueHandler: MessageHandler = (msg) => {");
    const attach = src.indexOf("attachPromptAnswer(msg);", qh);
    const reinject = [
      "runUserPromptSubmitHooks({\n      prompt: effectiveText,",
      "if (hookOut.block) {",
      "if (msg.textWithCards !== undefined) effectiveText = msg.textWithCards;",
      "if (hookOut.additionalContext.length",
    ].map((s) => src.indexOf(s));
    const copyOrigin = /originThreadKey: turnSessionOf\(msg\),\s*\},\s*\),\s*\/\/ 대화 밖/.exec(src)?.index ?? -1;
    const reopen = {
      hookBlock: src.slice(src.indexOf("if (hookOut.block) {"), src.indexOf("if (hookOut.additionalContext.length")).includes("releaseUnstarted(msg);"),
      queueCancel: src.includes("onCancel: () => releaseUnstarted(msg),"),
      reopens: /const releaseUnstarted = [\s\S]{0,200}?reopenPromptAnswer\(msg\.promptAnswerId\);/.test(src),
      codexEchoes: (readSourceSync("src/core/llm-runtime/adapters/openai-codex-oauth.ts").match(/\$\{withoutPromptAnswer\(input\.text\)\.slice\(0, 200\)\}/g) ?? []).length,
    };
    return [
      ...(await runChildChecks(new URL("./_prompt-answer-question-child.ts", import.meta.url))),
      assert("[배선] 카드는 입구에서 끼워넣기·줄 서기보다 먼저 싣고, 모델 글 앞에 붙이고, 시작 중 멈춤은 다른 질문을 지우지 않는다",
        attach > qh && attach < src.indexOf("return admitTurn(", qh) &&
          /effectiveText = withPromptAnswer\(withReplyQuote\(effectiveText, msg\.replyToText, replyQuoteRefOf\(msg\)\), msg\.promptAnswer\);/.test(src) &&
          /takeOnceNotices\(\{ threadKey: turnSessionOf\(msg\), \.\.\.\(msg\.promptAnswer !== undefined \? \{ answersPrompt: true/.test(src),
        { qh, attach }),
      assert("[배선] 재주입 글의 카드는 훅이 사용자 글을 받은 뒤, 훅 배경을 붙이기 전에 싣는다",
        reinject.every((x, i, a) => x > (a[i - 1] ?? 0)), reinject),
      assert("[배선] 다른 채널에 띄운 선택지 사본의 답 좌표도 지금 도는 대화다",
        copyOrigin >= 0, { copyOrigin }),
      assert("[배선] 훅이 막은 답과 줄에서 취소한 답은 그 질문을 다시 연다 · Codex 가 사용자의 말을 되짚는 두 자리는 카드를 뺀다",
        reopen.hookBlock && reopen.queueCancel && reopen.reopens && reopen.codexEchoes === 2, reopen),
    ];
  },
};
