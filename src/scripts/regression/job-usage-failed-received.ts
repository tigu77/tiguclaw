/**
 * 회귀: **실패·취소로 끝난 시도에서 이미 완료된 요청의 보고 사용량이 잡 합계에 한 번 들어간다** (2026-12-22, 로드맵 «실패·취소 사용량» ③ 후속).
 *
 * 잡는 것: 세 어댑터 모두 요청별 사용량을 받으면서도 실패·취소로 던질 때 그 값을 버렸다 — 장부는 시도 수만 세서
 *  확정 수치가 유실됐다(격리 합성, 실제 어댑터 구동: Codex 1,000 · Claude 950 · OpenAI 1,000 토큰이 0 으로).
 *  폴백·성공→실패·진행 중 잡 취소·`/stop` 모두 같은 손실이었다.
 * 보존: 시도 자체는 계속 «미확인»(하한)이다 — 끝나지 않은 요청을 추정하지 않는다. 내부 재시도(전송 재시도·무진전 재개)는
 *  같은 요청을 두 번 세지 않고, 폴백 앞뒤 후보·부모/자식(같은 중단 사유 객체를 공유해도)이 서로의 몫을 가져가지 않는다.
 *  실패 분류·폴백 여부·취소의 `turn_error` 미발행은 그대로.
 * 등급: 동작 — 자식에서 실제 `runOpenAiCodex`(합성 SSE)·`runClaude`(가짜 SDK 스트림)·`runOpenAi`(가짜 Model, 실제 SDK 루프)를
 *  실제 `runRegionA` → 버스 → 잡 장부 → `formatRunInfo` 로 통과시킨다. 모델 호출·네트워크 0.
 */
import path from "node:path";
import { fileURLToPath } from "node:url";
import { takeReceivedUsage, withReceivedUsage } from "../../core/llm-runtime/partial-failure.js";
import { spawnProbe } from "./_probe-helpers.js";
import { assert, type Assertion, type RegressionCheck } from "./_framework.js";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");

type Usage = {
  turns: number; requests: number; inputTokens: number; cachedTokens: number; outputTokens: number;
  unreportedFailedAttempts?: number; unreportedCancelledAttempts?: number; unreportedRequests?: number;
  unreportedCacheTurns?: number; unfinishedAttemptRequests?: number;
};
type Ev = { type: string; entries?: number; input?: number; hasFallback?: unknown; message?: string };
type Sc = { outcomes: string[]; calls: number; usage: Usage | null; info: string; events: Ev[]; leftA?: number };

export const check: RegressionCheck = {
  name: "job-usage-failed-received",
  guards: "실패·취소로 끝난 시도에서 이미 완료된 요청의 보고 사용량을 세 어댑터가 버려 잡 합계에서 확정 수치가 유실되던 것",
  run: async (): Promise<Assertion[]> => {
    const out: Assertion[] = [];
    // 순수: 주인(어댑터 호출)별로 싣고, 꺼내면 지운다 — 같은 중단 사유 객체를 공유하는 두 호출이 서로의 몫을 못 가져간다.
    {
      const shared = new Error("stop");
      const a = {}, b = {}, c = {};
      withReceivedUsage(shared, a, [{ inputTokens: 1, outputTokens: 1 }]);
      withReceivedUsage(shared, b, [{ inputTokens: 2, outputTokens: 2 }]);
      withReceivedUsage(shared, c, []);
      const ta = takeReceivedUsage(shared, a), again = takeReceivedUsage(shared, a), tb = takeReceivedUsage(shared, b), tc = takeReceivedUsage(shared, c);
      out.push(assert("순수: 호출별로 분리 · 한 번만 꺼냄 · 빈 원장을 붙인 호출은 꺼낼 것이 없음",
        ta?.[0]?.inputTokens === 1 && again === undefined && tb?.[0]?.inputTokens === 2 && tc === undefined && takeReceivedUsage("x", a) === undefined, { ta, again, tb, tc }));
    }
    // 순수: run_info «관측 없음» 은 보고된 요청이 없을 때만 — 입력 0·출력 양수 / 명시 0·0 수신분은 하한 줄로, 완전 미보고만 «관측 없음».
    {
      const W = await import("../../core/worker-jobs.js");
      const info = (usage: Record<string, number>): string => W.formatRunInfo({
        jobId: "x", label: "x", status: "failed", threadKey: "worker:x", startedAt: 0,
        run: { usage: { turns: 0, requests: 0, inputTokens: 0, cachedTokens: 0, outputTokens: 0, unreportedTurns: 0, unreportedCacheTurns: 0, unreportedFailedAttempts: 1, ...usage } },
      } as never).split("\n").filter((l) => l.includes("사용량")).join("\n");
      const outOnly = info({ requests: 1, unfinishedAttemptRequests: 1, outputTokens: 30 });
      const zeros = info({ requests: 1, unfinishedAttemptRequests: 1 });
      const none = info({});
      out.push(assert("run_info: 입력 0·출력 30 수신 → 하한 줄(«관측 없음» 아님)",
        !outOnly.includes("관측 없음") && outOnly.includes("하한") && outOnly.includes("입력 0 · 출력 30") && outOnly.includes("완료된 요청 1회 포함"), outOnly));
      out.push(assert("run_info: 명시 0·0 수신 → 하한 줄(«관측 없음» 아님)",
        !zeros.includes("관측 없음") && zeros.includes("입력 0 · 출력 0") && zeros.includes("완료된 요청 1회 포함"), zeros));
      out.push(assert("run_info: 완전 미보고 → «완료 턴 0 — 관측 없음 · 실패 시도 1회의 사용량 미확인»",
        none.includes("완료 턴 0 — 관측 없음 · 실패 시도 1회의 사용량 미확인"), none));
    }
    const r = spawnProbe(REPO, [path.join(REPO, "src/scripts/regression/_job-usage-failed-received-child.ts")],
      { cwd: REPO, env: { ...process.env }, encoding: "utf8", timeout: 150_000 });
    const line = `${r.stdout ?? ""}`.split("\n").reverse().find((l) => l.trim().startsWith("{"));
    const parsed = line === undefined ? undefined : JSON.parse(line) as { scenarios?: Record<string, Sc>; harnessError?: string };
    if (parsed?.scenarios === undefined || parsed.harnessError !== undefined) {
      return [...out, assert("★자식이 끝까지 돌았다(아니면 아래는 미검사다)", false, `${parsed?.harnessError ?? ""} ${`${r.stderr ?? ""}`.slice(-400)}`)];
    }
    const S = parsed.scenarios;
    const u = (k: string): Usage => S[k]?.usage ?? { turns: -1, requests: -1, inputTokens: -1, cachedTokens: -1, outputTokens: -1 };
    const ev = (k: string, t: string): Ev[] => (S[k]?.events ?? []).filter((e) => e.type === `llm.${t}`);
    const got = (...ks: string[]) => Object.fromEntries(ks.map((k) => [k, S[k]]));

    // ── 실패: 수신분 있음 / 없음 (세 어댑터) ──
    // 같은 요청 끊김(openai-cut-after-done)·완료 이벤트 뒤 끊김·보고 실패(codex-*-after-completed-fail)도 같은 규칙 — 그 요청 몫이 정확히 한 번.
    for (const [k, input, output, cached] of [["codex-fail-received", 1000, 50, 400], ["claude-fail-received", 950, 40, 800], ["openai-fail-received", 1000, 50, 400],
      ["codex-cut-after-completed-fail", 1000, 50, 400], ["codex-error-after-completed-fail", 1000, 50, 400], ["openai-cut-after-done", 1000, 50, 400]] as const) {
      const x = u(k);
      out.push(assert(`${k}: 완료 요청 몫(입력 ${input}·출력 ${output}·캐시 ${cached})은 한 번 더하고 시도는 «실패 미확인» 1 — 하한·캐시 비표시`,
        ev(k, "turn_error").length === 1 && ev(k, "turn_error")[0]?.entries === 1 && ev(k, "turn_error")[0]?.input === input && x.inputTokens === input && x.requests === 1 &&
          x.outputTokens === output && x.cachedTokens === cached && (x.unreportedCacheTurns ?? 0) === 0 &&
          x.turns === 0 && x.unreportedFailedAttempts === 1 && S[k]!.info.includes("하한") && S[k]!.info.includes(`입력 ${input}`) &&
          S[k]!.info.includes("완료된 요청 1회 포함") && !S[k]!.info.includes(`캐시 ${cached}`), got(k)));
    }
    {
      const k = "codex-fail-received-nocache", x = u(k);
      out.push(assert(`${k}: 캐시를 보고하지 않은 수신분 — 입력·출력은 더하고 캐시는 더하지 않으며 캐시 미보고 1`,
        x.inputTokens === 600 && x.outputTokens === 20 && x.cachedTokens === 0 && x.unreportedCacheTurns === 1 && x.requests === 1 &&
          x.unreportedFailedAttempts === 1 && S[k]!.info.includes("입력 600 · 출력 20"), got(k)));
    }
    for (const k of ["codex-fail-none", "claude-fail-none", "openai-fail-none"]) {
      out.push(assert(`${k}: 완료 요청이 없으면 아무것도 더하지 않는다(«관측 없음 · 실패 미확인» 그대로)`,
        ev(k, "turn_error").length === 1 && ev(k, "turn_error")[0]?.entries === undefined && u(k).inputTokens === 0 && u(k).requests === 0 &&
          S[k]!.info.includes("완료 턴 0 — 관측 없음 · 실패 시도 1회의 사용량 미확인"), got(k)));
    }
    // ── 성공 → 실패 ──
    out.push(assert("성공→실패: 앞 턴 700 + 실패 시도의 완료 요청 500 = 1,200, 하한",
      u("codex-ok-then-fail").inputTokens === 1200 && u("codex-ok-then-fail").turns === 1 && u("codex-ok-then-fail").requests === 2 &&
        S["codex-ok-then-fail"]!.info.includes("하한"), got("codex-ok-then-fail")));
    // ── 폴백: 실패 후보의 수신분과 다음 후보의 성공분이 각각 한 번 ──
    for (const [k, failIn, okIn] of [["codex-fallback-received", 300, 2000], ["claude-fallback-received", 950, 1100]] as const) {
      const x = u(k);
      out.push(assert(`${k}: 실패 후보 ${failIn} + 성공 후보 ${okIn} 각각 한 번 · 폴백 1 · 실패 미확인 1`,
        ev(k, "turn_error")[0]?.input === failIn && ev(k, "turn_error")[0]?.hasFallback === true && ev(k, "turn_done")[0]?.input === okIn &&
          x.inputTokens === failIn + okIn && x.requests === 2 && x.turns === 1 && x.unreportedFailedAttempts === 1 &&
          S[k]!.outcomes[0]?.startsWith("ok:") === true, got(k)));
    }
    // 빈 답 갈래(Codex «final response text was empty») — 대화 좌표라 장부 대신 퍼사드 이벤트로: 완료 요청 수 × 100 이 실패에, 성공분은 완료에.
    {
      const k = "codex-empty-fallback";
      const err = ev(k, "turn_error")[0];
      const used = 8 - (S[k]?.leftA ?? 8);
      out.push(assert("codex 빈 답 실패: 완료된 요청 전부(각 100)가 turn_error 에, 다음 후보 성공분은 turn_done 에 — 각각 한 번",
        err?.message?.startsWith("codex: the final response text was empty") === true && err.hasFallback === true && used > 0 &&
          err.entries === used && err.input === used * 100 && ev(k, "turn_done")[0]?.input === 2000 && S[k]!.outcomes[0] === "ok:b 답", got(k)));
    }
    // ── 어댑터 내부 재시도: 같은 요청을 두 번 세지 않는다 ──
    for (const k of ["codex-transport-retry", "codex-stall-resume"]) {
      const x = u(k);
      out.push(assert(`${k}: 완료 요청 2건만(1,000+1,100) — 재전송한 요청은 한 번, 못 받은 시도는 «전송 미확인»`,
        ev(k, "turn_error").length === 0 && ev(k, "turn_done")[0]?.entries === 2 && x.inputTokens === 2100 && x.requests === 2 &&
          x.unreportedRequests === 1, got(k)));
    }
    // ── 같은 요청이 완료 이벤트(사용량 보고) 뒤 끊김 → 재전송 성공: 끊긴 요청 몫과 재전송 몫이 각각 한 번, 미확인 전송 0 ──
    for (const k of ["codex-cut-after-completed-retry"]) {
      const x = u(k);
      out.push(assert(`${k}: 완료 요청 2건(1,000+1,100 · 출력 50+60 · 캐시 400+900) 각각 한 번 — 미확인 전송 0`,
        ev(k, "turn_error").length === 0 && ev(k, "turn_done")[0]?.entries === 2 && ev(k, "turn_done")[0]?.input === 2100 &&
          x.inputTokens === 2100 && x.outputTokens === 110 && x.cachedTokens === 1300 && x.requests === 2 && x.turns === 1 &&
          (x.unreportedRequests ?? 0) === 0 && S[k]!.outcomes[0] === "ok:끝", got(k)));
    }
    // ── 같은 끊김 뒤 재전송 성공이 **사용량을 보고하지 않음**: 끊긴 요청 몫(1,000·50·400)은 성공 턴에 남고, 재전송은 «전송 미확인» 1,
    //  끊긴 요청 값을 마지막 호출로 위장하지 않는다(이벤트에 마지막 호출 입력 없음). 종전엔 원장·합계가 통째로 사라져 턴 전체가 미보고였다.
    {
      const k = "codex-cut-after-completed-retry-nousage", x = u(k), d = ev(k, "turn_done")[0] as (Ev & { last?: unknown; spend?: { input?: number; output?: number; requests?: number }; unreported?: unknown }) | undefined;
      out.push(assert(`${k}: 성공 턴 1 · 보고 요청 1(입력 1,000·출력 50) · 미확인 전송 1 · run_info 하한 · 마지막 호출 값 미게시`,
        ev(k, "turn_error").length === 0 && d?.entries === 1 && d.input === 1000 && d.last === undefined && d.unreported === 1 &&
          d.spend?.input === 1000 && d.spend.output === 50 && d.spend.requests === 1 &&
          x.turns === 1 && x.requests === 1 && x.inputTokens === 1000 && x.outputTokens === 50 && x.unreportedRequests === 1 &&
          (x as { unreportedTurns?: number }).unreportedTurns === 0 &&
          S[k]!.info.includes("하한") && S[k]!.info.includes("사용량 미확인 전송 시도 1회") && S[k]!.info.includes("입력 1000 · 출력 50") &&
          S[k]!.outcomes[0] === "ok:끝", got(k)));
    }
    // 같은 모양에서 끊긴 요청이 **입력 0** 을 보고(출력 30 / 명시 0·0) — 보고된 값이므로 턴 비용에 한 번 들어가고 미보고 턴으로 세지 않는다(2026-12-22 usage5).
    //  종전엔 «입력 ≤ 0 = 미보고» 공용 판정이 원장에 있는 그 요청을 버려 턴 하나가 미보고로 세졌다.
    for (const [k, output] of [["codex-cut-zero-input-retry-nousage", 30], ["codex-cut-zeros-retry-nousage", 0]] as const) {
      const x = u(k), d = ev(k, "turn_done")[0] as (Ev & { last?: unknown; spend?: { input?: number; output?: number; requests?: number; cached?: number }; unreported?: unknown }) | undefined;
      out.push(assert(`${k}: 보고된 입력 0·출력 ${output} 이 한 번(요청 1) — 미보고 턴 0 · 미확인 전송 1 · run_info 하한 · 마지막 호출 값 미게시`,
        ev(k, "turn_error").length === 0 && d?.entries === 1 && d.input === 0 && d.last === undefined && d.unreported === 1 &&
          d.spend?.input === 0 && d.spend.output === output && d.spend.requests === 1 && d.spend.cached === undefined &&
          x.turns === 1 && x.requests === 1 && x.inputTokens === 0 && x.outputTokens === output && x.unreportedRequests === 1 &&
          (x as { unreportedTurns?: number }).unreportedTurns === 0 && x.unreportedCacheTurns === 1 &&
          S[k]!.info.includes("하한") && S[k]!.info.includes(`입력 0 · 출력 ${output}`) && !S[k]!.info.includes("모두 미보고") &&
          S[k]!.outcomes[0] === "ok:끝", got(k)));
    }
    // 대조 — 실제로 보고가 없으면(원장 비어 있음: Codex 사용량 없는 완료 · OpenAI SDK 의 0·0 자리값) 계속 미보고 턴이고 아무것도 더하지 않는다.
    for (const k of ["codex-ok-nousage", "openai-ok-nousage", "openai-ok-placeholder-entry"]) {
      const x = u(k), d = ev(k, "turn_done")[0] as (Ev & { spend?: unknown }) | undefined;
      out.push(assert(`${k}: 보고 없는 성공 — spend 없음 · 미보고 턴 1 · 합계 0 · «모두 미보고»`,
        d !== undefined && d.spend === undefined && d.entries === undefined &&
          x.turns === 1 && x.requests === 0 && x.inputTokens === 0 && x.outputTokens === 0 &&
          (x as { unreportedTurns?: number }).unreportedTurns === 1 && S[k]!.info.includes("모두 미보고") && S[k]!.outcomes[0] === "ok:끝", got(k)));
    }
    // OpenAI 명시 0·0 — 보고 근거(캐시 0 상세)가 있는 0·0 은 보고된 요청이다: 단독 성공·혼합·실패 경로 모두 원장에 한 번(2026-12-22 usage5 r5).
    {
      type D = Ev & { spend?: { input?: number; output?: number; requests?: number; cached?: number }; unreported?: unknown };
      const k1 = "openai-ok-zero-reported", x1 = u(k1), d1 = ev(k1, "turn_done")[0] as D | undefined;
      out.push(assert(`${k1}: 명시 0·0 단독 성공 — 원장 1 · spend {0,0,캐시 0,요청 1} · 미보고 턴 0 · 미확인 전송 없음`,
        d1?.entries === 1 && d1.input === 0 && d1.unreported === undefined &&
          d1.spend?.input === 0 && d1.spend.output === 0 && d1.spend.cached === 0 && d1.spend.requests === 1 &&
          x1.turns === 1 && x1.requests === 1 && x1.inputTokens === 0 && (x1 as { unreportedTurns?: number }).unreportedTurns === 0 &&
          (x1.unreportedRequests ?? 0) === 0 && !S[k1]!.info.includes("모두 미보고") && S[k1]!.outcomes[0] === "ok:끝", got(k1)));
      const k3 = "openai-fail-zero-reported", x3 = u(k3), e3 = ev(k3, "turn_error")[0];
      out.push(assert(`${k3}: 명시 0·0 완료 뒤 실패 — 그 요청(입력 0)이 수신 원장에 한 번 · 시도는 «실패 미확인» 1`,
        ev(k3, "turn_error").length === 1 && e3?.entries === 1 && e3.input === 0 &&
          x3.turns === 0 && x3.requests === 1 && x3.inputTokens === 0 && x3.unreportedFailedAttempts === 1 &&
          S[k3]!.info.includes("완료된 요청 1회 포함") && S[k3]!.outcomes[0] === "threw:ModelBehaviorError", got(k3)));
    }
    // 자리값 대조 — 마지막 호출 입력이 자리값 0(출력만 실린 message_delta)이어도 요청 원장의 보고값(950)으로 한 번 센다(자리값 0 을 보고로 쓰지 않는다).
    {
      const k = "claude-ok-placeholder-last", x = u(k), d = ev(k, "turn_done")[0] as (Ev & { spend?: { input?: number; output?: number; requests?: number; cached?: number } }) | undefined;
      out.push(assert(`${k}: 마지막 호출 입력 자리값 0 → 원장 보고값 입력 950·출력 40·캐시 800·요청 1 — 미보고 턴 0`,
        d?.entries === 1 && d.input === 950 && d.spend?.input === 950 && d.spend.output === 40 && d.spend.cached === 800 && d.spend.requests === 1 &&
          x.turns === 1 && x.requests === 1 && x.inputTokens === 950 && x.outputTokens === 40 && x.cachedTokens === 800 &&
          (x as { unreportedTurns?: number }).unreportedTurns === 0 && S[k]!.outcomes[0] === "ok:끝", got(k)));
    }
    // ── 진행 중 취소(잡 취소·/stop): 수신분 있음 / 없음 ──
    for (const [k, input, output, cached] of [["codex-cancel-received", 1000, 50, 400], ["codex-stop-received", 1000, 50, 400], ["claude-cancel-received", 950, 40, 800], ["claude-cancel-silent", 950, 40, 800]] as const) {
      const x = u(k);
      out.push(assert(`${k}: 취소 전 완료 요청 ${input}(출력 ${output}·캐시 ${cached})은 더하고 시도는 «중지 미확인» — turn_error·실패 0`,
        ev(k, "turn_error").length === 0 && ev(k, "turn_cancelled").length === 1 && ev(k, "turn_cancelled")[0]?.input === input &&
          x.inputTokens === input && x.outputTokens === output && x.cachedTokens === cached &&
          x.unreportedCancelledAttempts === 1 && (x.unreportedFailedAttempts ?? 0) === 0 &&
          S[k]!.info.includes("하한") && S[k]!.info.includes("중지된 시도 1회"), got(k)));
    }
    out.push(assert("codex-cancel-none: 완료 요청 없이 취소 — 더하지 않음(«관측 없음 · 중지 미확인»)",
      ev("codex-cancel-none", "turn_cancelled")[0]?.entries === undefined && u("codex-cancel-none").inputTokens === 0 &&
        S["codex-cancel-none"]!.info.includes("관측 없음 · 중지된 시도 1회의 사용량 미확인"), got("codex-cancel-none")));
    // ── 부모/자식이 같은 중단 사유 객체로 동시에 끝남: 각자 자기 몫만 ──
    out.push(assert("부모(Claude 950)·자식(Codex 1,000)이 같은 중단 사유로 끝나도 서로의 몫을 가져가지 않는다",
      u("shared-stop-parent").inputTokens === 950 && u("shared-stop-child").inputTokens === 1000 &&
        ev("shared-stop-parent", "turn_cancelled").length === 1 && ev("shared-stop-child", "turn_cancelled").length === 1,
      got("shared-stop-parent", "shared-stop-child")));
    // ── 기존 분류 보존: 실패 이름·취소 이름 그대로 ──
    out.push(assert("보존: 던져진 오류 분류(실패 Error/ModelBehaviorError/TypeError · 취소 WorkerCancelled/UserCancelled)",
      S["codex-fail-received"]!.outcomes[0] === "threw:Error" && S["claude-fail-received"]!.outcomes[0] === "threw:Error" &&
        S["openai-fail-received"]!.outcomes[0] === "threw:ModelBehaviorError" && S["openai-fail-none"]!.outcomes[0] === "threw:TypeError" &&
        S["codex-cancel-received"]!.outcomes[0] === "threw:WorkerCancelledError" && S["codex-stop-received"]!.outcomes[0] === "threw:UserCancelledError" &&
        S["shared-stop-parent"]!.outcomes[0] === "threw:UserCancelledError" && S["shared-stop-child"]!.outcomes[0] === "threw:UserCancelledError",
      Object.fromEntries(Object.entries(S).map(([k, v]) => [k, v.outcomes]))));
    return out;
  },
};
