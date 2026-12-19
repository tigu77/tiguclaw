/**
 * 회귀: **작업자 실행이 끝났다(done)는 것을 «맡긴 임무 성공» 으로 표시하지 않는다** (2026-12-19 TC-01·02).
 *
 * 재현(합성): 작업자가 «수정은 했지만 필수 검증은 보류/실패» 로 정상 종료하면 잡 상태는 `done` 이다. 메인 완료 턴은 맡긴 임무·
 *  최신 지시·결과를 대조해 판단하지만, 그 턴이 실패했을 때의 raw 안전망과 미전달 재전달은 «✅ … 완료됐습니다» 를 머리에 붙였고
 *  새로고침한 작업 카드는 «✅ 완료» 였다 — 메인 판단을 거치지 않는 표면이 작업 종료를 임무 성공처럼 말했다.
 *
 * 지키는 것: 진짜 `onWorkerComplete`(재주입 실패 → raw 안전망)·`renderRedelivery` 로 낸 글이 ①작업자 결과 원문을 그대로 싣고
 *  ②성공 표식 없이 «임무 충족은 확인되지 않았다» 를 밝힌다 · 카드의 done 표기가 «완료» 가 아니다 · 실패·취소·중단은 종전 분기·문구 키로 간다.
 *  ★서버는 결과 글을 해석하지 않는다 — 정상 성공도 같은 중립 문구다(별도 성공 판정 칸은 만들지 않았다).
 *
 * 등급: 동작(안전망·재전달 — 진짜 완료 훅 · 카드 — 미니 DOM 에서 진짜 `handleWorkerEvent`) + 문구 고정(카드 표기).
 *  ★done 통지·카드 문구는 글자 그대로 고정한다 — «성공 낱말 금지» 목록은 새 표현(«All requirements met»)을 못 막는다(독립 변이 14·21·24).
 *   문구를 바꾸려면 여기 기대값도 같이 바꾸게 되고, 그때 «done 은 임무 충족이 아니다» 를 다시 읽게 된다.
 */
import { initEventBus } from "../../core/eventbus.js";
import { registerChannelOutbound, unregisterChannelOutbound } from "../../core/channel-outbound.js";
import { translate } from "../../core/i18n.js";
import { renderRedelivery } from "../../core/job-report-delivery.js";
import { __resetJobsForTest, __setMainHandlerForTest, mainMessageHandler, onWorkerComplete, registerJob, renderJobNotice } from "../../core/worker-jobs.js";
import { getWorkerJobRow } from "../../store/worker-jobs.js";
import { initStore } from "../../store/sessions.js";
import { assert, assertIsolated, i18nForContext, type Assertion, type RegressionCheck } from "./_framework.js";
import { bootDashboard, jsonResponse, makeClock } from "./_mini-dom.js";

const CH = "regr-done-not-success";
/** 긴 보고 — 미완 사유가 **끝**에 있다(앞만 남기고 자르면 «수정했습니다» 만 보인다 — 독립 변이 13). */
const PENDING = `수정은 반영했습니다.\n${"변경 내역 줄입니다. ".repeat(260)}\n필수 검증(전체 회귀)은 보류했습니다.`;
/** 카드의 done 표기 — 글자 그대로 고정(머리 주석). */
const CARD_DONE = { ko: "🏁 실행 끝남(결과 확인)", en: "🏁 Run ended (see result)" } as const;
/** done 통지(라벨 L · 결과 R) — 글자 그대로 고정(머리 주석). */
const NOTICE_DONE = {
  ko: "📋 백그라운드 작업 'L'의 실행이 끝났습니다. 아래는 작업자가 남긴 결과 보고 원문이며, 맡긴 임무가 모두 충족됐는지는 확인되지 않았습니다.\n결과:\nR",
  en: "📋 Background task 'L' has ended. Below is the worker's own report; whether the assigned task was fully met has not been verified.\nResult:\nR",
} as const;
/** 성공 단정으로 읽히는 표식 — 문구 파일에만 쓴다(작업자 결과 글은 해석하지 않는다). */
const SUCCESS_MARK = /✅|완료|성공|\b(done|complete[d]?|finished|success\w*)\b/i;

export const check: RegressionCheck = {
  name: "job-done-is-not-mission-success",
  guards:
    "작업자가 필수 검증을 보류·실패한 채 정상 종료했는데, 메인 판단을 거치지 않는 raw 안전망·재전달·작업 카드가 «✅ 완료» 로 표시해 전체 임무 성공처럼 보이던 것(2026-12-19 TC-01·02 합성 재현)",
  run: async (): Promise<Assertion[]> => {
    assertIsolated();
    initStore();
    initEventBus();
    const sent: string[] = [];
    registerChannelOutbound(CH, { deliver: async (_t, text) => { sent.push(text); return undefined; } });
    const orig = { warn: console.warn, error: console.error, handler: mainMessageHandler() };
    console.warn = () => {};
    console.error = () => {};
    try {
      __resetJobsForTest();
      __setMainHandlerForTest(async () => { throw new Error("회귀: 완료 턴 실패"); });
      const jobId = registerJob({
        label: "회귀 잡", task: "고치고 필수 검증을 통과시켜라", threadKey: `${CH}:1`, channel: CH as never, channelUserId: "regr",
        notifyDest: { channel: CH as never, target: "t" },
      });
      await onWorkerComplete(jobId, { result: PENDING });
      const raw = sent[0] ?? "";
      const row = getWorkerJobRow(jobId);
      const again = row !== undefined ? renderRedelivery(row) : "";
      const head = (text: string): string => text.slice(0, Math.max(0, text.indexOf(PENDING)));
      const doneOf = (lang: string): string => translate("srv.job.done", { label: "L", result: "R" }, lang);
      const cardOf = (lang: string): string => translate("bg.status.done", undefined, lang);
      // 카드 — 새로고침 복구·실시간이 모두 지나는 진짜 `handleWorkerEvent` 를 미니 DOM 에서 돌려 **화면에 찍힌 글**을 읽는다.
      const dash = bootDashboard({ clock: makeClock(), i18n: i18nForContext, upTo: "tabs.js", allIds: true, fetch: async () => jsonResponse({}, 404) });
      const shown = (status: string, extra: Record<string, unknown> = {}, id = `j-${status}`): { status: string; result: string } => {
        dash.run(`handleWorkerEvent(${JSON.stringify({ jobId: id, threadKey: "dashboard:default", kind: "worker", label: "작업", status, ...extra })}, "10:00")`);
        return dash.run(`({ status: jobCards.get(${JSON.stringify(id)}).statusEl.textContent, result: jobCards.get(${JSON.stringify(id)}).resultEl.textContent })`) as { status: string; result: string };
      };
      const doneCard = shown("done", { result: PENDING });
      const others = (["failed", "cancelled", "interrupted"] as const).map((st) => shown(st, st === "interrupted" ? {} : { error: "boom" }).status === i18nForContext(`bg.status.${st}`));
      // 새로고침·재연결 복구는 서버 스냅샷을 `fromServer: true` 로 같은 처리기에 넣는다(`reconcileBgJobs`) — 그 입력도 따로 본다(독립 변이 18).
      const doneFromServer = shown("done", { result: PENDING, fromServer: true }, "j-done-srv");
      // 에이전트 뷰 — 진짜 `buildAgentCard` 가 만든 카드의 상태 칸에 찍힌 글(독립 변이 17).
      const agentStatus = dash.run(
        `(() => { const c = buildAgentCard("j-done", jobCards.get("j-done"), 0, new Map(), { compact: true }); ` +
          `const st = c.children[0].children.filter((x) => x.className === "agent-card-status"); return st.length === 1 ? st[0].textContent : "★상태 칸 " + st.length + "개"; })()`,
      ) as string;
      return [
        assert(
          "★완료 턴이 실패해 raw 안전망이 나갈 때: 작업자 결과 원문을 싣고, 머리말은 성공 표식 없이 «임무 충족은 확인되지 않았다» 를 밝힌다",
          PENDING.length > 3_000 && sent.length === 1 && raw.endsWith(PENDING) && !SUCCESS_MARK.test(head(raw)) && raw === renderJobNotice({ label: "회귀 잡", status: "done", result: PENDING }),
          raw === "" ? "★통지 없음" : `${raw.slice(0, 160)} … (${String(raw.length)}자, 원문 ${String(PENDING.length)}자)`,
        ),
        assert(
          "★미전달 재전달도 같은 렌더러 — 결과 원문 + 중립 머리말(재전달 머리 줄 뒤)",
          raw !== "" && again.split("\n").slice(1).join("\n") === raw,
          again.slice(0, 240) || "★저장 행 없음",
        ),
        assert(
          "done 통지 문구 고정(ko·en) — 성공 표식 없이 미확인을 밝힌다 · 바꾸려면 이 기대값도 같이(머리 주석)",
          doneOf("ko") === NOTICE_DONE.ko && doneOf("en") === NOTICE_DONE.en && [NOTICE_DONE.ko, NOTICE_DONE.en].every((t) => !SUCCESS_MARK.test(t.slice(0, -1))),
          { ko: doneOf("ko"), en: doneOf("en") },
        ),
        assert(
          "★작업 카드에 실제로 찍히는 done 표기는 작업 전용 문구(«완료» 단정 아님)이고 결과 원문이 통째로 실린다 — 실시간·서버 복구 입력·에이전트 뷰 모두",
          doneCard.status === i18nForContext("bg.status.done") && doneCard.status !== i18nForContext("common.status.done") && !SUCCESS_MARK.test(doneCard.status) &&
            doneCard.result === i18nForContext("bg.result.full", { v: PENDING }) &&
            doneFromServer.status === doneCard.status && doneFromServer.result === doneCard.result && agentStatus === doneCard.status,
          { status: doneCard.status, fromServer: doneFromServer.status, agents: agentStatus, resultChars: doneCard.result.length },
        ),
        assert(
          "카드 done 문구 고정(ko·en) — 바꾸려면 이 기대값도 같이(머리 주석)",
          cardOf("ko") === CARD_DONE.ko && cardOf("en") === CARD_DONE.en,
          { ko: cardOf("ko"), en: cardOf("en") },
        ),
        assert("카드의 실패·취소·결과 미수신 표기는 종전 키 그대로", others.every(Boolean), others),
        assert(
          "실패·취소·재시작 중단 통지는 종전 분기·문구 키 그대로(분기 연결만 본다 — 그 문구 자체는 이 검사의 대상이 아니다)",
          renderJobNotice({ label: "L", status: "failed", error: "boom" }) === translate("srv.job.failed", { label: "L", cause: "boom" }) &&
            renderJobNotice({ label: "L", status: "cancelled" }) === translate("srv.job.cancelled", { label: "L" }) &&
            renderJobNotice({ label: "L", status: "interrupted" }) === translate("srv.job.interruptedByRestart", { label: "L" }) &&
            renderJobNotice({ label: "L", status: "failed", error: "boom", result: "부분" }) ===
              translate("srv.job.failedAfterReport", { label: "L", cause: "boom", resume: "", report: "부분" }),
          renderJobNotice({ label: "L", status: "failed", error: "boom", result: "부분" }).slice(0, 160),
        ),
      ];
    } finally {
      console.warn = orig.warn;
      console.error = orig.error;
      __setMainHandlerForTest(orig.handler);
      unregisterChannelOutbound(CH);
      __resetJobsForTest();
    }
  },
};
