/**
 * 회귀: **`read_worker_result(job_id, run_info)` 의 실행 요약은 관측한 것만 말한다** (2026-12-19 #46 둘째 항목).
 *
 * 잡는 것: 2026-12-18 합성 사전 검증(`_workspace/_scratch/r93-784df/result.log`) — 마지막 턴 시작의 요청 모델(`effort.model`=m2)과
 *  마지막 성공 모델(m3)이 갈린다. 그 하나로 전체 실행·폴백을 추정하거나, 미보고를 0 으로·미보고 섞인 합계를 완전한 값으로·캐시 미보고를
 *  적중률로 내면 거짓 보고가 된다. 요약에 원오류·본문이 새거나, 다른 대화에 요약이 나가거나, 기존 원문·페이지·목록이 바뀌어도 안 된다.
 * 등급: **동작 검사** — 실제 이벤트 버스 → 잡 기록 → 제품 핸들러(`read_worker_result`) 응답. 저장 행은 메모리를 비운 뒤 같은 핸들러로. 모델 호출 0.
 */
import { assert, assertIsolated, type Assertion, type RegressionCheck } from "./_framework.js";

interface ToolReg {
  handler: (args: unknown, extra: unknown) => Promise<{ content: Array<{ type: string; text?: string }>; isError?: boolean }>;
}
const textOf = (r: { content: Array<{ type: string; text?: string }> }): string =>
  r.content.filter((c) => c.type === "text").map((c) => c.text ?? "").join("\n");
/** 응답에서 실행 정보 블록만 — 머리 «실행 정보(» 부터 다음 빈 줄 경계(`\n` 뒤 `·` 아닌 줄) 전까지. */
const runBlock = (t: string): string => {
  const i = t.indexOf("실행 정보(");
  if (i < 0) return "";
  const lines = t.slice(i).split("\n");
  const kept = [lines[0]!];
  for (const l of lines.slice(1)) {
    if (!l.startsWith("· ")) break;
    kept.push(l);
  }
  return kept.join("\n");
};

/** 실행 정보를 켠 응답이 켜지 않은 응답에 **덧붙인 구간 전체** — 공통 앞·뒤를 걷어낸 가운데(요약 형식으로 범위를 먼저 자르지 않는다). */
const inserted = (plain: string, withInfo: string): string => {
  let i = 0;
  while (i < plain.length && plain[i] === withInfo[i]) i++;
  let j = 0;
  while (j < plain.length - i && plain[plain.length - 1 - j] === withInfo[withInfo.length - 1 - j]) j++;
  return withInfo.slice(i, withInfo.length - j);
};
/** 덧붙은 구간이 정확히 블록 하나(+ 줄바꿈 하나)인가 — 줄바꿈이 공통 앞·뒤 어느 쪽에 붙을지는 문맥에 달려 둘 다 받는다. */
const isOnlyBlock = (ins: string, block: string): boolean => block !== "" && (ins === `\n${block}` || ins === `${block}\n`);

export const check: RegressionCheck = {
  name: "worker-result-run-info",
  guards:
    "단건 실행 요약이 요청 모델과 관측 모델을 섞거나 마지막 모델로 폴백을 추정하고, 미보고를 0·완전한 합계·적중률로 내며, 원오류·본문을 싣거나 다른 대화에 나가던 것(2026-12-18 합성 사전 검증)",
  run: async (): Promise<Assertion[]> => {
    assertIsolated();
    const out: Assertion[] = [];
    const { getEventBus, initEventBus } = await import("../../core/eventbus.js");
    try { getEventBus(); } catch { initEventBus(); }
    const bus = getEventBus();
    const wj = await import("../../core/worker-jobs.js");
    const { createSpawnAgentMcpServer } = await import("../../core/llm-runtime/capabilities/agent-registry.js");
    wj.__resetJobsForTest();

    const A = "dashboard:run-info-A";
    const B = "dashboard:run-info-B";
    const mk = (label: string, kind: "worker" | "agent" = "agent", tier: string | null = "tierX"): string =>
      wj.registerJob({ kind, threadKey: A, label, task: "fixture", channel: "http-bridge", channelUserId: "u", ...(tier !== null ? { modelTier: tier } : {}) } as never);
    const emit = (id: string, type: string, payload: Record<string, unknown> = {}): void =>
      bus.publish({ ts: Date.now(), type: `llm.${type}`, payload: { threadKey: `agent:${id}`, adapter: "synthetic", ...payload } });
    const tool = (tk: string): ToolReg => {
      const t = (createSpawnAgentMcpServer({ text: "x", threadKey: tk, channel: "http-bridge" } as never) as unknown as {
        instance: { _registeredTools: Record<string, ToolReg> };
      }).instance._registeredTools["read_worker_result"];
      if (t === undefined) throw new Error("read_worker_result 핸들러 없음");
      return t;
    };
    const read = async (tk: string, args: Record<string, unknown>): Promise<string> => textOf(await tool(tk).handler(args, {}));

    // ① 사전 검증 재현 사례 — 폴백(m1 실패 → m2) · 요청 m2 / 완료 m2·m3 · 마지막 완료 턴 모델 미보고 · 미보고 요청·턴·실패 시도·캐시
    const mixed = mk("mixed");
    emit(mixed, "turn_meta", { model: "m1" });
    emit(mixed, "turn_error", { model: "m1", errorKind: "timeout", hasFallback: true, message: "SECRET_ATTEMPT_ERR" });
    emit(mixed, "turn_meta", { model: "m2", reasoning: "low" });
    emit(mixed, "turn_done", { model: "m2", reasoning: "low", spend: { requests: 2, input: 100, cached: 40, output: 8 } });
    emit(mixed, "turn_done", { model: "m3", spend: { requests: 1, input: 20, output: 3 }, unreportedRequests: 1 });
    emit(mixed, "turn_done", {});
    bus.publish({ ts: Date.now(), type: "llm.auxiliary_usage", payload: { threadKey: `agent:${mixed}`, purpose: "summary", executionId: "s1", ok: true, inputTokens: 5, outputTokens: 1 } });
    bus.publish({ ts: Date.now(), type: "llm.auxiliary_usage", payload: { threadKey: `agent:${mixed}`, purpose: "summary", executionId: "s1", ok: true, inputTokens: 5, outputTokens: 1 } }); // 같은 실행 중복
    const body = "B".repeat(7999) + "🙂BODY_END";
    wj.markDone(mixed, body);
    const plain = await read(A, { job_id: mixed });
    const withInfo = await read(A, { job_id: mixed, run_info: true });
    const rb = runBlock(withInfo);
    out.push(assert("기본(run_info 없음) 응답엔 실행 정보가 없다 — 기존 응답 그대로", !plain.includes("실행 정보("), plain.slice(0, 200)));
    out.push(
      assert(
        "run_info 를 줘도 본문 구간(── 뒤)과 다음 offset 안내는 그대로",
        plain.split("\n──\n")[1] === withInfo.split("\n──\n")[1] && /", (\d+)\)/.exec(plain)?.[1] === /", (\d+)\)/.exec(withInfo)?.[1],
        `${plain.length}/${withInfo.length}`,
      ),
    );
    const offset = Number(/", (\d+)\)/.exec(withInfo)?.[1]);
    const tail = await read(A, { job_id: mixed, offset, run_info: true });
    out.push(assert("다음 구간과 합치면 원문 전체(이모지 경계 포함)", withInfo.split("\n──\n")[1]! + tail.split("\n──\n")[1]! === body, `offset=${offset}`));
    out.push(
      assert(
        "요청 프로필·마지막 턴에 건 모델(강도)·완료 턴 보고 모델을 **따로** 말한다 — 마지막 완료 턴이 모델을 안 보고했으면 «모델 미보고»",
        rb.includes("요청 프로필: tierX") && rb.includes("마지막 턴에 건 모델: m2(강도 low)") &&
          rb.includes("완료 턴 기록의 모델: m2, m3") && rb.includes("마지막 완료 턴: 모델 미보고") && rb.includes("모델 미보고 완료 턴 1회"),
        rb,
      ),
    );
    out.push(assert("폴백은 실패 뒤 같은 풀 안 다음 후보 시도 기록으로 «발생 — 최소 1회»", rb.includes("폴백: 발생 — 실패 뒤 다음 후보 시도 최소 1회"), rb));
    out.push(
      assert(
        "미보고가 섞인 합계는 «하한» 과 빠진 몫(턴·전송 시도·실패 시도) — 캐시는 합계·적중률을 내지 않는다",
        rb.includes("하한 — 미포함: 사용량 미보고 턴 1회 · 사용량 미확인 전송 시도 1회 · 사용량 미확인 실패 시도 1회") &&
          rb.includes("턴 3회 · API 호출 3회 · 입력 120 · 출력 11 토큰") && rb.includes("캐시: 미보고가 있어") && !rb.includes("%") && !/캐시 \d/.test(rb),
        rb,
      ),
    );
    out.push(
      assert(
        "별도 요약 실행은 본 작업 합계와 따로, 같은 실행 중복은 한 번",
        rb.includes("별도 요약 실행 1회(본 작업 합계와 별도): 입력 5 · 출력 1 토큰"),
        rb,
      ),
    );
    {
      const ins = inserted(plain, withInfo);
      out.push(
        assert(
          "덧붙은 구간 전체가 실행 정보 블록뿐이고 원오류·본문이 없다",
          isOnlyBlock(ins, rb) && !ins.includes("SECRET_ATTEMPT_ERR") && !ins.includes("BBBB") && !ins.includes("BODY_END"),
          JSON.stringify(ins.slice(0, 120)),
        ),
      );
    }

    // ② 완전 보고 — 캐시 0 은 관측된 0 · 폴백 미발생 · 하한 표시 없음 · 요청 m2 와 마지막 완료 m3 가 갈림
    const clean = mk("clean", "worker", null);
    emit(clean, "turn_meta", { model: "m2" });
    emit(clean, "turn_done", { model: "m3", spend: { requests: 1, input: 50, cached: 0, output: 5 } });
    wj.markDone(clean, "CLEAN_BODY");
    const rc = runBlock(await read(A, { job_id: clean, run_info: true }));
    out.push(
      assert(
        "완전 보고 — 캐시 0 토큰 · 폴백 미발생 · 하한 없음 · 프로필 기록 없음 · 요청 m2 / 마지막 완료 m3",
        rc.includes("캐시 0 토큰") && rc.includes("폴백: 미발생 — 관측된 실패 시도 0") && !rc.includes("하한") &&
          rc.includes("요청 프로필: 기록 없음") && rc.includes("마지막 턴에 건 모델: m2\n") && rc.includes("마지막 완료 턴: m3"),
        rc,
      ),
    );

    // ②b 캐시는 다 보고됐어도 실패 시도의 사용량이 빠졌으면 합계는 하한 — 캐시 합계도 내지 않는다
    const gapOnly = mk("gap-only");
    emit(gapOnly, "turn_error", { model: "m7", errorKind: "error", hasFallback: true });
    emit(gapOnly, "turn_done", { model: "m8", spend: { requests: 1, input: 30, cached: 10, output: 2 } });
    wj.markDone(gapOnly, "G");
    const rg = runBlock(await read(A, { job_id: gapOnly, run_info: true }));
    out.push(
      assert(
        "캐시 보고는 완전해도 실패 시도 사용량이 빠지면 하한 · 캐시 합계를 내지 않는다",
        rg.includes("하한 — 미포함: 사용량 미확인 실패 시도 1회") && rg.includes("캐시: 미보고가 있어") && !rg.includes("캐시 10") && rg.includes("폴백: 발생 —"),
        rg,
      ),
    );

    // ②c 캐시만 미보고 — 다른 누락이 없어도 캐시 합계·적중률을 내지 않고, 합계는 하한이 아니다
    const cacheOnly = mk("cache-only");
    emit(cacheOnly, "turn_done", { model: "m9", spend: { requests: 1, input: 40, output: 4 } });
    wj.markDone(cacheOnly, "C");
    const rco = runBlock(await read(A, { job_id: cacheOnly, run_info: true }));
    out.push(
      assert(
        "캐시만 미보고 — 캐시 합계 없음 · 하한 아님",
        rco.includes("입력 40 · 출력 4 토큰 · 캐시: 미보고가 있어") && !rco.includes("하한") && !/캐시 \d/.test(rco),
        rco,
      ),
    );

    // ②d 같은 풀 안 전환 기록 없이(hasFallback=false) 실패한 뒤 다른 모델로 완료 — 프로필 간 전환일 수 있다: «미발생» 으로 단정하지 않는다
    const interPool = mk("inter-pool");
    emit(interPool, "turn_meta", { model: "m10" });
    emit(interPool, "turn_error", { model: "m10", errorKind: "model_rejected", hasFallback: false });
    emit(interPool, "turn_done", { model: "m11", spend: { requests: 1, input: 30, cached: 0, output: 2 } });
    wj.markDone(interPool, "I");
    const rip = runBlock(await read(A, { job_id: interPool, run_info: true }));
    out.push(
      assert(
        "풀 안 전환 기록 없는 실패 뒤 완료 — 폴백 «미확인»(프로필 간 전환 미기록), «미발생» 아님",
        rip.includes("폴백: 미확인 — 실패 시도 1회 뒤") && !rip.includes("미발생") && rip.includes("마지막 완료 턴: m11"),
        rip,
      ),
    );

    // ②e 캐시는 완료 턴마다 보고됐어도 사용량 미확인 전송 시도가 있으면 합계는 하한 — 캐시 합계를 내지 않는다
    const reqGap = mk("request-gap");
    emit(reqGap, "turn_done", { model: "m12", spend: { requests: 1, input: 30, cached: 5, output: 1 }, unreportedRequests: 1 });
    wj.markDone(reqGap, "R");
    const rrg = runBlock(await read(A, { job_id: reqGap, run_info: true }));
    out.push(
      assert(
        "전송 시도 사용량만 빠져도 하한 · 캐시 합계를 내지 않는다",
        rrg.includes("하한 — 미포함: 사용량 미확인 전송 시도 1회") && rrg.includes("캐시: 미보고가 있어") && !/캐시 \d/.test(rrg),
        rrg,
      ),
    );

    // ②f 같은 풀 안 다음 후보 시도가 두 번이면 «최소 2회» — 횟수를 1로 뭉개지 않는다
    const twoFb = mk("two-fallbacks");
    emit(twoFb, "turn_error", { model: "m13", errorKind: "error", hasFallback: true });
    emit(twoFb, "turn_error", { model: "m14", errorKind: "error", hasFallback: true });
    emit(twoFb, "turn_done", { model: "m15", spend: { requests: 1, input: 9, cached: 0, output: 1 } });
    wj.markDone(twoFb, "T");
    const r2f = runBlock(await read(A, { job_id: twoFb, run_info: true }));
    out.push(assert("풀 안 다음 후보 시도 2회 → «최소 2회»", r2f.includes("폴백: 발생 — 실패 뒤 다음 후보 시도 최소 2회"), r2f));

    // ③ 전부 미보고 — 0 으로 쓰지 않는다
    //  전송 시도 미확인 계수는 1회·2회 모두 관측대로(경계 1 과 복수 횟수를 함께 본다).
    for (const n of [1, 2]) {
      const unrep = mk(`unreported-${n}`);
      emit(unrep, "turn_done", { model: "m4" });
      emit(unrep, "turn_done", { model: "m4", unreportedRequests: n });
      wj.markDone(unrep, "U");
      const ru = runBlock(await read(A, { job_id: unrep, run_info: true }));
      out.push(
        assert(
          `턴 전부 미보고(전송 시도 미확인 ${n}회) — «모두 미보고 · 토큰 합계 없음», 입력 0 으로 쓰지 않는다`,
          ru.includes("완료 턴 2회 모두 미보고") && ru.includes(`전송 시도 ${n}회의 사용량 미확인`) && !ru.includes("입력 0"),
          ru,
        ),
      );
    }

    // ④ 턴 0 — 실패 시도만 · 폴백 없는 실패 / 실패 분류만(원오류 없음) / 진행 중 / 중지
    const failed = mk("failed");
    emit(failed, "turn_error", { model: "m5", errorKind: "timeout", hasFallback: false });
    wj.markFailed(failed, "ERR_RAW_MARK timed out", "TurnTimeoutError");
    const rfResp = await read(A, { job_id: failed, run_info: true });
    const rf = runBlock(rfResp);
    out.push(
      assert(
        "실패 — 종료는 분류(timeout)만, 원오류는 요약에 없다 · 완료 턴 없음 · 실패 시도 1회는 폴백 아님 · 사용량 관측 없음",
        rf.includes("실패 · 오류 유형 timeout") && !rf.includes("ERR_RAW_MARK") && rf.includes("완료 턴 기록의 모델: 완료 턴 없음") &&
          rf.includes("폴백: 미확인 — 실패 시도 1회") && rf.includes("완료 턴 0 — 관측 없음 · 실패 시도 1회의 사용량 미확인"),
        rf,
      ),
    );
    out.push(assert("실패 단건의 기존 원오류 안내(소유 대화)는 그대로", rfResp.includes("ERR_RAW_MARK"), rfResp.slice(0, 200)));
    {
      const ins = inserted(await read(A, { job_id: failed }), rfResp);
      out.push(assert("실패 — 덧붙은 구간 전체가 실행 정보 블록뿐이고 원오류가 없다", isOnlyBlock(ins, rf) && !ins.includes("ERR_RAW_MARK"), JSON.stringify(ins.slice(0, 120))));
    }
    const running = mk("running");
    emit(running, "turn_meta", { model: "m6" });
    const rr = runBlock(await read(A, { job_id: running, run_info: true }));
    out.push(
      assert(
        "진행 중(턴 시작만) — «지금까지의 관측» · 폴백은 관측 없음이라 «미확인»",
        rr.includes("아직 진행 중") && rr.includes("마지막 턴에 건 모델: m6") && rr.includes("폴백: 미확인 — 관측된 완료 턴·실패 시도 없음"),
        rr,
      ),
    );
    wj.markCancelled(running, "stop");
    const rx = runBlock(await read(A, { job_id: running, run_info: true }));
    out.push(assert("중지 — 종료 «중지»", rx.includes("종료: 중지"), rx));
    const interrupted = wj.formatRunInfo({ jobId: "x", label: "x", kind: "worker", status: "interrupted", threadKey: A, startedAt: 0, fromStore: true });
    out.push(assert("재시작 중단(저장 행) — 종료 유형과 «미확인»", interrupted.includes("데몬 재시작으로 추적 중단 · 실행 결과 불명") && interrupted.includes("미확인"), interrupted));

    // ⑤ 다른 대화 — run_info 를 줘도 «없는 id» 와 같은 응답 / 목록은 run_info 와 무관
    const norm = (r: unknown, id: string): string => JSON.stringify(r).split(id).join("<ID>");
    const foreign = await tool(B).handler({ job_id: mixed, run_info: true }, {});
    const missing = await tool(B).handler({ job_id: "no-such-run-info", run_info: true }, {});
    out.push(
      assert(
        "다른 대화 단건(run_info) = 없는 id 와 같은 응답",
        norm(foreign, mixed) === norm(missing, "no-such-run-info") && foreign.isError === true,
        textOf(foreign).slice(0, 160),
      ),
    );
    out.push(assert("목록은 run_info 와 무관하게 같다", (await read(A, {})) === (await read(A, { run_info: true })), "list"));

    // ⑤b 교차 조건 — 상태(완료·실패·진행 중·보고받은 작업) × 인자(run_info·offset 0/양수/범위 초과) × 남의 대화(다른 키·소유 키의 접두어·보고 세션 키의 접두어).
    //  보고받은 세션 키는 **정확히 같을 때만** 연다(접두어는 남이다).
    const S = "dashboard:run-info-report-S1";
    const reported = mk("reported");
    wj.markDone(reported, "REPORTED_BODY");
    const { noticeBeginSending } = await import("../../store/worker-jobs.js");
    noticeBeginSending(reported, S, Date.now());
    const live = mk("live");
    const ARGS: Array<Record<string, unknown>> = [{}, { run_info: true }, { offset: 0, run_info: true }, { offset: 5 }, { offset: 5, run_info: true }, { offset: 8000, run_info: true }, { offset: 999_999, run_info: true }];
    const strangers = [B, "dashboard:run-info-", "dashboard:run-info-report-S", ""];
    const foreignMatrix = async (ids: string[]): Promise<string[]> => {
      const bad: string[] = [];
      for (const from of strangers) for (const id of ids) for (const a of ARGS) {
        const got = await tool(from).handler({ job_id: id, ...a }, {});
        const miss = await tool(from).handler({ job_id: "no-such-run-info", ...a }, {});
        if (norm(got, id) !== norm(miss, "no-such-run-info")) bad.push(`${from || "(빈 키)"}→${id.slice(0, 8)} ${JSON.stringify(a)}`);
      }
      return bad;
    };
    const memBad = await foreignMatrix([mixed, failed, reported, live]);
    out.push(assert("메모리 — 남의 대화는 상태·인자 조합 어디서도 «없는 id» 와 같은 응답", memBad.length === 0, memBad.slice(0, 6).join(" | ") || "0"));
    const ownReport = await read(S, { job_id: reported, run_info: true });
    out.push(assert("메모리 — 보고받은 세션(정확히 같은 키)은 원문과 실행 정보를 읽는다", ownReport.includes("REPORTED_BODY") && ownReport.includes("실행 정보("), ownReport.slice(0, 160)));

    // ⑥ 저장 행(재시작·정리 뒤) — 모델·폴백·사용량은 «미확인», 종료 유형은 저장 행에서
    wj.__resetJobsForTest();
    const sMixed = runBlock(await read(A, { job_id: mixed, run_info: true }));
    const sFailed = runBlock(await read(A, { job_id: failed, run_info: true }));
    out.push(
      assert(
        "저장 행 — 모델·폴백·사용량 «미확인», 0·추정 없음 · 실패 분류는 저장 행으로",
        wj.getJobForRead(mixed)?.fromStore === true && sMixed.includes("종료: 완료") && sMixed.includes("모델·폴백·사용량: 미확인") &&
          !/입력 \d|폴백: (발생|미발생)|m2|m3/.test(sMixed) && sFailed.includes("오류 유형 timeout") && !sFailed.includes("ERR_RAW_MARK"),
        `${sMixed}\n${sFailed}`,
      ),
    );
    const sForeign = await tool(B).handler({ job_id: mixed, run_info: true }, {});
    const sMissing = await tool(B).handler({ job_id: "no-such-run-info", run_info: true }, {});
    out.push(assert("저장 행 — 다른 대화 단건(run_info) = 없는 id 와 같은 응답", norm(sForeign, mixed) === norm(sMissing, "no-such-run-info"), textOf(sForeign).slice(0, 160)));
    // `live` 는 끝내지 않은 채 메모리를 비웠다 — 저장 행이 «진행 중» 인 상태(재시작 직후와 같은 모양)로 행렬에 든다.
    const liveRow = wj.getJobForRead(live);
    const storeBad = await foreignMatrix([mixed, failed, reported, live]);
    out.push(
      assert(
        "저장 행(진행 중 행 포함) — 남의 대화는 상태·인자 조합 어디서도 «없는 id» 와 같은 응답",
        liveRow?.fromStore === true && liveRow.status === "running" && storeBad.length === 0,
        `${liveRow?.fromStore}/${liveRow?.status} ${storeBad.slice(0, 6).join(" | ") || "0"}`,
      ),
    );
    // 검사가 남긴 «진행 중» 저장 행을 닫는다 — 같은 격리 저장소를 쓰는 뒤 검사의 부팅 복구·목록에 끼지 않게.
    (await import("../../store/worker-jobs.js")).updateWorkerJobStatus(live, "cancelled", Date.now());
    const sOwnReport = await read(S, { job_id: reported, run_info: true });
    out.push(
      assert(
        "저장 행 — 보고받은 세션은 원문을 읽고 실행 정보는 «미확인»",
        wj.getJobForRead(reported)?.fromStore === true && sOwnReport.includes("REPORTED_BODY") && sOwnReport.includes("모델·폴백·사용량: 미확인"),
        sOwnReport.slice(0, 160),
      ),
    );
    return out;
  },
};
