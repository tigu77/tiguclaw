/**
 * **매니저·셸 라우트** — 잡 목록과 **중단**.
 *
 * ★`/cancel-queued`·`/cancel-worker`·`/kill-shell` 은 **돌고 있는 것을 죽인다.** 한자리에
 *  모아두면 "취소가 메인 비서에게 닿는가" 같은 계약을 한 파일에서 볼 수 있다
 *  (회귀 `cancel-reaches-main` 이 지키는 축).
 *
 * ★용어: 화면·모델 대면은 **매니저**, 식별자·DB·이벤트는 `worker` 그대로다
 *  ([[project_manager_agent_naming]]).
 */
import { killShellById, listShells, tailShell } from "../../src/core/llm-runtime/capabilities/file-ops-mcp.js";
import { writeJson } from "../../src/core/net/write-json.js";
import { RUNNING_WORK, stampFor } from "../../src/core/resource-revision.js";
import { GAUGE_EPOCH, lateGauges, readGauge } from "../../src/core/context-gauge.js";
import { cancelJob, cancelQueuedTurn, getJobActivity, getJobForRead, jobGaugeKey, listJobs, resolveOwnerThreadKey } from "../../src/core/worker-jobs.js";
import { NOTICE_MAX_ATTEMPTS, safeNoticeRecoverability } from "../../src/core/job-report-delivery.js";
import { deleteSchedule, getSchedule, isTimer, listSchedules, waitStarted } from "../../src/store/schedules.js";
import { scheduleTiming } from "../../src/core/schedule-timing.js";
import { scheduleRepeat } from "../../src/core/schedule-repeat.js";
import { readJsonBody, bodyErrorStatus } from "./http-body.js";
import { jobActivities } from "./history-activities.js";
import type { RouteCtx } from "./route-ctx.js";

/**
 * `/worker-jobs?jobId=<id>` — **단건**. 끝난 잡도 준다(목록과 다르다).
 *
 * ★목록(`runningOnly: true`)을 못 바꾼다 — 화면이 *"서버 목록에 없는 running 카드 = 이미
 *  끝난 잡"* 으로 판정하는 근거가 그 필터다. 여기에 끝난 것을 섞으면 그 판정이 무너진다.
 * ★그래서 **단건 갈래를 따로 낸다.** 카드를 펼칠 때 지시문 원문을 받아 가는 자리이고,
 *  끝난 잡이야말로 그 값이 필요한 쪽이다 — 카드는 끝난 뒤에도 드로어에 남아 있고
 *  사람이 읽는 시점은 대개 «끝난 뒤» 다(v0.48.0 적대 검토 P-4: 데몬은 원문을 갖고 있는데
 *  «사라졌습니다» 를 말하고 있었다).
 * 단건은 펼침 지시문과 재접속 상태 복구에 필요한 필드만 반환한다.
 */
const handleWorkerJobOne = (ctx: RouteCtx, jobId: string): void => {
  // ★단건 조회(`getJobForRead` — PK)다 — 목록을 훑지 않는다 (2026-09-04 2R P-3). 첫 판은 `listJobs({limit:500})`
  //  에서 찾았는데, 그건 **임계값만 500으로 옮겨 같은 거짓말을 부활**시킨 것이었다:
  //  잡이 500건을 넘으면 데몬이 원문을 갖고 있는데 라우트가 «없다» 고 답한다(실측 601건에서
  //  재현). `jobs` 맵엔 캡이 없어 오래 도는 인스턴스가 결국 도달한다.
  //  ★고칠 때 물었어야 할 것: *"이 판정의 정확한 값이 이미 있나?"* — 있었다.
  // ★메모리에 없으면 저장 행(재시작·정리 뒤 — 2026-10-31 완료 보고 복구 §4-3). 진행 중 판정은 여전히 목록(메모리)이 한다.
  const j = getJobForRead(jobId);
  // 전달 상태 — `recover` 는 선점과 **같은 판정**(`noticeRecoverability`)이다. 화면은 문구만 고르고 소유 세션을 다시 추론하지 않는다.
  // `steps=1` — 카드를 펼칠 때만(지시문·사용량만 묻는 조회에 단계까지 싣지 않는다).
  const steps = ctx.url.searchParams.get("steps") === "1" ? jobActivities(jobId, j?.startedAt) : {};
  const n = j?.notice;
  const row = n === undefined ? undefined : { noticeState: n.state, noticeSession: n.session, noticeAttempts: n.attempts };
  writeJson(ctx.res, 200, j === undefined ? { jobId, ...steps } : {
    ...steps,
    jobId, task: j.task, status: j.status, startedAt: j.startedAt, finishedAt: j.finishedAt,
    ownerThreadKey: resolveOwnerThreadKey(j.threadKey),
    result: j.result, error: j.error,
    ...(j.resultCapped !== undefined ? { resultCapped: j.resultCapped } : {}),
    ...(j.errorCapped !== undefined ? { errorCapped: j.errorCapped } : {}),
    ...(j.bodyPredates === true ? { bodyPredates: true } : {}),
    ...(j.effort !== undefined ? { effort: j.effort } : {}),
    // 토큰 합계 — `run_info` 와 같은 값(`getJobForRead().run.usage`). 끝난 잡은 목록에 없어, 종료 뒤 늦게 바뀐 합계
    //  (진행 중 시도의 취소 — `llm.turn_cancelled` 는 `worker.cancelled` 뒤에 온다)를 카드가 여기서 받는다. 메모리에 있을 때만.
    ...(j.run?.usage !== undefined ? { usage: j.run.usage } : {}),
    gauge: readGauge(jobGaugeKey(j.jobId, j.kind)),
    ...(row !== undefined
      ? { notice: { state: n?.state ?? null, attempts: n?.attempts ?? 0, max: NOTICE_MAX_ATTEMPTS, at: n?.at ?? null, recover: safeNoticeRecoverability(row) } }
      : {}),
  });
};

export const handleWorkerJobs = async (ctx: RouteCtx): Promise<void> => {
  const one = ctx.url.searchParams.get("jobId");
  if (one !== null && one !== "") {
    handleWorkerJobOne(ctx, one);
    return;
  }
  const { res } = ctx;
  // ★리비전을 **목록보다 먼저** 읽는다 (2026-08-27 Phase 1). 반대로 하면 목록을 만드는
  //  사이에 들어온 변경이 리비전에만 반영돼, 화면이 "이미 최신" 이라 믿고 그 이벤트를
  //  버린다(잃어버린 갱신). 먼저 읽으면 최악이 **한 번 더 받는 것**이라 안전한 쪽이다.
  const stamp = stampFor(RUNNING_WORK);
  const jobs = listJobs({ runningOnly: true, limit: 200 }).map((j) => ({
    jobId: j.jobId,
    label: j.label,
    kind: j.kind ?? "worker",
    threadKey: j.threadKey,
    // 원 세션(잡 좌표 환원) — worker.* 이벤트 payload 와 동형. 대시보드 세션 스코프 필터가
    // SSE·하이드레이션 어느 경로로 카드를 만들든 같은 근거로 판정하게 한다.
    ownerThreadKey: resolveOwnerThreadKey(j.threadKey),
    status: j.status,
    // ★시작 시각 (2026-08-19 사용자 지적: 카드에 `1787121377393` 같은 숫자가 뜬다).
    //  종전엔 이 필드가 없어서 하이드레이션이 `Date.now()` 를 시각 자리에 넣었고,
    //  그것도 **포맷 안 된 epoch** 라 카드에 원값이 그대로 보였다. 시각은 서버가 아는
    //  사실이므로 여기서 준다 — 클라가 "지금"으로 지어내면 그건 다른 값이다.
    ...(typeof j.startedAt === "number" ? { startedAt: j.startedAt } : {}),
    ...(j.agentName !== undefined ? { agentName: j.agentName } : {}),
    ...(j.modelTier !== undefined && j.modelTier !== ""
      ? { modelTier: j.modelTier }
      : {}),
    ...(j.task !== undefined ? { task: j.task } : {}),
    ...(j.cwd !== undefined && j.cwd !== "" ? { cwd: j.cwd } : {}),
    // 토큰 합계 — 서버가 든다(화면이 SSE 로 더하면 새로고침 뒤 거짓 합계가 된다).
    ...(j.usage !== undefined ? { usage: { ...j.usage } } : {}),
    // 컨텍스트 게이지 — 마지막으로 끝난 요청 하나와 압축 횟수(`context-gauge.ts`).
    gauge: readGauge(jobGaugeKey(j.jobId, j.kind)),
    // 카드 강도의 원천 — 가장 최근 턴 경계의 모델·강도(새로고침해도 진행 턴의 강도가 선다, 2026-12-13).
    ...(j.effort !== undefined ? { effort: { ...j.effort } } : {}),
    // ★"지금 무엇을 하는 중인가" 도 같이 준다 (2026-08-24 사용자 신고: "새로고침하면
    //  백그라운드 매니저·에이전트의 뭘 진행중인지가 사라져"). 종전엔 이 한 줄이 SSE
    //  스텝으로만 왔는데, replay 창(50) 밖으로 밀린 긴 잡은 새로고침 뒤 영영 안 왔다 —
    //  카드는 복원되는데 **속이 비었다.**
    //  ★새로 재지 않는다 — **점검(check-in)이 쓰는 것과 같은 증거**를 읽는다
    //   (`getJobActivity`). 채팅 `/workers` 도 이미 이걸로 같은 문구를 만든다.
    //   계측을 또 만들면 같은 사실을 두 곳이 다르게 말하게 된다.
    //  ★한계(정직하게): `evidence` 는 in-memory 라 **데몬 재시작이면 비어 있다**.
    //   그땐 카드는 서고 이 줄만 없다(잡 자체도 재시작으로 끊기므로 실질 영향은 작다).
    ...(() => {
      const act = getJobActivity(j.jobId);
      return act === undefined ? {} : { activity: act };
    })(),
  }));
  // `gaugeEpoch` — 목록에 없는(이미 끝난) 카드도 재시작 전 점유율을 내리게 한다. `epoch` 는 목록 리소스의 세대라 다르다.
  // `lateGauges` — 화면이 `gauges=` 로 물은 카드(좌표, 모르면 jobId) + 종료 이벤트 뒤에 바로잡힌 것의 지금 값. 끝난 카드는 다시 조회되지 않으므로 여기서 받는다.
  //  종류를 못 찾은 jobId 에는 답하지 않는다 — 매니저로 단정하면 서브 카드가 남의 좌표에 묶인다. 화면이 좌표를 알게 된 뒤 다시 묻는다.
  const asked = (ctx.url.searchParams.get("gauges") ?? "").split(",").slice(0, 100).flatMap((k) => {
    if (k === "" || k.includes(":")) return [k];
    const job = getJobForRead(k);
    return job === undefined ? [] : [jobGaugeKey(k, job.kind)];
  });
  writeJson(res, 200, { ...stamp, gaugeEpoch: GAUGE_EPOCH, lateGauges: lateGauges(asked), items: jobs, jobs });
  return;
};

export const handleShells = async (ctx: RouteCtx): Promise<void> => {
  const { res } = ctx;
  writeJson(res, 200, { shells: listShells() });
  return;
};

export const handleShellOutput = async (ctx: RouteCtx): Promise<void> => {
  const { res, url } = ctx;
  const shellId = url.searchParams.get("id") ?? "";
  if (shellId === "") {
    writeJson(res, 400, { error: "id required" });
    return;
  }
  const tail = tailShell(shellId);
  if (tail === undefined) {
    writeJson(res, 404, { error: "shell not found", shellId });
    return;
  }
  writeJson(res, 200, tail);
  return;
};

export const handleCancelQueued = async (ctx: RouteCtx): Promise<void> => {
  const { req, res } = ctx;
  let cbody: Record<string, unknown>;
  try {
    cbody = await readJsonBody(req);
  } catch (e) {
    const m = e instanceof Error ? e.message : String(e);
    writeJson(res, bodyErrorStatus(e), { error: `invalid body: ${m}` });
    return;
  }
  const threadKey =
    typeof cbody.threadKey === "string" ? cbody.threadKey.trim() : "";
  const correlationId =
    typeof cbody.correlationId === "string" ? cbody.correlationId.trim() : "";
  if (threadKey === "" || correlationId === "") {
    writeJson(res, 400, {
      error: "threadKey and correlationId required",
    });
    return;
  }
  const result = cancelQueuedTurn(threadKey, correlationId);
  writeJson(res, 200, { result });
  return;
};

export const handleCancelWorker = async (ctx: RouteCtx): Promise<void> => {
  const { req, res } = ctx;
  let wbody: Record<string, unknown>;
  try {
    wbody = await readJsonBody(req);
  } catch (e) {
    const m = e instanceof Error ? e.message : String(e);
    writeJson(res, bodyErrorStatus(e), { error: `invalid body: ${m}` });
    return;
  }
  const jobId = typeof wbody.jobId === "string" ? wbody.jobId.trim() : "";
  if (jobId === "") {
    writeJson(res, 400, { error: "jobId required" });
    return;
  }
  const cancelled = cancelJob(jobId);
  writeJson(res, 200, { ok: true, cancelled });
  return;
};

/**
 * **한 번 타이머** — 백그라운드 패널이 건 대화 쪽에 보여 준다(2026-10-20 — 인벤토리엔 안 쌓는다: 정태님 «쌓이는 게 별로»).
 *  화면이 «현재 세션» 으로 거르므로 여기선 전부 준다(잡 목록 `/worker-jobs` 와 같은 모양). 꺼 둔 타이머도 준다 — 울리지 않는다는 사실도 보여야 한다.
 *  ★실패한 타이머는 실행기가 꺼 둔 채 남긴다(`lastStatus: "error"`) — 화면이 «실패» 로 보이고 사용자가 지운다.
 */
export const handleTimers = async (ctx: RouteCtx): Promise<void> => {
  const rows = listSchedules();
  const timers = rows
    .filter((r) => isTimer(r) && !waitStarted(r)) // 이어가는 중인 대기는 꺼진 타이머가 아니다 — 끝나면 지워지거나 실패로 보인다
    .map((r) => ({ id: r.id, label: r.label, prompt: r.prompt.slice(0, 200), runAt: r.runAt, originThreadKey: r.originThreadKey, enabled: r.enabled, lastStatus: r.lastStatus, lastError: r.lastError }));
  // 예약은 실행 중인 작업이 아니다. 기존 타이머 응답은 보존하고, 반복 예약은 화면에
  // 필요한 안전 메타만 가산한다(실행 prompt/발송 목적지/오류 본문을 이름 상세로 노출하지 않는다).
  //  다음 실행·종료는 표시 자리 모두가 쓰는 `scheduleTiming` 하나(잘못된 식·끝 이후 = null — 미정을 클라이언트에서 추정하지 않는다). 꺼진 행은 null(종전 정책).
  const now = Date.now();
  const schedules = rows.filter((r) => !isTimer(r)).map((r) => {
    const timing = scheduleTiming(r, now);
    const nextRun = r.enabled && r.triggerType === "cron" ? timing.nextRun : null;
    // `repeat` = 반복 주기 표시 스펙(흔한 형태만, 아니면 null → 화면이 Cron 원문을 보인다 — `schedule-repeat.ts`).
    return { id: r.id, label: r.label, triggerType: r.triggerType, cronExpr: r.cronExpr,
      timezone: r.timezone, originThreadKey: r.originThreadKey, enabled: r.enabled, nextRun, endsAt: timing.endsAt, ended: timing.ended,
      repeat: r.triggerType === "cron" ? scheduleRepeat(r.cronExpr) : null };
  });
  writeJson(ctx.res, 200, { timers, schedules });
};

/** 타이머 멈추기 — **타이머만** 지운다(정기 스케줄은 이 문으로 못 지운다 — 그건 인벤토리·`/schedule delete` 의 일). */
export const handleCancelTimer = async (ctx: RouteCtx): Promise<void> => {
  const { req, res } = ctx;
  let body: Record<string, unknown>;
  try {
    body = await readJsonBody(req);
  } catch (e) {
    const m = e instanceof Error ? e.message : String(e);
    writeJson(res, bodyErrorStatus(e), { error: `invalid body: ${m}` });
    return;
  }
  const id = typeof body.id === "number" && Number.isInteger(body.id) ? body.id : NaN;
  const row = Number.isNaN(id) ? undefined : getSchedule(id);
  if (row === undefined || !isTimer(row)) {
    writeJson(res, 404, { error: "not_a_timer" });
    return;
  }
  const deleted = deleteSchedule(id);
  // 플러그인이 건 setTimeout 도 내린다 — `/schedule delete` 와 같은 통보(플러그인이 구독).
  ctx.bus?.publish({ type: "scheduler.toggle", ts: Date.now(), payload: { id, action: "delete" } });
  console.log(`[scheduler:${id}] 타이머 '${row.label}' 대시보드에서 멈춤 — 지웠다`);
  writeJson(res, 200, { ok: true, deleted });
};

export const handleKillShell = async (ctx: RouteCtx): Promise<void> => {
  const { req, res } = ctx;
  let kbody: Record<string, unknown>;
  try {
    kbody = await readJsonBody(req);
  } catch (e) {
    const m = e instanceof Error ? e.message : String(e);
    writeJson(res, bodyErrorStatus(e), { error: `invalid body: ${m}` });
    return;
  }
  const shellId =
    typeof kbody.shellId === "string" ? kbody.shellId.trim() : "";
  if (shellId === "") {
    writeJson(res, 400, { error: "shellId required" });
    return;
  }
  const killed = await killShellById(shellId);
  writeJson(res, 200, { ok: true, killed });
  return;
};
