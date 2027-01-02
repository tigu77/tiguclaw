/**
 * ★**용어: 사람에게는 「매니저」, 코드에는 `worker`** (2026-07-29 개명 · 2026-08-29 정리).
 *
 *  옛 한국어 이름이 능력 서열과 **반대**였다 — 매니저가 서브에이전트보다 유능한데 더
 *  하찮게 들리는 말이었다. 그래서 **사람·모델이 보는 말만** 바꾸고 식별자는 그대로 뒀다:
 *
 *  | 어디 | 뭐라고 부르나 |
 *  |---|---|
 *  | 화면·모델이 읽는 글·로그·주석 | **매니저** |
 *  | DB(`worker_jobs`)·이벤트(`worker.*`)·도구명(`run_in_background`·`steer_worker`) | `worker` 그대로 |
 *
 *  ★식별자를 안 바꾼 이유는 **마이그레이션이 이름값을 못 한다**는 것이다 — 테이블·이벤트를
 *   개명하면 옛 레코드·옛 구독자가 조용히 갈리는데, 얻는 건 영문 단어 하나다.
 *  ★2026-08-29 에 주석 450건이 아직 옛 이름을 쓰고 있는 걸 사용자가 잡았다. 화면은
 *   매니저인데 주석은 그 반대였으니 **읽는 사람마다 다른 어휘**를 갖게 된다. 회귀
 *   `manager-naming-is-one-word` 가 이제 그 갈림을 막는다.
 *
 * 백그라운드 매니저 — daemon 인프라 (잡 레지스트리 + 완료 재주입 + thread 직렬 큐 +
 * reply 클로저 재획득 + 매니저 전용 타임아웃 주입).
 *
 * 진실 소스: architect contract `_workspace/background-worker_architect.md`
 * (불변식 W-I1~W-I8, 구현 contract §9-b). 본 모듈은 daemon 인프라 파트 —
 * region-engineer 의 worker-registry.ts(발사 도구 + runWorkerJob 실행 본체)가
 * 호출할 *깨끗한 API* 를 제공한다. 매니저 실행 본체(runRegionA)는 region 경계.
 *
 * 경계 (W-I4 코어 불변):
 *  - daemon (본 모듈): registerJob / markDone / markFailed / listJobs (레지스트리),
 *    onWorkerComplete (완료→메인 재주입 훅), thread 직렬 큐, reply 재획득,
 *    잡 전용 abortSignal 발급(createJobAbort) + 취소 훅 레지스트리(setCancelHook/clearCancelHook).
 *  - region (worker-registry.ts): spawn_worker 도구 + runWorkerJob(job, deps) 가
 *    runRegionA 를 `worker:<jobId>` thread 에서 fire-and-forget 실행 후, 완료/실패를
 *    daemon 이 주입한 `deps.onComplete(jobId, ...)` = onWorkerComplete 로 콜백.
 *
 * MVP = 메모리 레지스트리(영속 0, W-I7 재시작 정직). scheduler `inFlight` Set 동형.
 */
import { formatResetAt, isRateLimited, parseCooldownMs } from "./llm-runtime/rate-limit.js";
import { redactSecrets } from "./outbound-sanitize.js";
import { failureNoticeOf, partialReportOf, replayBlockOf } from "./llm-runtime/partial-failure.js";
import { resumeAtOf } from "./llm-runtime/resume-signal.js";
import { noteLimitStop, RESUME_MARGIN_MS, resumeNoteLine, type ResumeNote } from "./limit-resume.js";
import { bumpRevision, stampFor, RUNNING_WORK } from "./resource-revision.js";
import { DAEMON_RESTART_INTERRUPTED } from "./inflight-turns.js";
import { randomUUID } from "node:crypto";
import type { ChannelName, IncomingMessage, MessageHandler } from "../channels/types.js";
import {
  upsertWorkerJob,
  updateWorkerJobStatus,
  listInterruptedWorkerJobs,
  pruneTerminalWorkerJobsCounted,
  finishWorkerJob,
  getWorkerJobRow,
  listTerminalWorkerJobsByThread,
  getWorkerJobNotices,
  type NoticeState,
  type PersistedJobStatus,
  type PersistedWorkerJob,
} from "../store/worker-jobs.js";
import { closeGauge, readGauge } from "./context-gauge.js";
import { getEventBus } from "./eventbus.js";
import type { TurnSpend } from "./llm-runtime/turn-spend.js";
import type { RequestUsageEntry } from "./llm-runtime/types.js";
import { formatDuration, formatDurationKo } from "./format-duration.js";
import { translate } from "./i18n.js";
import { isDerivedThread } from "./threadkey.js";
import { isSubagentTool } from "./llm-runtime/subagent-tools.js";
import { createSteeringChannel, isJobSide } from "./steering.js";
import { beginInterruptedNotice, beginNoticeSending, settleFirstNotice } from "./job-report-delivery.js";
import type { SteeringChannel, SteeringInput } from "./steering.js";
import {
  KEEP_WORKING, NOTICE_CAP_PER_JOB, checkNotice, hasNotices, isNoticeJoining, managerNoticeText,
  putNotice, sessionNoticeText, takeNotice, takeNotices,
  type InboxItem, type JobNotice, type NoticeRoute,
} from "./job-notice.js";
import { runSubagentStopHooks } from "./entry/hook-runner.js";

// Step 1 (2026-06-30) — 매니저 lifecycle 을 EventBus 에 발행한다. 매니저 활동(llm.activity,
// threadKey=worker:<jobId>)은 이미 버스에 흐르지만 "잡 시작/완료/실패" 상태 전이는 그동안
// worker_jobs SQLite 에만 있어 대시보드가 라이브로 못 받았다 → 백그라운드 작업 뷰의 토대.
// best-effort: 관측 발행 실패가 매니저 흐름을 무르지 않는다(원칙 3 견고성). 단방향: core
// worker → core bus(플러그인 무참조). 대시보드 등 구독자가 worker.* 를 받아 렌더.
/**
 * 이벤트에 싣는 `task` 의 상한.
 *
 * ★`task` 는 사용자·모델이 쓴 글이라 **길이 상한이 없다**(실사용에서 수 KB). 이 값은
 *  이벤트 버스와 SSE 리플레이 버퍼에 실리므로 여기서 묶는다. 넘으면 `taskTruncated` 를
 *  같이 실어 **화면이 «펼칠 때 원문을 받아 갈지» 를 판단**할 수 있게 한다 — 그 원문은
 *  `GET /api/worker-jobs` 가 컷 없이 준다(메모리에 사는 동안).
 */
export const TASK_EVENT_CAP = 500;

/** 이 잡의 모델 요청이 기록되는 좌표 — 게이지를 읽는 키. */
export const jobGaugeKey = (jobId: string, kind: WorkerJobKind | undefined): string =>
  `${kind === "agent" ? "agent" : "worker"}:${jobId}`;

const publishWorkerLifecycle = (
  type:
    | "worker.started"
    | "worker.done"
    | "worker.failed"
    | "worker.cancelled"
    /** 재시작으로 중단 — 부팅 복구가 발행(2026-07-29). 아래 recoverInterruptedJobs 주석 참조. */
    | "worker.interrupted",
  job: {
    jobId: string;
    label: string;
    threadKey: string;
    status: string;
    /** 잡 시작 시각(서버) — 화면의 경과시간 기준. 실시간으로 시작된 잡도 이 값으로 «N분째» 를 그린다(2026-10-23). */
    startedAt: number;
    /** 끝난 시각(서버) — 있으면 화면이 경과를 여기서 멈춘다. 모르면(부팅 복구의 중단) 안 싣는다. */
    finishedAt?: number | null;
    kind?: WorkerJobKind;
    agentName?: string;
    modelTier?: string;
    cwd?: string;
    usage?: JobUsage;
    effort?: { model: string; reasoning?: string; at: number };
  },
  extra?: { error?: string; errorName?: string; task?: string; result?: string },
): void => {
  try {
    // ★리비전 스탬프 (2026-08-27 Phase 1) — 이 이벤트가 스냅샷 대비 **몇 번째 변경인가**.
    //  화면은 `event.revision === local.revision + 1` 일 때만 적용하고, 크면 스냅샷을 다시
    //  받는다. 그 한 줄이 dedup·sticky 종료·순서 가드·"replay 창 밖으로 밀린 긴 매니저" 를
    //  전부 대체한다(근거: docs/decisions/2026-08-27-frontend-architecture.md §A.4).
    //  ★발행하는 **이 자리에서 정확히 한 번** 올린다 — 두 곳에서 올리면 화면이 헛되이
    //   스냅샷을 받고, 안 올리면 조용히 안 따라온다(후자가 훨씬 나쁘다).
    const stamp = { ...stampFor(RUNNING_WORK), revision: bumpRevision(RUNNING_WORK) };
    // 컨텍스트 게이지 — 끝 이벤트에 실린 값이 확정값이다(뒤에 끝난 요청은 받지 않는다).
    const gaugeKey = jobGaugeKey(job.jobId, job.kind);
    if (type !== "worker.started") closeGauge(gaugeKey);
    getEventBus().publish({
      type,
      ts: Date.now(),
      payload: {
        ...stamp,
        jobId: job.jobId,
        label: job.label,
        threadKey: job.threadKey, // 어느 대화가 띄운 잡인지 상관(correlate)용.
        // 원 세션 threadKey — 서브에이전트처럼 threadKey 가 부모 *잡 좌표*인 경우를 환원한 값.
        // 대시보드 세션 스코프 필터가 이걸로 판정한다(프런트의 부분 지도 추측 제거).
        ownerThreadKey: resolveOwnerThreadKey(job.threadKey),
        status: job.status,
        // ★시각은 서버가 아는 사실이다 (2026-10-23 — 종전엔 안 실어, 실시간으로 시작된 잡은 위젯에 경과가 비고
        //  새로고침해야 보였다). 끝 시각은 숫자일 때만 — 모르는 값을 지어내지 않는다.
        startedAt: job.startedAt,
        ...(typeof job.finishedAt === "number" ? { finishedAt: job.finishedAt } : {}),
        // kind='agent' 면 대시보드가 서브에이전트 카드로 렌더(agentName 라벨). 미지정=worker.
        kind: job.kind ?? "worker",
        ...(job.agentName !== undefined ? { agentName: job.agentName } : {}),
        ...(job.modelTier !== undefined && job.modelTier !== "" ? { modelTier: job.modelTier } : {}),
        // 실행 cwd — 대시보드가 프로젝트별 라이브 카드 필터에 사용(관측용). ADR §6 G2.
        ...(job.cwd !== undefined && job.cwd !== "" ? { cwd: job.cwd } : {}),
        // 토큰 합계 — 끝난 카드가 replay 로만 서도 비용이 보이게 종료 이벤트에 싣는다.
        ...(job.usage !== undefined ? { usage: { ...job.usage } } : {}),
        gauge: readGauge(gaugeKey),
        ...(job.effort !== undefined ? { effort: { ...job.effort } } : {}),
        // task(무슨 작업이었나) + result(결과)도 실어 카드가 도구 스텝 없어도 내용을
        // 보여주게 한다. 길이 컷(이벤트/버퍼 바운드 — 전체 result 는 채널 재주입이 보유).
        ...(extra?.error !== undefined ? { error: extra.error.slice(0, 300) } : {}),
        // 실패 원인의 타입 이름 — 소비자(observer 플러그인 등)가 문장 대신 이걸로 가른다(공개 페이로드).
        ...(extra?.errorName !== undefined ? { errorName: extra.errorName } : {}),
        // ★**잘렸으면 잘렸다고 말한다** (2026-09-04). 종전엔 조용히 잘라 보냈고, 화면은
        //  그 값을 «전문» 이라 부르며 펼침 영역에 그대로 뿌렸다 — 사용자가 보는 것이
        //  원문인지 잘린 것인지 **구분할 방법이 0** 이었다(실제로 같은 카드가 새로고침
        //  전후로 길이가 달라졌다: SSE 는 여기서 자르고 `GET /api/worker-jobs` 는 전문을 준다).
        //  ★컷 자체는 유지한다 — `task` 는 **사용자가 쓴 글**이라 상한이 없고, 이 값은
        //   이벤트 버스와 SSE 리플레이 버퍼에 실린다(핫 경로는 바운드,
        //   [[project_hotpath_bound_preserve_record]]). 대신 **화면이 펼칠 때 원문을 받아 간다.**
        ...(extra?.task !== undefined
          ? {
              task: extra.task.slice(0, TASK_EVENT_CAP),
              ...(extra.task.length > TASK_EVENT_CAP ? { taskTruncated: true } : {}),
            }
          : {}),
        ...(extra?.result !== undefined ? { result: extra.result.slice(0, 1200) } : {}),
      },
    });
  } catch {
    /* noop — 관측 발행 실패가 매니저를 무르지 않는다. */
  }
};

// DB 미러는 best-effort — 영속 실패가 매니저 진행/완료를 막지 않게 격리(데몬 생존, 원칙 3).
// 런타임 진실 소스는 아래 in-memory Map. DB 는 재시작 생존(정직 통지)만 담당.
const persistSafe = (label: string, fn: () => void): boolean => {
  try {
    fn();
    return true;
  } catch (e) {
    const reason = e instanceof Error ? e.message : String(e);
    console.error(`worker-jobs: DB 미러 실패(${label}): ${reason}`);
    return false;
  }
};

// 작업·통지는 반복하지 않는다. 원문 저장만 한 번 더 시도하고, 계속 실패하면
// 메모리에서 확정한 종료 상태라도 남긴다. 통지 성공 여부로 실행 결과를 추론하지 않는다.
const persistFinish = (jobId: string, status: "done" | "failed", at: number, body: Parameters<typeof finishWorkerJob>[3]): void => {
  const save = () => {
    if (finishWorkerJob(jobId, status, at, body, logStoredCap(jobId)) === 0) throw new Error(`no row updated: ${jobId}`);
  };
  if (!persistSafe(status, save) && !persistSafe(`${status}:retry`, save)) {
    persistSafe(`${status}:status-only`, () => updateWorkerJobStatus(jobId, status, at));
  }
};

/** 저장 상한을 넘겨 앞부분만 저장했을 때의 로그 한 줄(본문 없이 — 필드·앞 N/전체 M 단위). */
const logStoredCap = (jobId: string) => (field: "result" | "error", kept: number, total: number): void => {
  console.warn(`worker-jobs: 저장 상한 초과 — ${jobId} ${field} 앞 ${kept}/전체 ${total} 단위만 저장(메모리엔 전문)`);
};

// ─── 터미널 잡 캡 (2026-07-12, P1 runtime-maintenance) ───────────────────────
// worker_jobs DB 미러가 무바운드로 계속 쌓이는 유일한 파생 store 였다(architect contract
// §1). `events.ts RETENTION_KEEP` 동형이나 events(고volume, 10k) 보다 훨씬 저volume
// (잡은 spawn_worker/서브에이전트 호출당 1건) 이라 "넉넉히" 훨씬 큰 값을 잡아 관측이력
// 손실을 최소화한다. running 은 이 캡과 무관하게 절대 보존(store 쿼리 자체가 가드).
// export: core/maintenance.ts(runMaintenanceScan) 가 store health 판정(count vs bound)에
// 재사용 — 값 중복 정의 금지(RETENTION_KEEP export 와 동형 패턴).
export const TERMINAL_WORKER_JOB_KEEP = 1000;

/** 터미널 전이(done/failed/cancelled/interrupted) 마다 호출 — best-effort(persistSafe 동형). */
const pruneTerminalJobsSafe = (): void => {
  persistSafe("pruneTerminalWorkerJobs", () => {
    const { unconfirmed: u } = pruneTerminalWorkerJobsCounted(TERMINAL_WORKER_JOB_KEEP);
    // ★전달 확인이 안 된 통지가 보관 상한 밖으로 나가면 **상태별로** 센다(2026-10-31 §4-2) — 조용히 사라지지 않게.
    if (Object.keys(u).length > 0) {
      console.warn(
        `worker-jobs: 정리로 전달 미확인 통지가 보관 상한 밖으로 나감 — 미전달 ${u.undelivered ?? 0} · 보내는 중 ${u.sending ?? 0} · ` +
          `재전달 중 ${u.recovering ?? 0} · 포기 ${u.gave_up ?? 0}`,
      );
    }
  });
  pruneTerminalJobsInMemory();
};

/**
 * **런타임 Map 도 같은 캡으로 자른다** (2026-09-10, 외부 검토가 지목).
 *
 * ★위 DB 캡만 있고 **아래 `jobs` Map 은 무바운드**였다 — `jobs.delete` 호출이 **0건**이고
 *  `jobs.clear` 는 테스트 전용이다. 상주 데몬에서 완료 잡이 프로세스 수명 내내 쌓인다.
 *
 * ★그런데 **여기가 더 아프다**: DB 테이블엔 `result`·`task` 컬럼이 아예 없다
 *  (`store/worker-jobs.ts`: *"result/error 본문·풀 재개는 비범위"*). 즉 **가장 큰 두 필드가
 *  이 Map 에만** 산다 — 대시보드가 카드를 펼칠 때 `GET /api/worker-jobs` 로 여기서 전문을
 *  가져간다. 무바운드인 쪽이 하필 무거운 쪽이었다.
 *
 * ★★**«콜드 레코드는 DB 가 보관한다» 는 내가 재지 않고 쓴 말이고 거짓이다** (2026-09-10
 *  적대 검토 G-5). 바로 윗줄의 `pruneTerminalWorkerJobs` 가 DB 를 **같은 상수·같은 정렬키**로
 *  자른다(`store/worker-jobs.ts`: `ORDER BY COALESCE(finished_at, started_at) DESC LIMIT ?`
 *  — 아래 `finishedAt ?? startedAt` 과 동일). 즉 Map 에서 버려진 잡은 **DB 에서도 지워진다.**
 *  ★그래도 이 변경은 옳다 — 종전엔 DB만 1,000이고 Map 은 **무한**이었다. 지금은 둘이 같은
 *   지평을 갖는다. 다만 «어딘가에 남아 있다» 고 오해하면 안 된다(그 보존은 2026-07-12에
 *   DB 쪽에서 이미 포기된 것이고, 이 변경이 새로 버리는 게 아니다).
 * running 은 절대 안 건드린다(진행 중 상태가
 *  사라지면 취소·합류·통지가 전부 깨진다). 터미널 판정은 DB 와 **같은 규칙**(≠running)을
 *  쓴다 — 상태 이름을 여기 다시 적으면 두 곳이 갈린다([[feedback_hand_maintained_lists]]).
 *
 * ★캡을 DB 와 **같은 상수**로 둔다. 두 숫자를 따로 두면 «화면엔 있는데 결과만 없다» 는
 *  어긋남이 생기고, 그건 사용자가 원인을 알 수 없는 부류다.
 *
 * ★실측(2026-09-10, dev 홈): 잡 발생률 **하루 7.6건**(629건/83일). 캡 1,000 이면 ~4개월치라
 *  실사용에선 사실상 안 잘린다 — 이건 «지금 아픈 것» 이 아니라 상한이 없던 것을 닫는 것이다.
 */
const pruneTerminalJobsInMemory = (): void => {
  const terminal = [...jobs.values()].filter((j) => j.status !== "running");
  if (terminal.length <= TERMINAL_WORKER_JOB_KEEP) return;
  // 오래 끝난 것부터 버린다. `finishedAt` 이 없으면(비정상 전이) 시작 시각으로 대신한다.
  terminal.sort((a, b) => (a.finishedAt ?? a.startedAt) - (b.finishedAt ?? b.startedAt));
  const drop = terminal.length - TERMINAL_WORKER_JOB_KEEP;
  for (let i = 0; i < drop; i += 1) {
    const j = terminal[i];
    if (j !== undefined) jobs.delete(j.jobId);
  }
  // ★캡에 닿은 뒤엔 **터미널 전이마다** 1건씩 찍힌다(«드물게 한 번» 이 아니다 — 적대 검토
  //  G-6). 그래도 남긴다: 실측 발생률이 하루 7.6건이라 정상 상태에서도 하루 몇 줄이고,
  //  조용히 지우는 쪽이 훨씬 나쁘다. 시끄러워지면 그때 «N건마다» 로 묶어라.
  const running = [...jobs.values()].filter((j) => j.status === "running").length;
  console.log(
    `worker-jobs: 런타임 완료 잡 ${drop}건 정리 — 보관 ${TERMINAL_WORKER_JOB_KEEP}건, ` +
      `남은 총 ${jobs.size}건(진행 중 ${running}건). DB 미러도 같은 캡으로 잘립니다.`,
  );
};

/** 테스트용 — 런타임 Map 의 현재 크기(캡이 실제로 도는지 실행으로 재려고). */
export const __jobsMapSizeForTest = (): number => jobs.size;

// ─── 통지 목적지 (generic 좌표 — architect §3-a) ─────────────────────────────
/**
 * 매니저 완료/실패 통지를 보낼 *목적지* — generic 좌표(어느 플러그인이 채웠는지 코어 무관).
 * 미지정 시 onWorkerComplete 가 job.channel/threadKey 로 폴백(텔레그램 직접 발화 매니저 회귀 0).
 *  - channel: 통지 채널명(예 "telegram"). reacquireReply 가 이 값으로 dispatch.
 *  - target : 채널 내 목적지(telegram=chatId, cli=무시). 채널 의미는 reacquireReply 가 해석.
 *
 * ★단방향 불변식: 이 타입은 "telegram" 같은 *채널명* 만 담는다. 코어는 어느 플러그인
 * (scheduler 등)이 이 dest 를 채웠는지 영원히 모른다 — 오직 generic {channel,target} 데이터.
 */
export interface WorkerNotifyDest {
  channel: ChannelName;
  target: string | null;
}

// ─── 잡 레코드 (architect §6) ────────────────────────────────────────────────

export type WorkerJobStatus = "running" | "done" | "failed" | "cancelled";

/**
 * 잡 종류 — **표시 축**: 'worker'(매니저) | 'agent'(서브에이전트).
 * ADR 2026-07-03 subagent-worker-unify.
 *
 * ★2026-08-19 개정 — 이 타입은 **실행 의미를 더는 안 진다.**
 *  종전 문장: *"awaited 는 별 필드 아닌 kind==='agent' 파생. 배타 불변식(U-I1~U-I5):
 *  재주입·매니저타임아웃·cancel_worker·재시작 복구 통지는 'worker'만."*
 *  `spawn_agent(wait:false)` 가 그 등식을 깼다 — agent 인데 detached 인 잡이 생겼다.
 *  그 잡은 소환자가 손을 뗐으므로 재주입·취소·재시작 통지가 **전부 필요하다.**
 *
 *  그래서 U-I1~U-I5 의 판정 기준은 `kind === "worker"` 가 아니라 **`detached`** 다.
 *  (실측 위험: kind 로 두면 재시작 시 백그라운드 서브의 결과가 아무에게도 안 가고,
 *   cancel_worker 는 "부모 대화를 멈추면 정리됩니다" 라는 **거짓 안내**를 한다 —
 *   detached 엔 멈출 부모 턴이 없다.)
 *
 *  ★이 주석이 늙으면 판단이 늙는다. 같은 날 ADR 하나가 코드보다 늙어 있어서 설계
 *   선택지 하나를 잘못 차단했다 — 근거로 쓸 문장은 코드와 같이 고친다.
 */
export type WorkerJobKind = "worker" | "agent";

/**
 * 잡 하나의 끝 — 결과 또는 원인. `errorName` 은 원인이 타입 오류였을 때 그 이름이다
 * (문장이 아니라 이름으로 분류하려고 — `failureKind`). 문자열 오류면 없다.
 */
export type WorkerOutcome =
  | { result: string }
  | {
      error: string;
      errorName?: string;
      resumeAtMs?: number;
      /**
       * 실패 전에 **끝까지 완성된 본 보고**(있을 때만 — 매니저 마무리 턴 실패, 2026-10-31 완료 보고 복구 §4-1).
       * ★`result` 라는 이름을 쓰지 않는다 — `"result" in outcome` 이 «성공» 판정이라 실패가 완료로 마킹된다.
       *  원오류(`error`)에는 본 보고·꼬리표를 섞지 않는다 — 분류(`failureKind`)는 원오류만 읽어야 한다.
       */
      completedReport?: string;
      /** Incomplete output before failure, not a final successful report. */
      partialReport?: string;
      /** Display guidance, separate from the raw failure and incomplete output. */
      failureNotice?: string;
      /** Specific unsafe-tool replay reason, never part of the raw failure. */
      replayBlock?: string;
    };

/**
 * 던져진 것 → 실패 outcome. 두 레지스트리(매니저·서브에이전트)가 이 한 곳을 쓴다 — 이름을 빠뜨리는 자리가 안 생기게.
 * `resumeAtMs` = 런타임이 «한도이고 그 풀은 이때 쓸 수 있다» 고 정한 값(`resumeAtOf` — 2026-10-23 한도 자동 이어가기). 없으면 재개 대상이 아니다.
 */
export const failureOutcome = (e: unknown): WorkerOutcome => {
  if (!(e instanceof Error)) return { error: String(e) };
  const resumeAtMs = resumeAtOf(e);
  const partialReport = partialReportOf(e);
  const failureNotice = failureNoticeOf(e);
  const replayBlock = replayBlockOf(e);
  return { error: e.message, errorName: e.name, ...(partialReport !== undefined ? { partialReport } : {}), ...(failureNotice !== undefined ? { failureNotice } : {}), ...(replayBlock !== undefined ? { replayBlock } : {}), ...(resumeAtMs !== undefined ? { resumeAtMs } : {}) };
};

/** Persist/display evidence separately from the cause; resultText is not success. */
const failedReport = (outcome: { completedReport?: string; partialReport?: string; failureNotice?: string; replayBlock?: string }): string | undefined => {
  const reports = [outcome.completedReport, outcome.partialReport !== undefined ? `[Incomplete partial report]\n${outcome.partialReport}` : undefined, outcome.failureNotice, outcome.replayBlock !== undefined ? `[Tool replay blocked] ${outcome.replayBlock}` : undefined]
    .filter((r): r is string => r !== undefined && r !== "");
  return reports.length === 0 ? undefined : redactSecrets(reports.join("\n\n"));
};

export interface WorkerJobRecord {
  jobId: string;
  /**
   * 잡 종류 — **표시 축**(에이전트냐 매니저냐). ★2026-08-19 이전엔 실행 의미도 겸했는데
   * `spawn_agent(wait:false)` 가 그 조합을 깼다(agent 인데 안 기다림). 실행 축은 `detached`.
   */
  kind: WorkerJobKind;
  /** **실행 축** — 소환자가 안 기다리는가. 매니저=항상 true, 서브=`wait:false` 일 때만. */
  detached: boolean;
  /** 서브에이전트 정의 이름(kind==='agent' 만) — 대시보드 라벨. */
  agentName?: string;
  /** 서브에이전트 모델 티어(high/mid/low 또는 provider:model). 관측용(대시보드·/agents). */
  modelTier?: string;
  /** 사람이 읽는 짧은 이름 (완료 보고·상태 조회·로그). */
  label: string;
  /**
   * **결과 본문이 소환자의 결과함으로 들어갔나** (2026-09-14).
   *
   * ★합류(`wait_for_worker`)가 선점하면 결과함 배달을 건너뛴다 — 그건 옳다(같은 것을 두 번
   *  보고하지 않으려는 것). 그런데 그 «건너뜀» 을 **아무도 기억하지 않아서**, 매니저가
   *  종합하는 시점에 그 본문이 컨텍스트에서 압축돼 사라져도 러너가 알 방법이 없었다.
   *  이 한 칸이 점호의 재료다: 띄운 자식 중 **여기가 비어 있는 것**이 «종합 전에 다시
   *  줘야 하는 것» 이다. 런타임 전용(DB 스키마 무변경).
   */
  resultDelivered?: boolean;
  /** 매니저가 수행한 자연어 작업 지시 (메인이 작성). */
  task: string;
  /** 완료 재주입이 합류할 *원* thread (메인 인격·history 연속, W-I1). 예 "tg:123". */
  threadKey: string;
  /** 완료 재주입 채널 (reply 재획득용). 예 "telegram". */
  channel: ChannelName;
  /** 원 잡 발사 사용자 (재주입 합성 메시지의 channelUserId). */
  channelUserId: string;
  /**
   * 완료/실패 통지를 보낼 generic 목적지 (additive). 채운 주체(예 스케줄)가 dest 를 데이터로
   * 주입 → onWorkerComplete 가 이걸로 dispatch. 미지정이면 channel/threadKey 폴백(회귀 0).
   */
  notifyDest?: WorkerNotifyDest;
  /**
   * 잡을 띄운 턴이 egress 사본을 껐나(`IncomingMessage.noEgress`, 2026-12-15) — 그 잡의 보고(완료 합성 턴·실패 raw 통지 사본)도
   *  같은 제한을 따른다. 덜 보내는 방향만이고, 메모리에만 둔다(재시작 뒤 통지엔 사본 경로가 없다).
   */
  noEgress?: true;
  /**
   * 이 잡이 실행된 작업 폴더(cwd) — spawn_agent(path=X) 로 폴더 스코프 위임 시 그 폴더.
   * 대시보드가 **프로젝트별 실행/최근 서브에이전트 귀속**에 사용(관측용, in-memory only —
   * awaited 서브는 재시작 비생존이라 DB 영속 불필요, U-I5). 미지정=부모 cwd 상속(무귀속).
   * ADR 2026-07-06 §6 G2(잡 귀속 키=실행 cwd).
   */
  cwd?: string;
  status: WorkerJobStatus;
  startedAt: number;
  finishedAt?: number;
  /**
   * 이 잡 좌표(`worker:<id>`/`agent:<id>`)에서 마지막으로 관측된 활동 시각 (ms).
   * 점검(check-in)이 "돌고 있나 멈췄나" 를 판정하는 **유일한 근거**. 미기록이면 startedAt.
   */
  lastActivityAt?: number;
  /** 정체 보고를 몇 번 했나 — 반복을 세서 "배경소음" 이 되지 않게(로그·문구에 싣는다). */
  stallReports?: number;
  /**
   * 이 잡에서 **무진전으로 같은 요청을 다시 보낸 횟수**(요청을 가로질러 누적, 2026-10-05). 어댑터의 «이번 요청 재시도 n/2» 는 요청마다
   * 1부터 다시 세서, 같은 작업이 세 번 멈춰도 알림이 셋 다 «1/2» 였다(외부 설치본 10-05). 런타임 전용 — 재시작하면 잡이 «중단» 으로
   * 끝나는 기존 계약이라 이어 셀 실행이 없다(DB 스키마 무변경).
   */
  stallResumes?: number;
  /** 이미 센 무진전 재시도 id — 같은 사건을 두 번 세지 않게(바운드). 런타임 전용. */
  stallSeen?: string[];
  /**
   * 작업 **원결과** — done 이면 최종 보고, failed 면 «실패 전 보고(미완 부분 포함 가능)»(있을 때만, 2026-10-31).
   * ★«결과가 있다» 가 «성공» 이 아니다 — 성공 여부는 `status` 가 말한다.
   */
  result?: string;
  /** status==="failed" 시 redact 된 원인 문자열. */
  error?: string;
  /** 실패 원인이 타입 오류였으면 그 `name` — 분류가 문장이 아니라 이걸 먼저 본다(`failureKind`). 런타임 전용. */
  errorName?: string;
  /** 이 잡 좌표에서 끝난 턴들의 토큰 합계 — `recordJobTurnUsage` 가 채운다. 런타임 전용. */
  usage?: JobUsage;
  /**
   * 한도로 실패해 재개를 걸었다 — 실패 통지(raw)와 합류 결과가 **같은 칸**을 읽어 문구를 붙인다
   *  (판단 하나, 표현 둘 — 2026-10-23 한도 자동 이어가기 §3.6). 런타임 전용.
   */
  limitResume?: ResumeNote;
  /**
   * 이 작업자가 `notify_owner` 로 보낸 알림(최대 `NOTICE_CAP_PER_JOB`) — 카드·진행 알림·답 확정이 읽는다(2026-10-25). 런타임 전용 —
   *  재시작하면 잡이 «중단» 으로 끝나므로 알림 상태도 같이 사라지는 게 맞다(기록은 이벤트·스레드 기록에 남는다, 설계 Q3).
   */
  notices?: JobNotice[];
  /**
   * **진행 중 받은 추가 지시** — 이 작업의 끼워넣기 큐에 접수된(`steerJob` «delivered») 지시만, 받은 순서대로(2026-12-13 v0.91.0 후보).
   *  ★완료 알림의 «맡긴 임무» 는 처음 지시(`task`)뿐이라, 진행 중 받은 조건부 추가 검증 지시가 메인의 완료 판단에서 빠졌다(#6261).
   *  ★접수 ≠ 반영이다 — 작업자가 읽었다는 보장은 없다. 끝날 때 못 읽은 것(늦은 사용자 지시·소환자 반송)은 `unapplied` 로 표시해 빼고
   *   그 길(«작업자가 반영하지 못했다» 블록·반송)에 맡긴다. 작업 쪽 글(자식 결과·반송·작업자 알림 — `isJobSide`)은 담지 않는다.
   *  런타임 전용 — 재시작하면 잡이 «중단» 으로 끝난다(`notices` 와 같다).
   */
  followups?: Array<{ raw: string; at: number; from?: string; fromThread?: string; unapplied?: boolean }>;
  /**
   * 이 잡의 **가장 최근 `llm.turn_meta` 의 모델·강도**(시작은 요청 모델·보낼 강도, 상대가 실제 값을 알려 주면 그 모델·강도)와 그 이벤트 시각 — 카드의 모델 배지
   *  옆 강도의 원천(2026-12-13 v0.91.0 후보). ★합계(`usage`)는 요약 실행만으로도 생겨 강도가 없을 수 있고 진행 중 첫 턴은 아직 안 세므로,
   *  화면이 합계로 강도를 덮으면 실시간 강도가 지워지고 새로고침하면 빠졌다. 강도가 없으면 «모름»(화면은 안 붙인다) · «안 보냄» 은 표식 그대로.
   *  런타임 전용(재시작하면 잡이 끝난다).
   */
  effort?: { model: string; reasoning?: string; at: number };
  /** 완료 턴 기록의 모델과 같은 풀 안 폴백 시도 — 단건 실행 요약(`formatRunInfo`)의 원천. 런타임 전용(`effort` 와 같다). */
  runTrace?: RunTrace;
}

/**
 * 이 잡 좌표의 **완료 턴(`llm.turn_done`)이 보고한 모델**(처음 나온 순·중복 제거·상한 `RUN_TRACE_MODEL_CAP`)과
 *  **실패 뒤 같은 풀 안 다음 후보를 실제로 시도한 횟수**(`llm.turn_error` 의 `hasFallback` — 발행자가 «실제로 다음 후보를 시도하나» 로 정한 값,
 *  프로필 간 전환은 포함하지 않는다).
 * ★턴 끝 모델은 어댑터가 보고한 응답 식별자(없으면 발행자가 그 시도의 후보명으로 채운다 — `publishTurnDone`)라 요청 별칭(`effort.model`)과
 *  다를 수 있다 — 둘을 섞지 않는다.
 */
export interface RunTrace {
  doneModels: string[];
  /** 상한을 넘어 더 있는 모델을 싣지 못했다. */
  moreModels?: boolean;
  /** 마지막 완료 턴의 모델 — `null` 이면 그 턴은 모델을 보고하지 않았다. */
  lastDone: string | null;
  /** 모델을 보고하지 않은 완료 턴 수. */
  doneModelMissing: number;
  fallbacks: number;
}
const RUN_TRACE_MODEL_CAP = 8;

/** 모듈 전역 레지스트리 — singleton 데몬 (scheduler inFlight 동형). */
const jobs = new Map<string, WorkerJobRecord>();

export interface RegisterJobInput {
  label: string;
  task: string;
  threadKey: string;
  channel: ChannelName;
  channelUserId: string;
  /** 완료/실패 통지 generic 목적지 (additive). 미지정 = channel/threadKey 폴백. */
  notifyDest?: WorkerNotifyDest;
  /** 띄운 턴의 egress 끔(`WorkerJobRecord.noEgress`). */
  noEgress?: true;
  /** 잡 종류(**표시 축**) — 미지정=worker(회귀 안전). 'agent'=서브에이전트. */
  kind?: WorkerJobKind;
  /**
   * **실행 축** — 소환자가 안 기다리는 잡인가 (ADR 2026-08-19 Q0).
   * 매니저는 항상 true. 서브는 `spawn_agent(wait:false)` 일 때만 true.
   * 미지정 = false(awaited) — 종전 호출부 전부가 그 의미였다(회귀 0).
   */
  detached?: boolean;
  /** 서브에이전트 이름(kind==='agent' 만) — 대시보드 라벨. */
  agentName?: string;
  /** 서브에이전트 모델 티어(관측용). */
  modelTier?: string;
  /** 실행 cwd(관측용) — spawn_agent(path=X) 가 프로젝트 귀속 위해 전달. 미지정=무귀속. */
  cwd?: string;
}

/**
 * 잡 등록 → jobId 반환. spawn_worker(kind:worker) / 서브에이전트 관측(kind:agent) 이 사용.
 * status="running" / startedAt=now 로 시작.
 */
export const registerJob = (input: RegisterJobInput): string => {
  const jobId = randomUUID();
  const startedAt = Date.now();
  const kind: WorkerJobKind = input.kind ?? "worker";
  // 매니저는 정의상 detached — 호출부가 매번 적게 하지 않는다(적는 자리가 늘면 빠뜨린다).
  const detached = input.detached ?? kind === "worker";
  jobs.set(jobId, {
    jobId,
    kind,
    detached,
    agentName: input.agentName,
    modelTier: input.modelTier,
    cwd: input.cwd,
    label: input.label,
    task: input.task,
    threadKey: input.threadKey,
    channel: input.channel,
    channelUserId: input.channelUserId,
    notifyDest: input.notifyDest,
    ...(input.noEgress === true ? { noEgress: true as const } : {}),
    status: "running",
    startedAt,
    lastActivityAt: startedAt,
  });
  // ★증거 레코드를 **여기서** 연다 (2026-08-22). 첫 틱에서 지연 생성하면 첫 점검이
  //  "시작 후 1주기" 가 아니라 "첫 틱 후 1주기" 에 와서, 잡마다 점검 시점이 제각각
  //  밀린다(실측: 400ms 주기에서 첫 점검이 1.1초). 기준 시각은 잡의 시작이어야 한다.
  seedCheckinEvidence(jobId, startedAt);
  startCheckinScanner(); // 점검 시계 기동(멱등 — 이미 돌면 no-op).
  ensureUsageLedger(); // 토큰 합계 구독(멱등).
  persistSafe("registerJob", () =>
    upsertWorkerJob({
      jobId,
      label: input.label,
      threadKey: input.threadKey,
      channel: input.channel,
      channelUserId: input.channelUserId,
      notifyDest: input.notifyDest,
      status: "running",
      startedAt,
      kind,
      agentName: input.agentName,
      detached,
    }),
  );
  publishWorkerLifecycle(
    "worker.started",
    {
      jobId,
      label: input.label,
      threadKey: input.threadKey,
      status: "running",
      startedAt,
      kind,
      agentName: input.agentName,
      modelTier: input.modelTier,
      cwd: input.cwd,
    },
    { task: input.task },
  );
  return jobId;
};

/**
 * SubagentStop 훅 디스패치 (Phase 1.1, 2026-07-24) — kind==='agent' 잡의 done/failed
 * 전이에서만 발화한다. 매니저(kind==='worker', run_in_background)는 Claude Code
 * SubagentStop 시맨틱 대상이 아니라(SubagentStop = Task *서브에이전트* 종료 전용)
 * 제외(`src/core/entry/hook-runner.ts` Phase 1.1 주석 참고).
 *
 * markDone/markFailed 는 codex/openai(agent-registry.ts)·claude(claude-agent-sdk.ts)
 * 양쪽 서브에이전트 경로가 이미 수렴하는 단일 지점이라, 여기 하나만 배선하면 3어댑터
 * 대칭이 공짜로 확보된다(README "데몬에서 강제" — 새 실행 경로 0).
 *
 * fire-and-forget — markDone/markFailed 는 동기 함수라 훅 실행(셸 spawn, 최대 60s)을
 * await 하면 잡 완료 마킹·DB 미러·EventBus publish 가 그만큼 지연된다(원칙 3 위배).
 * `runSubagentStopHooks` 자체가 내부 try/catch 로 never-throw 라 미처리 rejection 없음.
 */
const dispatchSubagentStopHook = (
  job: WorkerJobRecord,
  status: "done" | "failed",
  summary: string,
): void => {
  if (job.kind !== "agent") return;
  void runSubagentStopHooks({
    jobId: job.jobId,
    agentName: job.agentName,
    threadKey: job.threadKey, // 잡을 띄운 원 대화 thread(실행 thread agent:<jobId> 아님).
    cwd: job.cwd,
    channel: job.channel,
    status,
    // publishWorkerLifecycle 의 result/error cap(1200/300) 과 별개 — 훅 stdin payload 는
    // 셸 프로세스로 나가는 텍스트라 관대하게, 단 무바운드는 피한다(이벤트 바운드 원칙).
    summary: summary.slice(0, 2000),
  });
};

/** 매니저 성공 — 결과 기록. 재주입(채널 보고)은 onWorkerComplete 가 별도 수행. */
export const markDone = (jobId: string, result: string): void => {
  const job = jobs.get(jobId);
  if (job === undefined) return;
  // 취소는 terminal·sticky (U-I4 개정 2026-07-17) — 늦게 도착한 완료가 사용자 취소를
  // 못 뒤집는다. worker 경로는 onWorkerComplete 의 existing?.status==="cancelled" 가드와
  // 중복이나 무해; agent 직접호출(agent-registry.ts) 경로엔 이 가드가 유일 방어선이다.
  if (job.status === "cancelled") return;
  job.status = "done";
  job.result = result;
  job.finishedAt = Date.now();
  // 상태와 원결과를 **한 UPDATE** 로 — 재시작 뒤에도 정식 조회로 읽힌다(2026-10-31 §4-2).
  persistFinish(jobId, "done", job.finishedAt, { resultText: result });
  dropCheckinEvidence(jobId);
  pruneTerminalJobsSafe(); // 터미널 전이 — worker_jobs 캡(P1, running 은 위 UPDATE 대상 아님).
  publishWorkerLifecycle("worker.done", job, { task: job.task, result });
  dispatchSubagentStopHook(job, "done", result); // Phase 1.1 — agent kind 만(no-op for worker).
};

/**
 * 실패 종류 — **통지와 로그가 같은 판정을 쓴다** (2026-08-12). 두 곳이 각자 정규식을
 * 가지면 화면과 로그가 다른 말을 하고, 그러면 원격 진단이 다시 추론이 된다.
 * ★종전엔 그 «두 곳» 이 실제로 정규식을 한 벌씩 들고 있었다(`classifyFailure`·`humanizeWorkerError`)
 *  — 이제 둘 다 이 함수 하나를 읽는다.
 *
 * ★**이름 먼저, 문구는 폴백** (2026-10-05). 문구만 보던 시절엔 사용자에게 보이는 오류 문장을
 *  영어로 바꾸는 순간 분류가 «기타» 로 무너졌다 — 문구 매칭이 언어 전환을 막는 뿌리였다.
 *  우리가 던지는 타입 오류는 `name` 으로 가른다. 문구 매칭은 이름이 없는 것(감싸진 오류·
 *  상류 문자열·이름을 못 실어 온 경로)용이고, **두 언어**를 다 알아본다(옛 한국어 원문).
 */
export type FailureKind =
  | "limit"
  | "wall"
  | "tool"
  | "idle"
  | "overloaded"
  | "timeout"
  | "pool"
  | "cancel"
  | "other";

/** 우리가 던지는 타입 오류 → 종류. 문장을 바꿔도 분류가 안 흔들린다. */
const FAILURE_KIND_BY_NAME: Readonly<Record<string, FailureKind>> = {
  WorkerTimeoutError: "wall",
  ToolHangError: "tool",
  IdleTimeoutError: "idle",
  TurnTimeoutError: "timeout",
  WorkerCancelledError: "cancel",
};

export const failureKind = (raw: string, errorName?: string): FailureKind => {
  const byName = errorName === undefined ? undefined : FAILURE_KIND_BY_NAME[errorName];
  if (byName !== undefined) return byName;
  if (isRateLimited(raw)) return "limit";
  // 영어(현행) · 한국어(2026-10-05 이전 원문 — 기록에 남아 있다).
  if (/wall-clock time limit|wall-clock 상한|매니저 처리 시간 초과/i.test(raw)) return "wall";
  if (/\bTool '.*' didn't respond within|tool-hang|도구 .*(안 끝나|응답하지 않아)/i.test(raw)) return "tool";
  if (/idle timeout|first timeout|유휴 타임아웃/i.test(raw)) return "idle";
  if (/server_is_overloaded|overloaded/i.test(raw)) return "overloaded";
  if (/timeout|timed out|time limit|시간 초과/i.test(raw)) return "timeout";
  if (/model pool (chain )?is empty|모든 어댑터 실패|모델 풀(?: 체인)?이 비어/i.test(raw)) return "pool";
  if (/cancel|취소/i.test(raw)) return "cancel";
  return "other";
};

/** 로그 줄의 분류 라벨(`[job-failed] … 분류=`). */
const FAILURE_LOG_LABEL: Readonly<Record<FailureKind, string>> = {
  wall: "wall-clock상한",
  tool: "도구상한",
  idle: "유휴(무응답)",
  limit: "사용량한도",
  overloaded: "백엔드과부하",
  cancel: "취소",
  timeout: "기타",
  pool: "기타",
  other: "기타",
};

export const classifyFailure = (raw: string, errorName?: string): string =>
  FAILURE_LOG_LABEL[failureKind(raw, errorName)];

/**
 * 매니저 실패/타임아웃 — 원인 기록. `completedReport` = 실패 전에 완성된 본 보고(마무리 실패, 2026-10-31) — **원결과 칸**(`result`)에 둔다.
 * ★원오류(`error`)와 섞지 않는다 — 분류·통지·조회가 각자 제 칸을 읽는다(완료 보고 복구 설계 §4-1). 상태는 그대로 `failed`(«실패는 실패로»).
 */
export const markFailed = (jobId: string, error: string, errorName?: string, completedReport?: string): void => {
  const job = jobs.get(jobId);
  if (job === undefined) return;
  // 취소는 terminal·sticky (U-I4 개정 2026-07-17) — 늦게 도착한 실패가 사용자 취소를
  // 못 뒤집는다. worker 경로는 onWorkerComplete 의 existing?.status==="cancelled" 가드와
  // 중복이나 무해; agent 직접호출(agent-registry.ts) 경로엔 이 가드가 유일 방어선이다.
  if (job.status === "cancelled") return;
  job.status = "failed";
  job.error = error;
  if (errorName !== undefined) job.errorName = errorName;
  if (completedReport !== undefined && completedReport !== "") job.result = completedReport;
  job.finishedAt = Date.now();
  // ★실패를 **로그만으로 진단할 수 있게** (2026-08-12, 사용자: "확실하게 로그를 심어보자").
  //  종전엔 실패가 이벤트·DB 로만 남아, 원격 기계(외부 설치본은 접속 불가)에서 신고가 오면
  //  "무슨 에러였나" 를 추론으로 다뤄야 했다. 한 줄에 **판정 재료**를 싣는다.
  console.error(
    `[job-failed] '${job.label}' (${job.kind}:${jobId}) — ${Math.round(
      (job.finishedAt - job.startedAt) / 1000,
    )}s 실행 후 실패 · 분류=${classifyFailure(error, errorName)} · thread=${job.threadKey} · 원인=${error.slice(0, 300)}` +
      // 본문은 찍지 않는다 — 길이만(로그는 진단면이지 결과 보관소가 아니다).
      (job.result !== undefined ? ` · 본보고=${job.result.length}자 보존` : ""),
  );
  // 상태·원오류·원결과(있으면)를 **한 UPDATE** 로(2026-10-31 §4-2). 원오류는 빈 문자열이어도 쓴다 — «기록 이전 판» 과 가른다.
  persistFinish(jobId, "failed", job.finishedAt, {
    errorText: error,
    ...(job.result !== undefined ? { resultText: job.result } : {}),
    ...(errorName !== undefined ? { errorName } : {}),
  });
  dropCheckinEvidence(jobId);
  pruneTerminalJobsSafe(); // 터미널 전이 — worker_jobs 캡(P1).
  publishWorkerLifecycle("worker.failed", job, { error, ...(errorName !== undefined ? { errorName } : {}), task: job.task });
  dispatchSubagentStopHook(job, "failed", error); // Phase 1.1 — agent kind 만(no-op for worker).
};

/**
 * 매니저 취소 마킹 — 사용자 명시 취소(타임아웃과 구분, 별도 status). worker_jobs DB
 * status 는 TEXT 라 자유. 통지 문구는 onWorkerComplete 가 status 로 분기.
 */
/**
 * **연쇄 취소** 사유 — 사용자가 이 잡을 직접 고른 게 아니라, 위가 끊겨서 같이 끊긴 것.
 *
 * ★알림 판정에 쓴다. 사용자는 매니저 **하나**를 중지했는데 그 밑 자식 수만큼 알림이 오면
 *  안 된다(실측: 자식 2 → 알림 3번). `wait:false` 이전엔 서브가 완료 통지를 안 타서
 *  1번이었으므로 이건 회귀다. 부모의 알림 하나가 그 사건 전체를 설명한다.
 *
 * ★문자열을 손으로 비교하지 않게 상수로 둔다 — 사유 문구를 고치면 알림이 조용히 늘어난다.
 */
/**
 * 정체 판정으로 점검이 끊은 잡의 사유.
 *
 * ★`CASCADE_CANCEL_REASONS` 에 **같이 넣는다** — 그 목록의 뜻은 "연쇄" 가 아니라
 *  *"완료 경로가 따로 통지하지 말 것"* 이다(사용자가 이미 아는 사실이라서). 정체 중단도
 *  같다: 점검이 **자기 손으로 보고**하고, 그 보고엔 완료 경로가 못 담는 것(왜 끊었는지 ·
 *  재개할지 소환자가 고르라는 안내)이 들어간다. 두 곳이 각자 말하면 한 사건에 알림이 둘이다.
 */
export const STALL_CANCEL_REASON = "점검에서 정체로 판정돼 중단됨";

export const CASCADE_CANCEL_REASONS = [
  "상위 작업이 취소됨",
  "상위 대화가 중단됨",
  STALL_CANCEL_REASON,
] as const;

/** 이 잡이 **연쇄로** 취소됐나(사용자가 직접 고른 게 아니라). */
export const isCascadeCancelled = (job: {
  status: WorkerJobStatus;
  error?: string;
}): boolean =>
  job.status === "cancelled" &&
  job.error !== undefined &&
  (CASCADE_CANCEL_REASONS as readonly string[]).includes(job.error);

export const markCancelled = (jobId: string, reason: string): void => {
  const job = jobs.get(jobId);
  if (job === undefined) return;
  job.status = "cancelled";
  job.error = reason;
  job.finishedAt = Date.now();
  persistSafe("markCancelled", () =>
    updateWorkerJobStatus(jobId, "cancelled", job.finishedAt!),
  );
  dropCheckinEvidence(jobId);
  pruneTerminalJobsSafe(); // 터미널 전이 — worker_jobs 캡(P1).
  publishWorkerLifecycle("worker.cancelled", job, { error: reason, task: job.task });
};

/**
 * 보고 억제 권리 하나 — **호출마다 새 객체**다(같은 소환자의 중첩 대기도 서로 다른 토큰).
 *
 * ★2026-10-23 (외부 GPT 검토 P1~P3 · [설계](../../docs/decisions/2026-10-23-join-owner-claim-fix.md)). 종전엔 jobId 집합 하나라
 *  ①누가 기다리는지 안 봐서 **소환자가 아닌 대기**(형제 매니저의 관찰)가 소환자 보고를 막았고(실사례: 메인 대화 완료 보고 누락)
 *  ②해제가 jobId 로 지워 **남이 얻은 권리**까지 풀었고 ③취소된 대기도 시한까지 권리를 쥐었다.
 *  그래서 권리를 «호출이 쥔 토큰» 으로 바꾸고, 그 호출의 취소 신호를 함께 든다 — abort 된 토큰은 그 순간부터 권리가 아니다.
 */
export type JoinClaim = { readonly jobId: string; readonly signals: readonly AbortSignal[] };

const claimLive = (c: JoinClaim): boolean => !c.signals.some((s) => s.aborted);

/**
 * 이 잡의 결과를 합류로 받겠다고 권리를 건다 — **직속 소환자의 대기만**.
 *
 * ★대기자 좌표는 호출 문맥(`parentInput.threadKey`)에서만 온다 — 도구 인자가 아니다. 그대로의 좌표로 비교한다:
 *  최상위 세션으로 환원하면 같은 세션의 형제 매니저가 같아져 ①이 다시 열린다. 권리가 없어도 기다려 결과를 받는 건 된다(관찰).
 * 이미 끝난 잡 · 이미 취소된 대기 → 권리 없음(`undefined`) — 그때는 재주입이 이미 갔거나 가야 한다.
 */
export const claimJobJoin = (
  jobId: string,
  waiterThreadKey: string | undefined,
  signals: readonly AbortSignal[] = [],
): JoinClaim | undefined => {
  const job = jobs.get(jobId);
  if (job === undefined || job.status !== "running") return undefined;
  if (typeof waiterThreadKey !== "string" || waiterThreadKey === "" || job.threadKey !== waiterThreadKey) return undefined;
  const claim: JoinClaim = { jobId, signals: [...signals] };
  if (!claimLive(claim)) return undefined;
  const set = joinClaims.get(jobId) ?? new Set<JoinClaim>();
  set.add(claim);
  joinClaims.set(jobId, set);
  return claim;
};

/** 살아 있는 권리가 있나 — `deliverCompletion` ⓪이 배달을 **보류할지** 판정한다(취소된 토큰은 세지 않는다). */
export const isJobJoined = (jobId: string): boolean => {
  for (const c of joinClaims.get(jobId) ?? []) if (claimLive(c)) return true;
  return false;
};

/**
 * 그 호출이 쥔 권리 **하나만** 푼다 — `wait_for_worker` 핸들러의 `finally` 가 부른다(어떤 경로로 끝나든).
 *
 * ★`handedOff` = 그 호출이 이 잡의 최종 결과를 **살아 있는 채로 반환했나**. 보류된 배달은 그때만 버린다.
 *  못 넘겼으면(취소·예외·시한 «진행 중» 기록) 살아 있는 권리가 더 없을 때 **종전 소환자 보고 경로**로 보낸다 —
 *  이 집합은 **결과를 잃지 않는 쪽으로** 실패해야 한다(2026-09-03 P-B 를 «취소된 합류» 까지 넓힌 것).
 * ★보류분은 첫 await 전에 **동기적으로 꺼낸다** — 겹친 두 해제가 같은 결과를 두 번 보내지 못한다.
 */
export const releaseJobJoin = (claim: JoinClaim | undefined, opts: { handedOff: boolean }): void => {
  if (claim === undefined) return;
  const set = joinClaims.get(claim.jobId);
  if (set !== undefined) {
    set.delete(claim);
    if (set.size === 0) joinClaims.delete(claim.jobId);
  }
  const parked = parkedCompletions.get(claim.jobId);
  if (parked === undefined) return;
  if (opts.handedOff) parked.handedOff = true;
  if (isJobJoined(claim.jobId)) return; // 아직 넘겨받을 수 있는 대기가 있다 — 그 호출이 정한다.
  parkedCompletions.delete(claim.jobId);
  void closeParkedCompletion(parked);
};

/**
 * 잡이 끝날 때까지 **프로세스 안에서** 기다린다 — 모델 왕복 0.
 *
 * ★폴링이지만 **토큰이 안 든다.** 대안(`list_workers` 를 모델이 반복 호출)은 폴링 한 번마다
 *  프롬프트 한 벌(82KB)을 다시 싣는다 — 그게 이 도구를 만든 이유다.
 * ★시한이 **반드시** 있어야 한다: 자식이 안 끝나면 부모 턴을 영원히 붙잡는다.
 *  종전 `wait:true` 경로가 `SUBAGENT_TIMEOUT_MS` 를 쓰므로 같은 값을 기본으로 둔다.
 */
/**
 * 합류에 쓸 **유한 시한**을 고른다 — 순수 함수(검사가 기다리지 않고 확인할 수 있게).
 *
 * ★**무한을 받지 않는다** (2026-09-03 P-A). 무한이면 시한 분기가 영원히 거짓이 되고,
 *  그러면 «시한 초과 → 선점 해제» 라는 **유일한 자동 복구**가 안 돈다(P-B). 호출부 하나가
 *  실수로 `SUBAGENT_TIMEOUT_MS`(기본 `Infinity`)를 넘겨도 여기서 막힌다.
 * ★순수로 뺀 이유는 **검사 가능성**이다 — 안 그러면 «무한이 유한으로 떨어지나» 를 확인하려고
 *  회귀가 10분을 기다린다(실제로 그렇게 만들었다가 스위트를 멈춰 세웠다).
 */
export const resolveJoinTimeoutMs = (ms: number | undefined): number =>
  ms !== undefined && Number.isFinite(ms) && ms >= 0 ? ms : JOIN_WAIT_TIMEOUT_MS;

export const awaitJobOutcome = async (
  jobId: string,
  timeoutMs: number,
  pollMs = 200,
  signals: readonly AbortSignal[] = [],
  /**
   * 깨우기 조건(2026-10-25, `notify_owner` 설계 §5.3) — 참이 되면 잡이 아직 돌아도 그 순간 상태로 돌아온다(≤ `pollMs`).
   *  합류가 «기다리는 동안 소환자 앞 작업자 알림» 을 보려고 넘긴다. 미지정 = 종전 그대로.
   */
  wake?: () => boolean,
): Promise<WorkerJobRecord | undefined> => {
  // ★권리를 **건드리지 않는다** (2026-10-23) — 종전엔 완료·시한에서 jobId 로 지워 관찰자의 대기가 소환자의 권리를 풀었다(P2).
  //  해제는 권리를 얻은 호출의 몫이다(`releaseJobJoin`). 시한 초과·취소면 running 그대로 반환한다(호출자가 «진행 중» 으로 보고).
  const deadline = Date.now() + resolveJoinTimeoutMs(timeoutMs);
  for (;;) {
    const job = jobs.get(jobId);
    if (job === undefined) return undefined; // 모르는 잡 — 호출자가 «없음» 으로 보고한다.
    if (job.status !== "running") return job;
    if (Date.now() >= deadline || signals.some((s) => s.aborted)) return job;
    if (wake?.() === true) return job;
    // 폴 간격을 기다리되 취소되면 바로 깬다(취소된 턴을 시한까지 붙잡지 않는다).
    await new Promise<void>((resolve) => {
      const wake = (): void => {
        clearTimeout(timer);
        for (const s of signals) s.removeEventListener("abort", wake);
        resolve();
      };
      const timer = setTimeout(wake, pollMs);
      for (const s of signals) s.addEventListener("abort", wake, { once: true });
    });
  }
};

export const getJob = (jobId: string): WorkerJobRecord | undefined =>
  jobs.get(jobId);

/**
 * 조회용 잡 — 메모리(런타임 진실) 또는 재시작·정리 뒤의 저장 행. 조회 도구·대시보드 단건이 쓴다(2026-10-31 완료 보고 복구 §4-3).
 * ★진행 중 판정·취소·합류엔 쓰지 마라 — 그쪽 근거는 메모리다(끝난 저장 행을 섞으면 «목록에 없는 running = 끝남» 판정이 무너진다).
 */
export interface ReadableJob {
  /** 마지막 턴 시작의 모델·강도 — 메모리 잡만(`WorkerJobRecord.effort`). */
  effort?: { model: string; reasoning?: string; at: number };
  /** 실행 기록(요청 프로필·토큰 합계·완료 턴 모델·폴백) — 메모리 잡만. 저장 행엔 없다(없으면 «미확인», `formatRunInfo`). */
  run?: { modelTier?: string; usage?: JobUsage; trace?: RunTrace };
  jobId: string;
  label: string;
  kind: WorkerJobKind;
  status: PersistedJobStatus;
  threadKey: string;
  startedAt: number;
  finishedAt?: number;
  task?: string;
  /** 원결과 — 저장 행이면 저장 상한까지. */
  result?: string;
  error?: string;
  errorName?: string;
  /** 저장 상한으로 앞부분만 남았다(저장 행일 때만) — 앞 `kept`/전체 `total` 단위. */
  resultCapped?: { kept: number; total: number };
  errorCapped?: { kept: number; total: number };
  /** 본문 저장 이전 판 또는 종료 본문 저장 실패 — «없음» 이 아니라 사유를 말해야 한다. */
  bodyPredates?: boolean;
  /** 저장 행에서 읽었다(메모리에 없음 — 재시작·정리 뒤). */
  fromStore: boolean;
  /** 통지 전달 상태 — **정본은 표 하나**라 메모리에 있는 잡도 표에서 읽는다(PK 한 번). 행이 없거나 못 읽으면 없음. */
  notice?: { state?: NoticeState; session?: string; attempts?: number; at?: number };
}

const noticeOfRow = (r: PersistedWorkerJob): NonNullable<ReadableJob["notice"]> => ({
  ...(r.noticeState !== undefined ? { state: r.noticeState } : {}),
  ...(r.noticeSession !== undefined ? { session: r.noticeSession } : {}),
  ...(r.noticeAttempts !== undefined ? { attempts: r.noticeAttempts } : {}),
  ...(r.noticeAt !== undefined ? { at: r.noticeAt } : {}),
});

const cappedOf = (text: string | undefined, total: number | undefined): { kept: number; total: number } | undefined =>
  text !== undefined && total !== undefined && text.length < total ? { kept: text.length, total } : undefined;

export const getJobForRead = (jobId: string): ReadableJob | undefined => {
  const m = jobs.get(jobId);
  if (m !== undefined) {
    let notice: ReadableJob["notice"];
    try {
      const r = getWorkerJobNotices([jobId]).get(jobId);
      if (r !== undefined) notice = noticeOfRow(r);
    } catch {
      /* 전달 상태만 못 읽는다 — 조회는 나간다 */
    }
    return {
      ...(notice !== undefined ? { notice } : {}),
      jobId: m.jobId,
      label: m.label,
      kind: m.kind ?? "worker",
      status: m.status,
      threadKey: m.threadKey,
      startedAt: m.startedAt,
      ...(m.finishedAt !== undefined ? { finishedAt: m.finishedAt } : {}),
      task: m.task,
      ...(m.result !== undefined ? { result: m.result } : {}),
      ...(m.error !== undefined ? { error: m.error } : {}),
      ...(m.errorName !== undefined ? { errorName: m.errorName } : {}),
      // 카드 강도 — 재연결 뒤 끝난 잡을 단건으로 복구할 때도 마지막 턴의 모델·강도가 선다(GPT D-R1 #2). 메모리에 있을 때만(영속 안 함).
      ...(m.effort !== undefined ? { effort: { ...m.effort } } : {}),
      run: {
        ...(m.modelTier !== undefined && m.modelTier !== "" ? { modelTier: m.modelTier } : {}),
        ...(m.usage !== undefined ? { usage: { ...m.usage, ...(m.usage.summary !== undefined ? { summary: { ...m.usage.summary } } : {}) } } : {}),
        ...(m.runTrace !== undefined ? { trace: { ...m.runTrace, doneModels: [...m.runTrace.doneModels] } } : {}),
      },
      fromStore: false,
    };
  }
  let row: ReturnType<typeof getWorkerJobRow>;
  try {
    row = getWorkerJobRow(jobId);
  } catch (e) {
    console.error(`worker-jobs: 저장 행 조회 실패(${jobId}): ${e instanceof Error ? e.message : String(e)}`);
    return undefined;
  }
  if (row === undefined) return undefined;
  // 종료 기록은 done 이면 원결과, failed 면 원오류를 **반드시** 쓴다(빈 문자열이어도) — 둘 다 비면 이전 판 또는 본문 저장 실패다.
  const predates =
    (row.status === "done" && row.resultText === undefined) ||
    (row.status === "failed" && row.errorText === undefined && row.resultText === undefined);
  const resultCapped = cappedOf(row.resultText, row.resultChars);
  const errorCapped = cappedOf(row.errorText, row.errorChars);
  return {
    jobId: row.jobId,
    label: row.label,
    kind: row.kind,
    status: row.status,
    threadKey: row.threadKey,
    startedAt: row.startedAt,
    ...(row.finishedAt !== null ? { finishedAt: row.finishedAt } : {}),
    ...(row.resultText !== undefined ? { result: row.resultText } : {}),
    ...(row.errorText !== undefined ? { error: row.errorText } : {}),
    ...(row.errorName !== undefined ? { errorName: row.errorName } : {}),
    ...(resultCapped !== undefined ? { resultCapped } : {}),
    ...(errorCapped !== undefined ? { errorCapped } : {}),
    ...(predates ? { bodyPredates: true } : {}),
    fromStore: true,
    notice: noticeOfRow(row),
  };
};

/**
 * **단건 조회의 소유 판정** — 이 대화가 띄웠거나(목록 `listChildJobs` 와 같은 `threadKey` 일치) 이 대화로 보고된 작업(`notice.session`)만 읽는다.
 * ★뒤의 갈래: 소환자가 먼저 끝난 자식의 종료 보고는 소유 세션으로 환원돼 거기서 재전달·회수 안내가 그 id 를 가리킨다(`jobSessionLabel`) —
 *  그 대화가 안내대로 원문을 읽을 수 있어야 한다. 전달 상태를 못 읽었으면(`notice` 없음) 앞 갈래만 남는다(닫힌 쪽).
 */
export const isJobReadableBy = (job: ReadableJob, threadKey: string): boolean =>
  threadKey !== "" && (job.threadKey === threadKey || job.notice?.session === threadKey);

/**
 * **단건 실행 요약** — `read_worker_result(run_info)` 가 붙인다(2026-12-19 #46 둘째 항목).
 * ★관측한 것만 말한다: 요청 프로필 · 마지막 턴에 건 모델(`effort`) · 완료 턴 기록의 모델(`runTrace`)을 각각 따로 —
 *  마지막 모델 하나로 전체 실행이나 폴백을 추정하지 않는다. 미보고는 0 으로 쓰지 않고 «미보고» 로, 미보고가 섞인 합계는 «하한» 으로 밝히고
 *  캐시는 완전히 보고된 때만 합계를 낸다(적중률은 내지 않는다 — 대시보드 `setJobUsage` 와 같은 완전성 규칙). 자식 작업 비용은 그 잡의 몫이라 넣지 않는다.
 * ★원오류·본문은 싣지 않는다 — 실패는 분류(`failureKind`)만. 저장 행엔 실행 기록이 없으니 «미확인».
 */
export const formatRunInfo = (job: ReadableJob): string => {
  const end =
    job.status === "running" ? "아직 진행 중 — 아래는 지금까지의 관측"
    : job.status === "done" ? "완료"
    : job.status === "failed" ? `실패 · 오류 유형 ${failureKind(job.error ?? "", job.errorName)}`
    : job.status === "cancelled" ? "중지"
    : "데몬 재시작으로 추적 중단 · 실행 결과 불명";
  const lines = ["실행 정보(관측 기록 기준 · 자식 작업 비용 제외):", `· 종료: ${end}`];
  if (job.run === undefined) {
    lines.push("· 모델·폴백·사용량: 미확인 — 실행 기록은 실행 중 메모리에만 있어 재시작·정리 뒤의 저장본에는 없습니다.");
    return lines.join("\n");
  }
  const { modelTier, usage: u, trace: t } = job.run;
  const e = job.effort;
  lines.push(
    `· 요청 프로필: ${modelTier ?? "기록 없음"} · 마지막 턴에 건 모델: ` +
      (e === undefined ? "관측 없음" : `${e.model}${e.reasoning !== undefined ? `(강도 ${e.reasoning})` : ""}`),
  );
  lines.push(
    t === undefined || (t.doneModels.length === 0 && t.doneModelMissing === 0)
      ? "· 완료 턴 기록의 모델: 완료 턴 없음"
      : `· 완료 턴 기록의 모델: ${t.doneModels.length > 0 ? t.doneModels.join(", ") + (t.moreModels === true ? " 외" : "") : "없음"}` +
          ` · 마지막 완료 턴: ${t.lastDone ?? "모델 미보고"}` +
          (t.doneModelMissing > 0 ? ` · 모델 미보고 완료 턴 ${t.doneModelMissing}회` : ""),
  );
  // ★`hasFallback` 은 **같은 풀 안** 다음 후보 시도만 말한다 — 프로필 간 전환(`runRegionA` 체인)은 따로 기록되지 않는다(검토 i1).
  //  그래서 «미발생» 은 실패 시도가 하나도 관측되지 않았을 때만, 실패가 있었는데 풀 안 전환이 0 이면 «미확인».
  const failed = u?.unreportedFailedAttempts ?? 0;
  const fallbacks = t?.fallbacks ?? 0;
  lines.push(
    t === undefined
      ? "· 폴백: 미확인 — 관측된 완료 턴·실패 시도 없음"
      : fallbacks > 0
        ? `· 폴백: 발생 — 실패 뒤 다음 후보 시도 최소 ${fallbacks}회 관측`
        : failed > 0
          ? `· 폴백: 미확인 — 실패 시도 ${failed}회 뒤 같은 풀 안 다음 후보 시도는 관측 0, 프로필 간 전환은 기록되지 않음`
          : "· 폴백: 미발생 — 관측된 실패 시도 0",
  );
  const turns = u?.turns ?? 0;
  const missingTurns = u?.unreportedTurns ?? 0;
  const missingRequests = u?.unreportedRequests ?? 0;
  const cancelled = u?.unreportedCancelledAttempts ?? 0;
  const cancelledNote = cancelled > 0 ? ` · 중지된 시도 ${cancelled}회의 사용량 미확인` : "";
  // 판정은 기록한 관측 사실(보고된 요청 수)로 한다 — 토큰 값으로 가르면 입력 0·출력 양수나 명시 0·0 수신분이 «관측 없음» 이 된다.
  //  보고된 요청은 완료 턴의 보고분 + 실패·중지 시도에서 완료된 요청이다. 완료 턴이 없어도 후자가 있으면 아래 하한 줄로 낸다.
  const callsUnknown = u?.requestsUnknownTurns ?? 0;
  if (u === undefined || (turns === 0 && u.requests === 0 && callsUnknown === 0)) {
    lines.push(`· 사용량: 완료 턴 0 — 관측 없음${failed > 0 ? ` · 실패 시도 ${failed}회의 사용량 미확인` : ""}${cancelledNote}`);
  } else if (u.requests === 0 && callsUnknown === 0 && u.inputTokens <= 0) {
    lines.push(
      `· 사용량: 완료 턴 ${turns}회 모두 미보고 — 토큰 합계 없음(0 이 아님)` +
        (missingRequests > 0 ? ` · 전송 시도 ${missingRequests}회의 사용량 미확인` : "") +
        (failed > 0 ? ` · 실패 시도 ${failed}회의 사용량 미확인` : "") +
        cancelledNote,
    );
  } else {
    const gaps = [
      missingTurns > 0 ? `사용량 미보고 턴 ${missingTurns}회` : "",
      missingRequests > 0 ? `사용량 미확인 전송 시도 ${missingRequests}회` : "",
      failed > 0 ? `사용량 미확인 실패 시도 ${failed}회` : "",
      cancelled > 0 ? `사용량 미확인 중지된 시도 ${cancelled}회` : "",
    ].filter((g) => g !== "");
    const cacheComplete = u.unreportedCacheTurns === 0 && gaps.length === 0;
    const fromUnfinished = u.unfinishedAttemptRequests ?? 0;
    lines.push(
      `· 사용량${gaps.length > 0 ? `(하한 — 미포함: ${gaps.join(" · ")})` : ""}: 턴 ${turns}회 · API 호출 ` +
        `${callsUnknown === 0 ? `${u.requests}회` : u.requests === 0 ? "수 미확인" : `${u.requests}회 이상(수 미확인 턴 ${callsUnknown}회)`}` +
        `${fromUnfinished > 0 ? `(실패·중지 시도에서 완료된 요청 ${fromUnfinished}회 포함)` : ""} · ` +
        `입력 ${u.inputTokens} · 출력 ${u.outputTokens} 토큰 · ` +
        (cacheComplete ? `캐시 ${u.cachedTokens} 토큰` : "캐시: 미보고가 있어 합계·적중률을 내지 않음"),
    );
  }
  const s = u?.summary;
  if (s !== undefined && s.executions > 0) {
    lines.push(
      s.unreported === s.executions && s.inputTokens === 0 && s.outputTokens === 0
        ? `· 별도 요약 실행 ${s.executions}회(본 작업 합계와 별도): 사용량 미확인`
        : `· 별도 요약 실행 ${s.executions}회(본 작업 합계와 별도${s.unreported > 0 ? ` · 하한 — ${s.unreported}회 사용량 미확인` : ""}): ` +
            `입력 ${s.inputTokens} · 출력 ${s.outputTokens} 토큰`,
    );
  }
  return lines.join("\n");
};

export interface ListJobsOpts {
  /** 진행 중만 (status==="running"). 미지정 = 전체. */
  runningOnly?: boolean;
  /** 최근 N개 (startedAt 내림차순). 미지정 = 전체. */
  limit?: number;
  /**
   * **이 세션이 띄운 잡만** (잡 좌표는 원 세션으로 환원 — 손자 포함).
   *
   * ★왜 필요한가 (2026-07-29 사용자 신고): 잡 레코드에는 띄운 세션의 threadKey 가
   *  처음부터 실려 있는데 **읽는 쪽이 그걸 안 썼다.** 그래서 `list_workers` 가 전 세션의
   *  잡을 돌려줬고, 메인 비서는 다른 세션에서 도는 general 매니저를 보고 "이전 매니저가 실행
   *  중" 이라고 판단했다. 게다가 비서는 자기 세션 id 조차 몰라(컨텍스트 블록에 없었다)
   *  남의 것인지 구분할 수단도 없었다. 미지정 = 전체(대시보드·브리지는 전역이 맞다).
   */
  ownerThreadKey?: string;
}

/**
 * 잡 좌표(`worker:`/`agent:<jobId>`)를 **원 세션 threadKey** 로 환원. 이미 세션 키면 그대로.
 *
 * ★서버가 환원한다 (2026-07-28). 서브에이전트의 threadKey 는 자기를 띄운 *부모 잡 좌표*라
 *  세션 키가 아니다. 종전엔 대시보드가 자기 화면에 렌더된 카드 지도만 보고 부모를 거슬러
 *  올라갔는데, 그 지도는 부분집합이라(부모 카드가 안 그려졌거나 replay 창 밖이면 없음)
 *  환원 실패 → "소속 미상" → 미상을 노출로 처리해 **다른 세션에서도 진행 중으로 보였다**
 *  (사용자 신고 2회). 여기 `jobs` 는 런타임 진실 소스(전체)라 환원이 정확하다.
 *
 * 부모 체인을 따라 올라가며(서브에이전트가 서브에이전트를 띄운 경우) 자기참조·순환은 끊는다.
 * 못 찾으면 ""(미상) — 호출자가 정책을 정한다. jobs 는 수십 개 규모라 조회 비용 무시.
 */
/**
 * **직속 소환자**의 jobId — 이 좌표에서 도는 것을 누가 띄웠나. 세션이 띄웠으면 `undefined`.
 *
 * ★필드가 아니라 **파생**이다. 잡이 실행되는 좌표(`worker:<부모>` / `agent:<부모>`)가 곧
 *  부모 기록이므로, `parentJobId` 컬럼을 따로 두면 같은 사실의 두 번째 소유자가 생겨
 *  갈릴 수 있다(손으로 관리하는 목록과 같은 부류). 규약을 읽는 자리를 하나로 모은다 —
 *  종전엔 `resolveOwnerThreadKey`·`directChildJobs` 가 **같은 정규식을 각자** 갖고 있었다.
 */
export const parentJobIdOf = (threadKey: string): string | undefined => {
  if (typeof threadKey !== "string") return undefined;
  const m = /^(?:worker|agent):(.+)$/.exec(threadKey);
  return m === null ? undefined : m[1];
};

// ─── 잡 토큰 합계 (2026-09-23) ─────────────────────────────────────────────────
//
// ★채팅 턴은 머리에 `↓입력 · N회 · 캐시 % · ↑출력` 을 달지만 백그라운드 잡은 **아무 데도**
//  안 보였다 — 메인 턴 숫자엔 매니저 몫이 안 들어가고, 잡 카드엔 칸이 없었다. 그런데
//  매니저 한 턴이 메인의 두 배를 넘게 먹는다(dev 실측: 턴당 평균 158만 vs 70만, 49회
//  반복에 814만). 가장 비싼 자리가 가장 안 보였다.
// ★합계는 **서버가 든다.** 화면이 SSE 로 더하면 새로고침 뒤 replay 창(50)만큼만 남아
//  **거짓 합계**가 된다. 그래서 여기서 더하고 목록·종료 이벤트로 내보낸다.
// ★턴 경계마다 `llm.turn_done` 하나 — 스티어·자동 이어가기로 한 잡이 여러 턴을 돌아도
//  빠짐없이 센다(버스는 동기라 러너가 `worker.done` 을 내기 전에 이미 더해져 있다).

/** 한 잡의 토큰 합계. `unreportedTurns` 가 0 이 아니면 합계는 **하한**이다(거짓 완결 금지). */
export interface JobUsage {
  turns: number;
  /** API 호출 수 — 도구 루프 반복의 합. */
  requests: number;
  inputTokens: number;
  cachedTokens: number;
  outputTokens: number;
  /** 사용량을 보고하지 않은 턴 수(어댑터 미보고). */
  unreportedTurns: number;
  /** 입력은 보고했지만 캐시 사용량은 보고하지 않은 턴. */
  unreportedCacheTurns: number;
  /** 사용량을 알 수 없는 실패 시도. 완료 턴·관측 요청 수와 별도로 센다. */
  unreportedFailedAttempts?: number;
  /** 취소로 끝나 사용량이 보고되지 않은 시도(`llm.turn_cancelled`). 실패가 아니라 폴백 판정엔 안 쓴다. */
  unreportedCancelledAttempts?: number;
  /** 실패·취소로 끝난 시도 안에서 **완료돼 사용량을 보고한** 요청 수 — 위 합계·`requests` 에 포함됐다(시도 자체는 미확인). */
  unfinishedAttemptRequests?: number;
  unreportedRequests?: number;
  /** 가장 최근 턴에 실제로 보낸 추론 강도 — 잡 카드의 모델 배지 옆에 붙는다(없으면 표시 없음). */
  reasoning?: string;
  /** 그 강도를 보낸 모델 — 화면이 현재 모델과 짝일 때만 강도를 붙인다(폴백 뒤 다른 모델에 붙지 않게). */
  reasoningModel?: string;
  /** 토큰은 받았지만 모델 호출 수를 모르는 턴·시도(외부 실행기의 턴 합계) — `requests` 에 넣지 않는다. */
  requestsUnknownTurns?: number;
  /** 별도 요약 실행. 위 본 작업 합계와 합치지 않는다. */
  summary?: { executions: number; inputTokens: number; outputTokens: number; unreported: number };
}

const summaryExecutions = new WeakMap<object, Set<string>>();

/**
 * 실패·취소로 끝난 시도가 실어 온 **완료된 요청**의 보고 사용량을 합계에 더한다. 형식이 하나라도 틀리면 통째로 버린다
 *  (부분합을 만들지 않는다 — 그 시도는 어차피 «미확인» 으로 남는다). 캐시가 빠진 요청이 있으면 캐시 합계는 미보고로 둔다.
 */
const addReceivedUsage = (u: JobUsage, raw: unknown): void => {
  if (!Array.isArray(raw) || raw.length === 0) return;
  const n = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
  if (!raw.every((e) => e !== null && typeof e === "object" && n((e as RequestUsageEntry).inputTokens) && n((e as RequestUsageEntry).outputTokens))) return;
  const entries = raw as RequestUsageEntry[];
  // 시도 합계 하나(외부 실행기)는 요청 수가 아니다 — 호출 수를 모르는 턴으로 센다.
  const known = entries.filter((e) => e.turnTotal !== true).length;
  if (known < entries.length) u.requestsUnknownTurns = (u.requestsUnknownTurns ?? 0) + 1;
  u.requests += known;
  if (known > 0) u.unfinishedAttemptRequests = (u.unfinishedAttemptRequests ?? 0) + known;
  u.inputTokens += entries.reduce((sum, e) => sum + e.inputTokens, 0);
  u.outputTokens += entries.reduce((sum, e) => sum + e.outputTokens, 0);
  if (entries.every((e) => n(e.cachedTokens))) u.cachedTokens += entries.reduce((sum, e) => sum + (e.cachedTokens ?? 0), 0);
  else u.unreportedCacheTurns += 1;
};

/** 턴 하나를 그 좌표의 잡에 더한다. 모르는 좌표·잡이면 무시. */
export const recordJobTurnUsage = (payload: Record<string, unknown>): void => {
  const tk = payload.threadKey;
  if (typeof tk !== "string") return;
  const id = parentJobIdOf(tk);
  if (id === undefined) return;
  const job = jobs.get(id);
  if (job === undefined) return;
  const u = (job.usage ??= {
    turns: 0, requests: 0, inputTokens: 0, cachedTokens: 0, outputTokens: 0, unreportedTurns: 0, unreportedCacheTurns: 0,
  });
  u.turns += 1;
  // 최근 턴의 강도 — 없으면 지운다(그 턴은 강도를 안 보냈다: 옛 강도를 계속 싣지 않는다). 짝 모델도 같이.
  if (typeof payload.reasoning === "string" && payload.reasoning !== "") {
    u.reasoning = payload.reasoning;
    if (typeof payload.model === "string" && payload.model !== "") u.reasoningModel = payload.model;
    else delete u.reasoningModel;
  } else {
    delete u.reasoning;
    delete u.reasoningModel;
  }
  const missingRequests = payload.unreportedRequests;
  if (typeof missingRequests === "number" && Number.isSafeInteger(missingRequests) && missingRequests > 0)
    u.unreportedRequests = (u.unreportedRequests ?? 0) + missingRequests;
  // ★턴 실비용은 발행자가 고른 `spend` 를 **읽기만** 한다(`turn-spend.ts`) — 여기서 층을
  //  다시 고르면 채팅 줄과 잡 합계가 다른 규칙으로 센다.
  const s = payload.spend as Partial<TurnSpend> | undefined | null;
  const ok = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0;
  // 입력 0 은 미보고가 아니다 — `turnSpend` 는 보고 근거(요청 원장)가 있을 때만 0 을 낸다(자리값 0 은 `spend` 자체가 없다).
  if (s === undefined || s === null || !ok(s.input)) {
    u.unreportedTurns += 1;
    return;
  }
  if (s.requestsUnknown === true) u.requestsUnknownTurns = (u.requestsUnknownTurns ?? 0) + 1;
  else u.requests += ok(s.requests) ? s.requests : 1;
  u.inputTokens += s.input;
  if (ok(s.cached)) u.cachedTokens += s.cached;
  else u.unreportedCacheTurns += 1;
  u.outputTokens += ok(s.output) ? s.output : 0;
};

/** 턴 시작 하나를 그 좌표의 잡의 «현재 모델·강도» 로 — 모델이 없으면(모름) 건드리지 않는다 · 더 옛 시각이면 무시. */
const recordJobEffort = (payload: Record<string, unknown>, at: number): void => {
  const id = typeof payload.threadKey === "string" ? parentJobIdOf(payload.threadKey) : undefined;
  const job = id === undefined ? undefined : jobs.get(id);
  const model = typeof payload.model === "string" ? payload.model.trim() : "";
  if (job === undefined || model === "" || (job.effort !== undefined && job.effort.at > at)) return;
  job.effort = { model, ...(typeof payload.reasoning === "string" && payload.reasoning !== "" ? { reasoning: payload.reasoning } : {}), at };
};

/** 완료 턴의 보고 모델·실패 뒤 다음 모델 시도를 그 좌표의 잡에 — 모르는 좌표·잡이면 무시. */
const recordJobRunTrace = (type: "llm.turn_done" | "llm.turn_error", payload: Record<string, unknown>): void => {
  const id = typeof payload.threadKey === "string" ? parentJobIdOf(payload.threadKey) : undefined;
  const job = id === undefined ? undefined : jobs.get(id);
  if (job === undefined) return;
  const t = (job.runTrace ??= { doneModels: [], lastDone: null, doneModelMissing: 0, fallbacks: 0 });
  if (type === "llm.turn_error") {
    if (payload.hasFallback === true) t.fallbacks += 1;
    return;
  }
  const model = typeof payload.model === "string" ? payload.model.trim() : "";
  if (model === "") {
    t.doneModelMissing += 1;
    t.lastDone = null;
    return;
  }
  t.lastDone = model;
  if (t.doneModels.includes(model)) return;
  if (t.doneModels.length < RUN_TRACE_MODEL_CAP) t.doneModels.push(model);
  else t.moreModels = true;
};

let usageLedgerOn = false;
/** 합계 구독 — 멱등, 첫 잡 등록 때 켠다(버스는 싱글턴). 점검 시계와 따로 둔다(점검은 꺼질 수 있다). */
const ensureUsageLedger = (): void => {
  if (usageLedgerOn) return;
  usageLedgerOn = true;
  getEventBus().subscribe((ev) => {
    if (ev.type !== "llm.turn_done" && ev.type !== "llm.turn_error" && ev.type !== "llm.turn_cancelled" && ev.type !== "llm.auxiliary_usage" && ev.type !== "llm.turn_meta") return;
    const p = ev.payload as Record<string, unknown> | undefined;
    if (p === undefined) return;
    // 이 턴의 모델·강도(보낼 값으로 시작해 상대가 실제 값을 알려 주면 그것 — `turn-meta.ts`). 턴 끝(`turn_done`)은 쓰지 않는다 — 거기 모델은
    //  SDK 가 보고한 응답 식별자라 요청 별칭과 다를 수 있다(GPT D-R1 #1). 요약 실행·실패 시도도 안 바꾼다.
    if (ev.type === "llm.turn_meta") { recordJobEffort(p, ev.ts); return; }
    if (ev.type === "llm.turn_done" || ev.type === "llm.turn_error") recordJobRunTrace(ev.type, p);
    if (ev.type === "llm.turn_done") recordJobTurnUsage(p);
    else {
      const id = typeof p.threadKey === "string" ? parentJobIdOf(p.threadKey) : undefined;
      const job = id === undefined ? undefined : jobs.get(id);
      if (job === undefined) return;
      const u = (job.usage ??= {
        turns: 0, requests: 0, inputTokens: 0, cachedTokens: 0, outputTokens: 0,
        unreportedTurns: 0, unreportedCacheTurns: 0,
      });
      if (ev.type === "llm.auxiliary_usage") {
        if (p.purpose !== "summary" || typeof p.executionId !== "string") return;
        let seen = summaryExecutions.get(job);
        if (seen === undefined) { seen = new Set(); summaryExecutions.set(job, seen); }
        if (seen.has(p.executionId)) return;
        seen.add(p.executionId);
        const prior = u.summary ?? { executions: 0, inputTokens: 0, outputTokens: 0, unreported: 0 };
        const valid = (n: unknown): n is number => typeof n === "number" && Number.isSafeInteger(n) && n >= 0;
        const inputKnown = valid(p.inputTokens), outputKnown = valid(p.outputTokens);
        u.summary = {
          executions: prior.executions + 1,
          inputTokens: prior.inputTokens + (inputKnown ? p.inputTokens as number : 0),
          outputTokens: prior.outputTokens + (outputKnown ? p.outputTokens as number : 0),
          unreported: prior.unreported + (p.ok === true && inputKnown && outputKnown ? 0 : 1),
        };
        return;
      }
      // 실패·취소 전에 이미 완료된 요청의 보고 사용량은 더한다 — 시도 자체는 아래에서 계속 «미확인» 으로 센다(하한).
      addReceivedUsage(u, p.requestUsageEntries);
      if (ev.type === "llm.turn_cancelled") {
        u.unreportedCancelledAttempts = (u.unreportedCancelledAttempts ?? 0) + 1;
        return;
      }
      u.unreportedFailedAttempts = (u.unreportedFailedAttempts ?? 0) + 1;
    }
  });
};

// ─── 잡 점검(check-in) — **증거를 모아 소환자에게 넘긴다** (2026-08-22) ─────────────
//
// ★두 번 뒤집힌 자리다. ①원래는 wall-clock **kill** 이었다(2시간이면 죽인다). ②그걸
//  "죽이지 않고 침묵을 보고" 로 바꿨다. ③그런데 그것도 여전히 **코어가 판정**하고 있었다 —
//  `침묵 2회 = 죽인다` 는 정적 규칙을 내가 새로 만든 것이고, 그건 사용자가 소환자에게
//  맡기라고 한 판단을 코드가 가로챈 것이다([[feedback_capability_not_routing]]).
//
//  사용자: *"시간제한을 걸으라는 건 소환자가 소환 대상이 별문제가 없는지 확인해보는
//  시간이면 어떨까"* · *"재개는 소환자가 선택"* · *"감사 주체는 언제나 소환자"*.
//
// ★그리고 **침묵은 '잘 돌고 있는지'의 답이 아니다.** 그건 기계가 움직이는지만 본다:
//   · 3시간짜리 정상 도구 → 조용하다 → 정체로 **오판**
//   · 같은 일을 반복하는 런어웨이 → 시끄럽다 → 건강하다고 **오판**(이 레포가 겪은 사고다)
//  그래서 여기서는 판정하지 않는다. **증거를 모아서 넘긴다** — 무슨 도구를 몇 번 썼나,
//  지금 진행 중인 도구가 있나(있으면 몇 분째), 마지막 산출물이 뭔가, 얼마나 조용한가.
//  긴 도구 오판도 휴리스틱 면제 없이 사라진다: 증거에 "Bash 3시간째 진행 중" 이 실리면
//  소환자가 읽고 "정상, 계속" 이라고 판단한다. 추측하던 것을 **보여주고 판단시킨다**.
//
// ★자동 종료가 남는 자리는 하나다: **판단할 소환자가 아무도 없을 때.** 매니저도 없고
//  (배달 실패) 완전 침묵인 채로 두 주기가 지나면 그건 "애매" 가 아니라 "아무도 안 거두는
//  잡" 이라 근거가 선다. 그 외에 죽이는 수단은 소환자에게 있다(`cancel_worker`).

/** 한 주기 동안 그 잡이 무엇을 했나 — 점검이 넘기는 **증거**. */
interface CheckinEvidence {
  /** 이번 주기의 도구 활동 건수(phase start+end 각각 1건이라 실제 도구 수의 ~2배). */
  toolEvents: number;
  /** 이번 주기의 텍스트 산출 건수. */
  textEvents: number;
  /** 마지막으로 본 도구 이름. */
  lastTool?: string;
  /**
   * 아직 안 끝난 도구 — **호출 단위** 키(`seq`, 없으면 이름 폴백) → `{tool, at}`.
   *
   * ★종전엔 **도구 이름**으로 키잉했다. 그러면 같은 도구를 병렬로 부를 때(흔하다) 하나만
   *  끝나도 항목이 통째로 지워져 `inFlight` 가 빈다 — 실측: `Bash` 2개 중 1개 종료 →
   *  `inFlight=[]`. 그 결과 점검 증거에 **"이번 주기에 아무 활동도 없었습니다"** 가 실려
   *  소환자에게 가고, 소환자는 **돌고 있는 자식을 취소한다.**
   *  이 릴리스의 전제가 "판정 말고 증거를 넘긴다" 인데 그 증거가 조용히 거짓이었다.
   *  `seq` 는 어댑터가 도구 start/end 를 잇는 호출 식별자다(claude `timing.seq`,
   *  codex `callIdToSeq`) — 그게 곧 호출의 정체다.
   */
  inFlight: Map<string, { tool: string; at: number; detail?: string }>;
  /** 마지막 활동 시각. */
  lastActivityAt: number;
  /**
   * 모델이 `update_todos` 로 적은 최신 할 일 — 작업 카드의 «📋 2/5 · 지금 · 다음» 재료 (2026-10-12 사용자: «LLM 없이 지금 뭘 하는지»).
   * 모델이 이미 쓴 구조화 필드라 추가 호출·문장 해석 0. 쓸지는 모델 판단이라 없는 작업이 더 많다(그땐 안 그린다).
   */
  todos?: ReadonlyArray<{ content: string; status: string; activeForm?: string }>;
  /** 그 할 일이 마지막으로 적힌 시각 — 진행 알림이 «그 구간에 갱신 없음(낡음)» 을 가른다(2026-10-23). 이월한다. */
  todosAt?: number;
  /**
   * 마지막 진행 알림 이후 **성공한** 파일 쓰기·커밋 — 종료 이벤트에서 센다(2026-10-23, 운영 인스턴스 실사례: 커밋 셋이 있었는데 요약이
   *  «진행 없음» — 커밋 호출은 최근 행동 40개 밖으로 밀렸고 명령 줄은 잘렸다). 알림을 보내면 0으로. 이월한다.
   */
  outputsSinceProgress?: ProgressOutputs;
  /** 최근 도구 행동(바운드 `PROGRESS_RECENT_CAP`) — 진행 알림의 원료(`job-progress.ts`). 점검 주기가 바뀌어도 **이월**한다. */
  recent: ProgressAction[];
  /** 마지막 진행 알림 시각 — 없으면 잡 시작부터 잰다. 이월한다. */
  lastProgressAt?: number;
  /**
   * **실제** 마지막 활동 시각 — 활동 구독만 민다. `lastActivityAt` 은 무활동 점검이 같은 보고를 반복하지 않으려고 now 로 미는
   * 앵커라(의미가 둘), 진행 알림의 «N째 새 활동 없음» 이 그걸 읽으면 실제보다 짧게 나왔다(2026-10-14 재검토 P1). 이월한다.
   */
  lastRealActivityAt?: number;
  /** 마지막 진행 알림 이후 활동(도구·텍스트)이 있었나 — 알림을 보내면 내린다. 이월한다. */
  activeSinceProgress?: boolean;
  /**
   * 마지막 진행 알림 이후 **오류로 끝난 도구 호출 수** — 종료 이벤트에서 센다(2026-10-14 아스트라 검토). 최근 행동 목록(40개)의
   * 오류 표시로 세면 ①알림 전에 시작해 알림 뒤 실패한 호출 ②목록에서 밀려난 실패가 사라졌다. 알림을 보내면 0으로. 이월한다.
   */
  errorsSinceProgress?: number;
  /** 다음 점검까지 미룬 시각(주기 계산 기준). */
  lastCheckinAt: number;
  /** 점검 회차. */
  rounds: number;
}

const evidence = new Map<string, CheckinEvidence>();

/**
 * 잡이 터미널(done/failed/cancelled)로 가면 증거를 버린다.
 *
 * ★없으면 샌다 (2026-08-23 발견). 종전엔 지우는 곳이 자동 종료 경로 하나뿐이었고, 틱은
 *  `running` 잡만 훑으니 끝난 잡의 항목을 다시 볼 일이 없었다. 유일한 정리 시점이
 *  `stopCheckinScanner` 의 `clear()` 인데 그건 **돌고 있는 잡이 0** 이어야 온다 — 잡이
 *  끊이지 않는 인스턴스에선 영영 안 온다. `jobs` 맵엔 `pruneTerminalJobsSafe` 캡이 있는데
 *  이쪽만 없었다([[project_hotpath_bound_preserve_record]] — 바운드 없는 자리는 결국 샌다).
 *  dev 는 잡이 띄엄띄엄이라 자주 clear 돼 안 드러났고, 회귀 프로브도 짧아 못 잡았다.
 *
 * ★터미널 전이 **단일 지점**(`pruneTerminalJobsSafe` 옆)에 붙인다 — 마킹 함수마다 따로
 *  적으면 넷째가 생길 때 빠진다.
 */
const dropCheckinEvidence = (jobId: string): void => {
  evidence.delete(jobId);
};

/** 잡 등록 시 증거 레코드를 연다 — 점검 기준 시각 = 잡 시작. */
const seedCheckinEvidence = (jobId: string, startedAt: number): void => {
  evidence.set(jobId, freshEvidence(startedAt));
};

const freshEvidence = (now: number): CheckinEvidence => ({
  toolEvents: 0,
  textEvents: 0,
  inFlight: new Map(),
  recent: [],
  lastActivityAt: now,
  lastCheckinAt: now,
  rounds: 0,
});

/** 점검 시계 — 잡이 하나라도 돌 때만 산다(유휴 타이머 0). */
let checkinTimer: ReturnType<typeof setInterval> | undefined;
/** 활동 구독 해제자 — 시계와 생명주기를 같이 한다. */
let activityUnsub: (() => void) | undefined;

/**
 * 점검 틱 간격 — 주기의 1/4(최소 1s, 최대 60s). 주기 자체로 틱하면 최대 2배까지 늦게
 * 발견하므로 잘게 본다. unref 라 프로세스 종료를 막지 않는다.
 */
const checkinTickMs = (): number =>
  Math.max(1_000, Math.min(60_000, Math.floor(asFiniteTimeoutMs(JOB_CHECKIN_INTERVAL_MS) / 4)));

/** 증거를 사람이·모델이 읽는 한 문단으로. 판정 문장은 **넣지 않는다**(그건 소환자 몫). */
const describeEvidence = (job: WorkerJobRecord, ev: CheckinEvidence, now: number): string => {
  const lines: string[] = [];
  lines.push(`· 시작 이후: ${formatDurationKo(now - job.startedAt)}`);
  lines.push(
    `· 마지막 활동 이후: **${formatDurationKo(now - ev.lastActivityAt)}** (점검 주기 ${formatDurationKo(JOB_CHECKIN_INTERVAL_MS)})`,
  );
  lines.push(
    `· 직전 주기 활동: 도구 이벤트 ${ev.toolEvents}건 · 텍스트 ${ev.textEvents}건`,
  );
  if (ev.lastTool !== undefined) lines.push(`· 마지막 도구: \`${ev.lastTool}\``);
  if (ev.inFlight.size > 0) {
    const items = [...ev.inFlight.values()]
      .map((f) => `\`${f.tool}\`(${formatDurationKo(now - f.at)}째)`)
      .join(", ");
    lines.push(`· **진행 중인 도구**: ${items} — 안 끝났을 뿐 멈춘 게 아닐 수 있습니다`);
  } else if (ev.toolEvents === 0 && ev.textEvents === 0) {
    lines.push(`· **이번 주기에 아무 활동도 없었습니다**`);
  }
  return lines.join("\n");
};

/**
 * **도는 소환자 매니저**의 jobId — 직속 소환자가 잡이고 지금 돌면 그 id, 아니면 `undefined`(세션이거나 소환자가 끝남).
 * ★점검(`deliverCheckin`)과 작업자 알림(`notify_owner`)이 **같은 판정**을 쓴다(설계 §5.2 «판단을 두 벌 두지 않는다»).
 */
const runningSummonerJobId = (job: { threadKey: string }): string | undefined => {
  const id = parentJobIdOf(job.threadKey);
  return id !== undefined && jobs.get(id)?.status === "running" ? id : undefined;
};

/**
 * 도는 소환자 매니저의 지시 채널에 **시스템 글**을 넣는다 — 점검·알림 공용(설계 §5.2). ★`resetStallClock:false` 가 이 함수의 이유다:
 *  시스템 독백이 부모의 점검 시계를 밀면 굳은 부모가 영원히 안 죽는다(2026-08-23 2R F2). 시계를 미룰 권리는 판단을 준 쪽(`steer_worker`)에만.
 *  안 닿으면(`absent`·`closed`) 호출자가 **소유 세션으로 올린다** — 그다음 갈래(점검=메인 턴 await·raw / 알림=수신함+줄 선 턴)는 각자다.
 */
const steerRunningSummoner = (parentId: string, msg: SteeringInput): "delivered" | "closed" | "absent" =>
  steerJob(parentId, msg, { resetStallClock: false });

/** 보고 좌표를 **소유 세션**으로 환원한 잡 — 소환자가 세션이면 그대로. 점검·알림 공용. */
const ownerReportJob = (job: WorkerJobRecord): WorkerJobRecord => {
  const owner = resolveOwnerThreadKey(job.threadKey);
  return owner !== "" && owner !== job.threadKey ? { ...job, threadKey: owner } : job;
};

/**
 * 소환자가 **메인 비서(세션)** 일 때 넣는 합성 턴 — 점검과 작업자 알림이 같이 쓴다(설계 §5.2, 2026-10-25 공유로 뽑음).
 * `reportJob` 은 소유 세션으로 환원한 잡이다(`ownerReportJob`). 점검은 `beforeTurn` 없이 종전과 같은 값으로 부른다.
 */
const summonerTurnMessage = (
  reportJob: WorkerJobRecord,
  text: string,
  turnOrigin: "worker-checkin" | "worker-notice",
  beforeTurn?: () => string | null,
): IncomingMessage => {
  //  ★"그 배관을 쓴다" 고 적어놓고 **실제로는 안 썼다** (2026-08-23 2라운드 F1) — 종전엔 넉 장만 넘기고 `as never` 로 눌러
  //   ⓐ점검 전문이 «사용자가 친 말» 로 영속 ⓑ`msg.reply` 가 없어 모델 판단이 버려짐 ⓒraw 로 세 번 알림. 계약을 눌러 끄지 말고 **채운다**.
  const dest = destForJob(reportJob);
  // 귀속은 완료 재주입과 같은 규칙으로 싣는다(이 턴의 답에 답글을 달아도 그 세션으로).
  const reinjectReply = reacquireReply(dest, {
    observe: false,
    originThreadKey: notifySessionThreadKey(reportJob.threadKey),
    ...jobSessionLabel(reportJob.threadKey),
  });
  // 세션-정체성 정규화 — 완료 재주입(`onWorkerComplete`)과 같은 규칙(`jobTurnSession`). 없으면 telegram發 잡의
  // 합성 턴이 사용자 실세션과 다른 정체성으로 돌아 resume/transcript 가 갈린다.
  const presenter = optionsPresenterFor(dest.channel, dest.target ?? null, reportJob.threadKey, jobSessionLabel(reportJob.threadKey).labelSession); // 고른 값은 물어본 스레드로
  return {
    channel: reportJob.channel,
    channelUserId: reportJob.channelUserId,
    threadKey: reportJob.threadKey,
    ...jobTurnSession(reportJob, dest),
    // ★`synthetic: true` 가 두 가지를 동시에 닫는다: ①관측 발행 스킵(가짜 "나" 버블) ②`steerable(msg)` 가 false — 없으면 이 턴이
    //  사용자의 **진행 중 턴에 끼어드는** steering 메시지가 된다(F1b). 그러면 «사용자가 마침 턴 중인가» 로 갈려 비결정적이다.
    synthetic: true,
    // ★출처 표식 — 진단 전용 (2026-09-21). `synthetic` 만으로는 완료 재주입과 구분되지 않는다. 요청엔 안 실린다.
    turnOrigin,
    receivedAt: Date.now(),
    reply: reinjectReply,
    // ★이 턴의 답도 같은 좌표로 나간다 — 중복 차단 대상.
    replyTarget: { channel: dest.channel, target: dest.target ?? null },
    // 이 턴의 사람 도달 좌표 = 잡의 보고 좌표 — 완료 재주입과 같은 규칙(`turnReachOf`).
    ...turnReachOf(reportJob),
    // 선택지도 같은 좌표로(완료 재주입과 같은 처방 — 없으면 «함께 보낼 채널» 에만 간다).
    ...(presenter !== undefined ? { presentOptions: presenter } : {}),
    ...(beforeTurn !== undefined ? { beforeTurn } : {}),
    // ★작업자 알림 턴만 **사용자 보고 기본 생략**(2026-11-01 — docs/decisions/2026-11-01-notify-owner-report-contract.md §3-1).
    //  점검(`worker-checkin`)은 대상이 아니다(사용자 미결 U-B). 허용은 이 한 줄이 정한다 — 빼면 알림 턴이 지금의 전달로 돌아간다(롤백 자리).
    ...(turnOrigin === "worker-notice" ? { reportDefault: "omit" as const } : {}),
    text,
  };
};

/**
 * 점검 한 건을 **소환자에게** 넘긴다 — 직속 소환자가 먼저, 없으면 위로.
 *
 * ★사용자 지적: *"1회차 무활동을 측정했다는 건 그 측정한 주체가 소환자인 거잖아."* 그래서
 *  배달도 소환 관계를 탄다. 처음엔 전역 스캐너가 사용자에게 직접 쐈는데, 그러면 `worker:<id>`
 *  좌표가 미배달로 떨어지거나 남의 집 사정이 사용자에게 간다.
 *
 * @returns **판단할 소환자**(도는 매니저 또는 메인 비서)가 받았으면 true.
 *          아무도 못 받으면(핸들러 부재·재주입 실패 → raw 직행) false.
 *
 * ★이 값의 뜻을 오해하면 안 된다 (2026-08-23 적대 검토 F3). false 는 "아무도 판단할 수
 *  없다" 가 **아니다** — 사용자가 직접 시킨 백그라운드 작업은 부모가 세션이라 **항상**
 *  false 이고(가장 흔한 경로), 그건 사람이 보고를 받았다는 뜻이다. 종전엔 이 값을 그대로
 *  자동 종료 조건으로 써서, 사용자에게 "판단해 주세요" 라고 물어놓고 두 주기 뒤
 *  **"판단을 넘길 소환자도 없었습니다"** 라며 죽였다 — 방금 물어본 상대에게 하는 거짓말이다.
 */
const deliverCheckin = async (
  job: WorkerJobRecord,
  body: string,
): Promise<boolean> => {
  const parentId = runningSummonerJobId(job);
  if (parentId !== undefined) {
    {
      // ★`resetStallClock: false` — 이건 **개입이 아니라 시스템 독백**이다 (2026-08-23
      //  2라운드 F2). 종전엔 배달 성공이 곧 부모의 `stallReports=0` + 앵커 리셋이라,
      //  자식이 하나라도 붙어 있으면 **부모의 무활동 시계가 영구히 0에 고정**됐다(실측:
      //  자식 있으면 5주기 내내 parent stall=0 / 없으면 2주기에 정리). 굳은 매니저 +
      //  굳은 자식 조합이 그물을 통째로 빠져나갔다. 시계를 미룰 권리는 **판단을 준 쪽**
      //  (`steer_worker` 도구)에만 있다.
      const r = steerRunningSummoner(parentId, { text: body, raw: body, ts: Date.now() });
      if (r === "delivered") {
        console.log(
          `worker-jobs: '${job.label}' 점검을 소환자 매니저 ${parentId} 에게 전달 — 다음 model-call 경계에서 판단`,
        );
        return true;
      }
      console.warn(
        `worker-jobs: '${job.label}' 점검을 소환자 ${parentId} 에게 못 넣음(${r}) — 상위로 올린다`,
      );
    }
  }
  // ② 소환자가 **메인 비서**면 메인 비서에게 (2026-08-23 사용자 지적으로 고침).
  //
  //  ★"세션이 띄운 잡은 말 그대로 메인 비서가 소환자 아니야?" — 맞다. `run_in_background`
  //   를 부른 게 그 비서다. 그런데 종전엔 이 경로가 `notifyJobOwner`(LLM 미경유 raw)로
  //   **사용자에게 직행**해서, 자기가 띄운 잡의 점검을 정작 소환자가 보지 못했다.
  //   "감사 주체는 언제나 소환자" 라는 원칙이 이 자리에서만 깨져 있었다.
  //  완료 통지(`onWorkerComplete`)가 이미 같은 판단을 한다 — done 은 메인 재주입, 실패는
  //  raw 직행. 점검도 그 배관을 그대로 쓴다(새 경로 0).
  const reportJob = ownerReportJob(job);
  // ★완료 통지는 `delivered` 를 추적해 **raw 안전망**을 건다. 점검엔 그게 없다 — 일부러다. 점검은 "계속 둘 만하면 아무 말도
  //  안 해도 된다" 가 설계이므로 침묵이 정상이고, 안전망을 걸면 소환자가 침묵을 택할 때마다 사용자에게 raw 가 나간다.
  //  (종전엔 `delivered` 플래그와 래퍼가 있었지만 읽는 곳이 없었다 — 2026-08-23 3라운드에 없앴다.)
  const handler = mainHandler;
  if (handler !== undefined) {
    try {
      await handler(
        summonerTurnMessage(
          reportJob,
          `[백그라운드 작업 점검] 당신이 띄운 작업의 상태입니다. 그대로 옮기지 말고, 맥락을 ` +
            `아는 당신이 판단해 **필요할 때만** 당신 인격으로 알리세요 — 계속 둘 만하면 아무 말도 ` +
            `안 해도 됩니다. 그만둘 값이면 \`cancel_worker\`, 방향을 바꿀 거면 \`steer_worker\` ` +
            `(지시를 주면 점검 시계가 초기화됩니다).\n\n${body}`,
          "worker-checkin",
        ),
      );
      return true; // 메인 비서가 판단 중 — 코어는 안 죽인다.
    } catch (e) {
      console.error(
        `worker-jobs: 점검 재주입 실패 (job='${job.label}' ${job.jobId}): ${
          e instanceof Error ? e.message : String(e)
        }`,
      );
    }
  }
  // ③ 메인 핸들러조차 없다(부팅 전·재주입 실패) → raw 안전망. 여기까지 오면 판단할 상대가
  //    **실제로** 없다는 뜻이라, 자동 종료 판정의 입력이 된다.
  // ★배달 실패는 여기서 흡수한다 — 던지면 바깥(점검 주기)의 자동 종료 판정을 통째로 건너뛴다(10-20: 래퍼가 «못 보냄» 을 던지게 되면서).
  try {
    await notifyJobOwner(reportJob, body);
  } catch (e) {
    console.error(`worker-jobs: 점검 raw 통지 실패 (job='${reportJob.label}' ${reportJob.jobId}): ${e instanceof Error ? e.message : String(e)}`);
  }
  return false;
};

/**
 * 한 틱 — 주기가 된 잡마다 **증거를 모아 소환자에게 넘긴다.** 잡이 없으면 시계를 끈다.
 *
 * 여기서 하는 판정은 딱 하나뿐이고 그것도 좁다: 완전 침묵 + 판단할 소환자 없음 + 2주기 →
 * 종료. 나머지는 전부 소환자가 정한다.
 */
/**
 * **진행 알림** — 사용자 대화가 띄운 최상위 매니저가 오래 돌 때, 주기마다 사용자에게만 1방향으로(`job-progress.ts`).
 * ★매니저·메인 컨텍스트엔 아무것도 넣지 않는다(steering·재주입 없음). ★요약을 만드는 사이 잡이 끝나면 **버린다** — 완료 알림 뒤에
 *  진행 알림이 도착하는 역전을 막는다. ★설정(`jobs.progressNotice`)은 매번 새로 읽는다 — 끄기·간격 변경이 재시작 없이 반영.
 */
const maybeSendProgress = (job: WorkerJobRecord, ev: CheckinEvidence, now: number): void => {
  if (job.kind !== "worker" || !job.detached || !isUserConversationThread(job.threadKey)) return;
  const cfg = readProgressNoticeSettings();
  if (!cfg.enabled) return;
  const since = ev.lastProgressAt ?? job.startedAt;
  // 진행 중인 도구가 있으면 그것도 «활동 중» 이다 — 긴 Bash 하나만 도는 잡이 첫 알림 뒤 조용해지던 것(2026-10-14 적대 검토 P1).
  const inFlight = [...ev.inFlight.values()].map((f) => ({ tool: f.tool, at: f.at }));
  const active = ev.activeSinceProgress === true || inFlight.length > 0;
  if (!isProgressDue({ now, since, activeSince: active, intervalMs: cfg.intervalMinutes * 60_000 })) return;
  ev.lastProgressAt = now; // 요약을 기다리는 동안 같은 잡이 다시 걸리지 않게 먼저 민다.
  ev.activeSinceProgress = false;
  const errors = ev.errorsSinceProgress ?? 0;
  ev.errorsSinceProgress = 0;
  const outputs = ev.outputsSinceProgress;
  ev.outputsSinceProgress = undefined;
  // 내부 알림 본문은 소환자가 판단해 전달한다. 진행 보고용 사본에서만 상세를 빼고 원본 기록은 보존한다.
  const actions = actionsSince(ev.recent, since).map((a) => {
    if (!/^(?:mcp__.+__)?(?:notify_owner|request_owner_intervention)$/.test(a.tool)) return a;
    const { detail, ...action } = a;
    return action;
  });
  void (async (): Promise<void> => {
    const composed = await composeProgressNotice({
      errors,
      now,
      lastActivityAt: ev.lastRealActivityAt ?? job.startedAt,
      inFlight,
      jobId: job.jobId,
      name: job.label,
      task: job.task,
      elapsedMs: now - job.startedAt,
      actions,
      todos: ev.todos,
      ...(ev.todosAt !== undefined ? { todosAt: ev.todosAt } : {}),
      since,
      ...(outputs !== undefined ? { outputs } : {}),
      language: readLocale() === "ko" ? "한국어" : "English",
    });
    if (composed === null) {
      console.log(`[job-progress] '${job.label}' (${job.jobId}) — 도구 행동 없음(글만) · 진행 중 도구 없음 → 보내지 않음`);
      return;
    }
    const { text, summarized } = composed;
    if (jobs.get(job.jobId)?.status !== "running") {
      console.log(`[job-progress] '${job.label}' (${job.jobId}) — 요약 사이 종료돼 버림`);
      return;
    }
    console.log(
      `[job-progress] '${job.label}' (${job.jobId}) 행동 ${actions.length} · 오류 ${errors} · ` +
        `${summarized ? "요약" : "기계"} · ${text.length}자 · thread=${job.threadKey}`,
    );
    // ★시스템 통지로 보낸다 — 비서의 답이 아니다(2026-10-14 아스트라 검토: 표식이 없어 기록에 일반 답처럼 남았다).
    //  무진전 재시도 알림과 같은 길(`deliverOutbound` notice:true). 완료·실패 보고(`notifyJobOwner`)는 그대로 둔다.
    const dest = destForJob(job);
    await deliverOutbound({
      channel: dest.channel,
      target: dest.target ?? null,
      text,
      label: "worker",
      notice: true,
      observeThreadKey: notifySessionThreadKey(job.threadKey),
      ...jobSessionLabel(job.threadKey),
    });
  })().catch((e: unknown) => {
    console.error(`[job-progress] '${job.label}' (${job.jobId}) 알림 실패: ${e instanceof Error ? e.message : String(e)}`);
  });
};

const checkinTick = (nowArg?: number): void => {
  // 시계는 인자 없이 부른다(setInterval). 검사만 시각을 넣는다 — 10분 이상 간격을 실시간으로 기다리지 않으려고.
  const now = nowArg ?? Date.now();
  const running = [...jobs.values()].filter((j) => j.status === "running");
  if (running.length === 0) {
    stopCheckinScanner();
    return;
  }
  if (!Number.isFinite(JOB_CHECKIN_INTERVAL_MS)) return; // 점검 꺼짐(env=off).
  for (const job of running) {
    let ev = evidence.get(job.jobId);
    if (ev === undefined) {
      // 재시작 복구 등으로 레코드가 없으면 지금부터 센다(오탐 0 — 곧바로 점검하지 않는다).
      ev = freshEvidence(now);
      evidence.set(job.jobId, ev);
      continue;
    }
    // ★마감의 기준은 **마지막 활동**이지 마지막 점검이 아니다 (2026-08-23 사용자 결정).
    //  점검 시점으로 잡으면 잘 돌고 있는 잡도 주기마다 깨운다 — 그리고 소환자가 매니저면
    //  그 보고가 steering 큐로 들어가 **하던 일을 끊는다**(알림이 아니라 개입이 된다).
    //  정상 작업을 시계로 죽이는 걸 없앴는데 정상 작업의 흐름을 시계로 끊으면 같은 부류다.
    //  활동이 있으면 마감이 계속 밀리므로 **건강한 잡은 점검에 아예 안 걸린다.**
    //  사용자: *"잘 돌고 있는 상황을 이상하게 판단하면 안 되잖아 … 문제가 없으면 마지막
    //  시간 기준으로 다시 잡을 수 있는 거 아니야?"*
    if (now - ev.lastActivityAt < JOB_CHECKIN_INTERVAL_MS) {
      // ★건강한 잡 — 무활동 점검 대신 **진행 알림**(주기가 됐고 그 사이 활동이 있을 때만). 같은 틱에 점검과 겹치지 않는다.
      maybeSendProgress(job, ev, now);
      continue;
    }

    ev.rounds += 1;
    const silent = ev.toolEvents === 0 && ev.textEvents === 0 && ev.inFlight.size === 0;
    const detail = describeEvidence(job, ev, now);
    const kindLabel = job.kind === "agent" ? "서브에이전트" : "매니저";
    const name = job.kind === "agent" ? (job.agentName ?? job.label) : job.label;

    job.lastActivityAt = ev.lastActivityAt;
    job.stallReports = silent ? (job.stallReports ?? 0) + 1 : 0;
    // 다음 주기 시작 — 카운터만 접고 진행 중 도구는 **이월**한다(아직 안 끝났으므로).
    // ★앵커(`lastActivityAt`)는 **now 로 민다**. 안 그러면 조용한 잡이 매 틱마다 조건을
    //  다시 만족해 같은 보고를 60초마다 쏟는다(배경소음). 실제 활동이 오면 구독이
    //  다시 갱신하므로 정보를 잃지도 않는다.
    const carried = new Map(ev.inFlight);
    const next = freshEvidence(now);
    next.inFlight = carried;
    next.rounds = ev.rounds;
    next.lastTool = ev.lastTool;
    next.recent = ev.recent;
    next.lastProgressAt = ev.lastProgressAt;
    next.activeSinceProgress = ev.activeSinceProgress;
    next.lastRealActivityAt = ev.lastRealActivityAt;
    next.errorsSinceProgress = ev.errorsSinceProgress;
    next.outputsSinceProgress = ev.outputsSinceProgress;
    // 할 일도 이월한다 — 빠지면 점검 한 번 뒤 작업 카드 📋 와 진행 알림의 할 일 줄이 다음 update_todos 까지 사라졌다(2026-10-14 적대 검토 P1).
    next.todos = ev.todos;
    next.todosAt = ev.todosAt;
    evidence.set(job.jobId, next);

    console.log(
      `[job-checkin] '${job.label}' (${job.kind}:${job.jobId}) ${ev.rounds}회차 · ` +
        `도구 ${ev.toolEvents} 텍스트 ${ev.textEvents} 진행중 ${ev.inFlight.size} · ` +
        `무활동 ${formatDurationKo(now - ev.lastActivityAt)} · thread=${job.threadKey}`,
    );

    void (async (): Promise<void> => {
      const body =
        `🔎 **점검** — ${kindLabel} \`${name}\` 가 ${formatDurationKo(now - job.startedAt)} 돌고 있습니다 (${ev.rounds}회차).\n` +
        `작업: ${job.task.slice(0, 200)}\n${detail}\n` +
        `계속 둘지, 지시를 더 줄지, 그만둘지(\`cancel_worker\`) 판단해 주세요.\n` +
        `그대로 두고 계속 조용하면 다음 점검에서 중단합니다 — **지시를 한 번 주면 그 시계가 초기화됩니다.**`;
      const summonerJudging = await deliverCheckin(job, body);

      // ★자동 종료 조건 (2026-08-23 적대 검토 F3 으로 고침).
      //  ①완전 침묵 ②**돌고 있는 매니저가 판단 중이 아님** ③N주기.
      //
      //  ★②의 뜻이 바뀌었다. 종전엔 "소환자 없음" 으로 읽고 사람에게 올라간 경우까지
      //   포함시켰는데, 사용자가 직접 시킨 작업은 부모가 세션이라 **항상** 그 경우다 —
      //   즉 가장 흔한 경로에서 자동 종료가 무장돼 있었고, "판단을 넘길 소환자도
      //   없었습니다" 라는 **거짓 문구**까지 나갔다(방금 그 사람에게 물어봤으면서).
      //   이제 매니저가 자기 턴에서 판단 중이면 코어는 안 죽이고, 그 외엔 죽이되
      //   **사실대로 말한다**(누가 없어서가 아니라 그동안 아무 일도 없어서).
      //  ★사용자가 개입하면(`steer_worker`) 카운터가 리셋된다 — 아래 `steerJob` 참조.
      //   종전엔 "계속 둬" 라고 답해도 되돌릴 수단이 없었다.
      if (
        !summonerJudging &&
        silent &&
        (job.stallReports ?? 0) >= STALL_KILL_AFTER_CHECKINS &&
        job.status === "running"
      ) {
        const quietMs = (job.stallReports ?? 0) * JOB_CHECKIN_INTERVAL_MS;
        const quiet = formatDurationKo(quietMs);
        console.warn(
          `[job-checkin] '${job.label}' (${job.jobId}) — 완전 침묵 ${job.stallReports}주기(${quiet}) → **자동 종료**`,
        );
        cancelDescendants(job.jobId, new Set([job.jobId]));
        markCancelled(job.jobId, STALL_CANCEL_REASON);
        const hook = cancelHooks.get(job.jobId);
        if (hook !== undefined) hook();
        evidence.delete(job.jobId);
        // 사용자에게 바로 가는 통지(LLM 무경유) — 서버 고정 문구라 카탈로그(사용자 언어)로.
        await notifyJobOwner(
          job,
          translate(job.kind === "agent" ? "srv.job.stalledStopped.agent" : "srv.job.stalledStopped.manager", {
            name,
            quiet: formatDuration(quietMs),
            task: job.task.slice(0, 200),
          }),
        );
      }
    })().catch((e: unknown) => {
      console.error(
        `worker-jobs: 점검 처리 실패 (job='${job.label}' ${job.jobId}): ${
          e instanceof Error ? e.message : String(e)
        }`,
      );
    });
  }
};

/** 점검 시계 기동 — 멱등. 첫 잡 등록 때 불린다. */
const startCheckinScanner = (): void => {
  if (checkinTimer !== undefined) return;
  if (!Number.isFinite(JOB_CHECKIN_INTERVAL_MS)) return; // 점검 꺼짐 — 시계 자체를 안 만든다.
  activityUnsub = getEventBus().subscribe((ev) => {
    // 할 일 — 활동 시각은 같은 호출의 llm.activity 가 민다(여기선 목록만 둔다). 상한 50 — 모델이 쓰는 목록이라 바운드.
    if (ev.type === "todo.update") {
      const t = ev.payload as { threadKey?: unknown; todos?: unknown } | undefined;
      const tid = typeof t?.threadKey === "string" ? parentJobIdOf(t.threadKey) : undefined;
      if (tid === undefined || !Array.isArray(t?.todos) || jobs.get(tid)?.status !== "running") return;
      const rec = evidence.get(tid) ?? freshEvidence(Date.now());
      evidence.set(tid, rec);
      rec.todos = (t.todos as Array<{ content?: unknown; status?: unknown; activeForm?: unknown }>)
        .slice(0, 50)
        .filter((x) => typeof x?.content === "string" && typeof x?.status === "string")
        .map((x) => ({ content: x.content as string, status: x.status as string, ...(typeof x.activeForm === "string" ? { activeForm: x.activeForm } : {}) }));
      rec.todosAt = Date.now();
      return;
    }
    if (ev.type !== "llm.activity") return;
    const p = ev.payload as
      | { threadKey?: unknown; kind?: unknown; phase?: unknown; label?: unknown; seq?: unknown }
      | undefined;
    if (typeof p?.threadKey !== "string") return;
    const id = parentJobIdOf(p.threadKey);
    if (id === undefined) return;
    const job = jobs.get(id);
    if (job === undefined || job.status !== "running") return;
    const now = Date.now();
    job.lastActivityAt = now;
    let rec = evidence.get(id);
    if (rec === undefined) {
      rec = freshEvidence(now);
      evidence.set(id, rec);
    }
    rec.lastActivityAt = now;
    rec.lastRealActivityAt = now;
    rec.activeSinceProgress = true;
    if (p.kind === "tool") {
      rec.toolEvents += 1;
      const label = typeof p.label === "string" ? p.label : "(이름 없음)";
      rec.lastTool = label;
      // ★진행 중 도구를 센다 — 이게 "조용한데 정상" 을 구별해 주는 유일한 신호다.
      //  start 만 오고 end 가 안 오면 그 도구를 **하는 중**이다(멈춘 게 아니다).
      //  ★키는 **호출 식별자**(`seq`)다 — 이름이면 병렬 동일 도구가 서로를 지운다.
      const callKey = typeof p.seq === "number" ? `#${p.seq}` : `name:${label}`;
      // ★시작은 **`phase` 가 없는 이벤트**다 — 계약(`types.ts` ActivityEvent.phase: «미지정 = start»). 종전엔 `=== "start"` 로 읽어
      //  세 어댑터의 시작 이벤트(전부 phase 없음)를 하나도 못 셌다: 진행 중 도구가 늘 비어 긴 Bash 하나만 도는 잡이 «완전 침묵» 으로
      //  자동 종료될 수 있었고, 진행 알림은 «최근 행동 0건» 만 냈다(2026-10-14 돌쇠 실검증에서 발견 — 검사가 phase:"start" 를 손으로 넣어 못 봤다).
      if (p.phase !== "end") {
        const detail = (p as { detail?: unknown }).detail;
        rec.inFlight.set(callKey, { tool: label, at: now, ...(typeof detail === "string" ? { detail } : {}) });
        pushRecentAction(rec.recent, { at: now, tool: label, key: callKey, ...(typeof detail === "string" ? { detail } : {}) });
      } else {
        const started = rec.inFlight.get(callKey);
        rec.inFlight.delete(callKey);
        const output = (p as { output?: { isError?: unknown; text?: unknown } }).output;
        // 오류로 끝난 호출은 진행 알림이 «오류 N건» 을 하네스 몫으로 붙인다(요약이 감춰도 남게).
        if (output?.isError === true) {
          rec.errorsSinceProgress = (rec.errorsSinceProgress ?? 0) + 1;
          const hit = [...rec.recent].reverse().find((a) => a.key === callKey);
          if (hit !== undefined) hit.error = true;
        } else {
          // 성공한 산출 — 파일 쓰기(이름표)·커밋(`git commit` 명령 + 출력의 요약 줄 + 성공). 진행 알림이 하네스 몫으로 붙인다.
          const writes = isFileWriteTool(label) ? 1 : 0;
          const commits = commitsMade(started?.detail, typeof output?.text === "string" ? output.text : undefined);
          if (writes + commits > 0) {
            const o = rec.outputsSinceProgress ?? { writes: 0, commits: 0 };
            rec.outputsSinceProgress = { writes: o.writes + writes, commits: o.commits + commits };
          }
        }
      }
    } else if (p.kind === "text") {
      rec.textEvents += 1;
    }
  });
  checkinTimer = setInterval(() => checkinTick(), checkinTickMs());
  (checkinTimer as { unref?: () => void }).unref?.();
};

/** 점검 시계 정지 — 돌고 있는 잡이 0이 되면 스스로 끈다(유휴 타이머·구독 누수 0). */
const stopCheckinScanner = (): void => {
  if (checkinTimer !== undefined) clearInterval(checkinTimer);
  checkinTimer = undefined;
  if (activityUnsub !== undefined) {
    try {
      activityUnsub();
    } catch {
      /* best-effort */
    }
  }
  activityUnsub = undefined;
  evidence.clear();
};

/**
 * 이 잡이 지금 무엇을 하고 있나 — **사용자가 물어볼 때** 답할 재료.
 *
 * ★점검(check-in)은 이제 조용한 잡에만 나간다(마감이 마지막 활동 기준). 그래서 "잘 돌고
 *  있나?" 를 사용자가 궁금해하는 순간엔 아무 통지도 없다 — 그때 답할 것이 필요하다.
 *  점검이 쓰는 것과 **같은 증거**를 읽는다(두 번째 계측을 만들지 않는다).
 */
export const getJobActivity = (
  jobId: string,
): {
  lastActivityAt: number;
  inFlight: { tool: string; since: number }[];
  todos?: ReadonlyArray<{ content: string; status: string; activeForm?: string }>;
  /** 최신 작업자 알림 — 카드 «막힘» 줄의 복원 재료. `worker.notice` payload 와 같은 이름 같은 모양(설계 §7.1). */
  notice?: { noticeId: string; text: string; at: number; answeredAt?: number };
} | undefined => {
  const ev = evidence.get(jobId);
  if (ev === undefined) return undefined;
  const last = jobs.get(jobId)?.notices?.at(-1);
  return {
    lastActivityAt: ev.lastActivityAt,
    // 호출 단위 키는 내부 사정이라 밖으로 안 낸다 — 소비처가 원하는 건 "무슨 도구가 언제부터".
    inFlight: [...ev.inFlight.values()].map((f) => ({ tool: f.tool, since: f.at })),
    ...(ev.todos !== undefined ? { todos: ev.todos } : {}),
    ...(last !== undefined
      ? { notice: { noticeId: last.id, text: last.text, at: last.at, ...(last.answeredAt !== undefined ? { answeredAt: last.answeredAt } : {}) } }
      : {}),
  };
};

/** 검사 전용 — 증거 맵 크기(누수 검사). */
export const __checkinEvidenceSizeForTest = (): number => evidence.size;

/** 검사 전용 — 틱을 즉시 한 번 돌린다(시계를 기다리지 않게). */
export const __checkinTickForTest = (now?: number): void => checkinTick(now);
/** 검사용 — 그 잡의 점검 증거 중 이월돼야 하는 필드(무활동 분기 뒤에도 남는가). */
export const __checkinEvidenceForTest = (
  jobId: string,
): { recent: number; actions: readonly ProgressAction[]; todos: number; todosAt?: number; outputs?: string; lastProgressAt?: number; activeSinceProgress?: boolean } | undefined => {
  const ev = evidence.get(jobId);
  return ev === undefined
    ? undefined
    : {
        recent: ev.recent.length, actions: ev.recent.map((a) => ({ ...a })), todos: ev.todos?.length ?? 0, todosAt: ev.todosAt,
        outputs: ev.outputsSinceProgress === undefined ? undefined : `${ev.outputsSinceProgress.writes}/${ev.outputsSinceProgress.commits}`,
        lastProgressAt: ev.lastProgressAt, activeSinceProgress: ev.activeSinceProgress,
      };
};

export const resolveOwnerThreadKey = (
  threadKey: string,
  seen?: Set<string>,
): string => {
  if (typeof threadKey !== "string" || threadKey === "") return "";
  const id = parentJobIdOf(threadKey);
  if (id === undefined) return threadKey; // 세션 키 — 환원 끝.
  const s = seen ?? new Set<string>();
  if (s.has(id)) return ""; // 자기참조/순환 — 미상으로 닫는다.
  s.add(id);
  const parent = jobs.get(id);
  return parent !== undefined ? resolveOwnerThreadKey(parent.threadKey, s) : "";
};

/**
 * 잡 목록 — list_workers 도구(region)가 사용. startedAt 내림차순(최신 먼저).
 * 레코드 복사본 반환(외부 변조 방지, 레지스트리 단일 진실).
 */
/**
 * `cancel_worker` / `steer_worker` 의 **대상 선택** — 지금 돌고 있는 detached 잡 중 하나.
 *
 * ★함수로 뽑은 이유: 이 판정이 두 도구에 **6번 복제**돼 있었다(label 조회 · 다른 세션
 *  확인 · job_id 조회 × 2도구). 복제된 판정은 갈린다 — 실제로 `detached` 축을 도입하면서
 *  6곳을 전부 고쳐야 했고, 하나라도 빠졌으면 "취소는 되는데 스티어는 안 되는" 식으로
 *  조용히 어긋났을 것이다. 겸해서 **검사 가능**해진다: 종전엔 판정이 MCP 핸들러 안에만
 *  있어서 회귀가 필터를 스스로 재구현할 수밖에 없었고, 그 검사는 진짜 코드를 안 지켰다
 *  (변이 검사에서 그대로 생존했다).
 *
 * @param scope 소환자 세션 — 지정 시 그 세션 소속만. `""` = 전역(다른 세션 확인용).
 * @param childOf 소환자의 턴 좌표 — 지정 시 **그 소환자의 직속 자식**만(label·job_id 둘 다). 잡의 실행 좌표가 곧
 *  부모 기록이라(`parentJobIdOf`) «직속 자식» 은 `threadKey === childOf` 다(2026-10-25 «소환자는 직속 자식에게 지시할 수 있다»).
 *  못 찾으면 넓히지 않는다 — 아래 job_id 의 전역 조회도 이 관계 안에서만.
 */
export const findTargetableJob = (q: {
  label?: string;
  jobId?: string;
  scope?: string;
  childOf?: string;
}): WorkerJobRecord | undefined => {
  // 후보 — 직속 자식(`childOf`)이면 그 관계만, 아니면 세션 범위(`scope`).
  // ★`detached` 로 고른다(`kind === "worker"` 아님). 근거는 "독립 백그라운드 잡인가" 이고,
  //  백그라운드 서브에이전트가 바로 그것이다 — 부모 턴이 없으니 직접 멈춰야 한다.
  //  awaited 서브는 제외가 맞다: 진행 중인 대화를 멈추는 게 그쪽의 정상 경로다.
  const running = listJobs({
    runningOnly: true,
    ...(q.childOf === undefined && q.scope !== undefined && q.scope !== "" ? { ownerThreadKey: q.scope } : {}),
  }).filter((j) => j.detached && (q.childOf === undefined || j.threadKey === q.childOf));
  if (q.label !== undefined && q.label !== "") {
    const byLabel = running.find((j) => j.label === q.label);
    if (byLabel !== undefined) return byLabel;
  }
  if (q.jobId !== undefined && q.jobId !== "") {
    // 직속 자식으로 고르는 중이면 job_id 도 그 관계 안에서만(넓히지 않는다).
    if (q.childOf !== undefined) return running.find((j) => j.jobId === q.jobId);
    // job_id 는 사용자가 카드에서 직접 집은 정확한 좌표 — 세션 밖이라도 존중한다
    // (label 과 달리 오인 여지가 없다). 그래서 scope 필터를 안 탄 전역 조회를 쓴다.
    const j = jobs.get(q.jobId);
    if (j !== undefined && j.detached && j.status === "running") return { ...j };
  }
  return undefined;
};

export const listJobs = (opts?: ListJobsOpts): WorkerJobRecord[] => {
  let all = [...jobs.values()];
  if (opts?.runningOnly === true) {
    all = all.filter((j) => j.status === "running");
  }
  const owner = opts?.ownerThreadKey;
  if (owner !== undefined && owner !== "") {
    all = all.filter((j) => jobBelongsToSession(j, owner));
  }
  all.sort((a, b) => b.startedAt - a.startedAt);
  if (opts?.limit !== undefined && opts.limit > 0) {
    all = all.slice(0, opts.limit);
  }
  return all.map((j) => ({ ...j }));
};

/**
 * 이 스레드에 **살아있는 자식 잡**(매니저·서브에이전트)이 있는가.
 *
 * ★용도: 부모의 도구 wall-clock 타임아웃이 "무응답"을 판정할 때 쓴다(2026-07-27).
 *  자식이 running 이라는 건 *관측된 사실* 이므로 무응답이 아니다 — 그 상태에서 부모가
 *  시계만 보고 끊으면, 자식은 계속 돌면서(부모 abort 가 자식에 전파되지 않는다) 결과만
 *  버려진다. 실측: 서브에이전트 138건 중 5건이 8분을 넘겼고 **전부 done** 이었다
 *  (627·582·563·499·496초). 일은 다 하고 돈도 쓰고 결과만 잃은 셈.
 *  자식은 자기 상한(WORKER_TIMEOUT_MS)·자기 타임아웃·사용자 취소를 이미 갖고 있으므로
 *  부모가 이중으로 감시할 이유가 없다(경계 중복 제거).
 *
 * jobs 는 in-memory 레지스트리 — 조회 비용 무시(수십 개 규모).
 */
export const hasLiveChildJob = (threadKey: string): boolean => {
  if (threadKey === "") return false;
  for (const j of jobs.values()) {
    if (j.status !== "running") continue;
    if (j.threadKey === threadKey) return true;
    // ★손자까지 본다 (2026-07-28). 종전엔 **직계 자식(정확 일치)** 만 봤다. 서브에이전트가
    //  또 서브를 띄우면 손자의 threadKey 는 `agent:<자식jobId>` 라 이 비교에 안 걸린다 —
    //  그래서 "자식이 끝났지만 손자가 아직 일하는" 창에서 부모가 무응답으로 오판해 끊었고,
    //  모델은 그 에러를 보고 **같은 일을 매니저로 다시 돌렸다**(사용자 신고: 중복 실행).
    //  판정 기준은 "이 대화가 띄운 잡이 살아있나" 이므로 원 세션으로 환원해 비교한다.
    if (resolveOwnerThreadKey(j.threadKey) === threadKey) return true;
  }
  return false;
};

/**
 * 이 대화가 띄워 **지금 돌고 있는** 잡 목록. hasLiveChildJob 과 같은 기준(손자 포함).
 *
 * 용도: 턴 컨텍스트에 "진행 중인 백그라운드 작업" 을 넣어, 메인이 자기가 띄운 걸 모른 채
 * 같은 일을 또 띄우는 것을 막는다(2026-07-29 실측: 매니저가 도는 중에 매니저 재발사).
 * 규칙으로 훈계하는 대신 **사실을 준다** — 판단 근거를 가진 쪽이 판단한다.
 */
/**
 * 이 잡이 그 세션 것인가 — 소속 판정 **단일 규칙**.
 * 잡의 threadKey 가 세션 키 그대로거나, 잡 좌표를 환원했을 때 그 세션이면 소속(손자 포함).
 */
export const jobBelongsToSession = (
  job: { threadKey: string },
  sessionThreadKey: string,
): boolean => {
  if (sessionThreadKey === "") return false;
  if (job.threadKey === sessionThreadKey) return true;
  return resolveOwnerThreadKey(job.threadKey) === sessionThreadKey;
};

export const listLiveChildJobs = (
  threadKey: string,
): Array<{ jobId: string; label: string; kind: string; startedAt: number }> => {
  if (threadKey === "") return [];
  const out: Array<{ jobId: string; label: string; kind: string; startedAt: number }> = [];
  for (const j of jobs.values()) {
    if (j.status !== "running") continue;
    if (!jobBelongsToSession(j, threadKey)) continue;
    out.push({
      jobId: j.jobId,
      label: j.label,
      kind: j.kind ?? "worker",
      startedAt: j.startedAt,
    });
  }
  return out.sort((a, b) => a.startedAt - b.startedAt);
};

/**
 * 진단용 스냅샷 — "왜 자식이 없다고 봤나"를 로그로 설명하기 위한 최소 정보.
 * 끊는 판정은 되돌릴 수 없으므로(모델이 곧 다른 행동을 한다) 근거를 남긴다.
 */
export const describeChildJobs = (threadKey: string): string => {
  const rows: string[] = [];
  for (const j of jobs.values()) {
    const owner = resolveOwnerThreadKey(j.threadKey);
    if (j.threadKey !== threadKey && owner !== threadKey) continue;
    rows.push(`${j.kind ?? "worker"}:${j.jobId.slice(0, 8)}=${j.status}`);
  }
  return rows.length === 0 ? "(이 대화에 귀속된 잡 없음)" : rows.join(", ");
};

/** 테스트 전용 — 레지스트리 비움 (프로덕션 경로 미사용). */
/**
 * **소환자의 자식 목록 — 읽기 전용** (2026-09-14).
 *
 * ★왜 필요한가: 매니저에겐 `list_workers` 가 **등록되지 않는다**(재발사 차단, W-I5). 그래서
 *  합류 응답이 압축돼 본문과 jobId 가 사라지면, 매니저가 «내가 무엇을 띄웠더라» 를 되찾을
 *  길이 없었다. 실측(외부 재현): 자식 6명이면 압축 안내문의 첫 줄 200자에 UUID 가 **4개만**
 *  남는다. 안내문 길이에 복구 가능성이 걸려 있으면 안 된다.
 *
 * ★`takeUndeliveredChildResults` 와 달리 **아무것도 바꾸지 않는다** — 상태 표시도, 소비도 없다.
 */
export interface ChildJobRow {
  jobId: string;
  label: string;
  status: string;
  resultChars: number;
  startedAt: number;
}

/**
 * **페이지 키 — `(startedAt, jobId)`**. 시각만으로는 부족하다: 한 루프에서 띄운 자식들은
 * `Date.now()` 가 **같은 값**이라 경계에서 서로를 가린다. jobId 로 동점을 깨면 전순서가 된다.
 */
const childCursorOf = (r: { startedAt: number; jobId: string }): string =>
  `${r.startedAt}:${r.jobId}`;

/** 새것이 앞. 동점이면 jobId 역순 — `childCursorOf` 의 사전식 비교와 같은 순서다. */
const childNewerFirst = (a: ChildJobRow, b: ChildJobRow): number =>
  b.startedAt - a.startedAt || (a.jobId < b.jobId ? 1 : a.jobId > b.jobId ? -1 : 0);

/** 커서보다 **엄격히 오래된** 것만 남긴다(같은 항목이 두 쪽에 나오지 않는다). */
const olderThanCursor = (r: ChildJobRow, cursor: string): boolean => {
  const at = cursor.indexOf(":");
  if (at < 0) return true;
  const ts = Number(cursor.slice(0, at));
  const id = cursor.slice(at + 1);
  if (!Number.isFinite(ts)) return true;
  return r.startedAt < ts || (r.startedAt === ts && r.jobId < id);
};

export const listChildJobs = (
  parentThreadKey: string,
  opts?: { limit?: number; cursor?: string },
): { rows: ChildJobRow[]; total: number; nextCursor?: string } => {
  if (parentThreadKey === "") return { rows: [], total: 0 };
  const all: ChildJobRow[] = [];
  for (const j of jobs.values()) {
    if (j.threadKey !== parentThreadKey) continue;
    all.push({
      jobId: j.jobId,
      label: j.label,
      status: j.status,
      resultChars: (j.result ?? "").length,
      startedAt: j.startedAt,
    });
  }
  // ★재시작·정리 뒤에도 목록에서 되찾게 — 저장된 **종료** 행을 jobId 로 합친다(메모리 우선, 2026-10-31 §4-3).
  //  길이는 원문 전체 길이(`result_chars`) — 저장 상한으로 잘렸으면 단건 조회가 그 사실을 붙인다.
  try {
    const seen = new Set(all.map((r) => r.jobId));
    for (const r of listTerminalWorkerJobsByThread(parentThreadKey)) {
      if (seen.has(r.jobId)) continue;
      all.push({ jobId: r.jobId, label: r.label, status: r.status, resultChars: r.resultChars ?? 0, startedAt: r.startedAt });
    }
  } catch (e) {
    console.error(`worker-jobs: 저장된 자식 목록 조회 실패 — 메모리 목록만: ${e instanceof Error ? e.message : String(e)}`);
  }
  all.sort(childNewerFirst);
  // ★**offset 이 아니라 커서다** (2026-09-14). 최신순 목록에 새 자식이 끼면 offset 은 한 칸씩
  //  밀려 **이미 본 것을 다시 주거나 못 본 것을 건너뛴다.** 커서는 «이 키보다 오래된 것» 이라
  //  앞에 무엇이 추가돼도 뒤쪽 페이지가 흔들리지 않는다.
  //  ★계약은 **«기존 항목의 누락·중복이 0»** 이다. 새 자식은 **대개** 안 나온다(커서보다
  //   새로우니까) — 다만 시각이 커서와 **같고** jobId 가 커서보다 작거나, 시계가 뒤로 가면
  //   뒤쪽 쪽에 한 번 나온다. 그건 손상이 아니다(없던 것이 더 보일 뿐).
  //   ★종전 주석은 *"새로 생긴 자식은 안 나온다"* 라고 **재지 않고 단언**했다(외부 검토가
  //    짚었다). 지키는 것과 지켜지길 바라는 것을 문장에서 가르지 않으면, 다음 사람이
  //    그 문장을 근거로 판단한다([[feedback_verify_before_asserting]]).
  const after = opts?.cursor !== undefined && opts.cursor !== ""
    ? all.filter((r) => olderThanCursor(r, opts.cursor as string))
    : all;
  const limit = Math.min(Math.max(1, Math.floor(opts?.limit ?? 30)), 100);
  const rows = after.slice(0, limit);
  const last = rows[rows.length - 1];
  return {
    rows,
    total: all.length,
    ...(after.length > rows.length && last !== undefined
      ? { nextCursor: childCursorOf(last) }
      : {}),
  };
};

/**
 * **점호 — 띄운 자식 중 «종합 전에 다시 줘야 하는 것» 을 거둔다** (2026-09-14).
 *
 * ★왜 필요한가(실측): 자식 셋이 다 완주했고 본문이 **세 번이나** 전달됐는데도 매니저의
 *  최종 답엔 1/3 만 담겼다. 합류로 받은 본문은 도구 출력이라, 그 뒤 도구를 13회 더 부르는
 *  동안 압축이 먹었다(`keepRecent`=3). 즉 «배달» 은 성공했고 «종합 시점의 존재» 가 실패했다.
 *
 * ★판정은 **레코드 상태 하나**다 — `resultDelivered` 가 비어 있으면 결과함을 안 거친 것이고,
 *  결과함을 안 거쳤으면 «턴 안에서 한 번 보여준 것» 뿐이라 종합까지 살아있다는 보장이 없다.
 *  이름 목록도, 경로별 예외도 없다([[feedback_hand_maintained_lists]]).
 *
 * ★**거두면서 표시한다**(take) — 거두기 라운드가 여러 번 돌아도 같은 본문을 다시 밀어넣지
 *  않는다. 아직 도는 자식은 건드리지 않는다(그건 기존 루프가 기다린다).
 */
export const takeUndeliveredChildResults = (
  parentThreadKey: string,
): Array<{ jobId: string; label: string; text: string }> => {
  if (parentThreadKey === "") return [];
  const out: Array<{ jobId: string; label: string; text: string }> = [];
  for (const j of jobs.values()) {
    if (j.threadKey !== parentThreadKey) continue;
    if (j.status === "running") continue; // 아직 도는 자식은 기존 거두기 루프가 기다린다.
    if (j.resultDelivered === true) continue; // 이미 결과함으로 갔다.
    // ★상태로 가른다(2026-10-31) — 실패에도 원결과(완성된 본 보고)가 있을 수 있어 «result 있음 = 완료» 로 읽으면 실패가 완료로 점호된다.
    const outcome =
      j.status === "done"
        ? { result: j.result ?? "" }
        : { error: j.error ?? "(원인 미상)", ...(j.result !== undefined ? { completedReport: j.result } : {}) };
    j.resultDelivered = true; // take — 다음 라운드에 중복 주입 0.
    out.push({ jobId: j.jobId, label: j.label, text: summonerDeliveryText(j, outcome) });
  }
  return out;
};

/** 검사 전용 — 합류 권리·보류 배달이 남았나(누수 판정). */
export const __joinStateForTest = (): { claims: number; parked: number } => ({
  claims: [...joinClaims.values()].reduce((n, set) => n + set.size, 0),
  parked: parkedCompletions.size,
});
/** 검사 전용 — 보관 상한 정리처럼 잡을 맵에서만 뺀다(보류 배달이 레코드를 들고 있는지 보려고). */
export const __forgetJobForTest = (jobId: string): void => {
  jobs.delete(jobId);
};

export const __resetJobsForTest = (): void => {
  jobs.clear();
  joinClaims.clear();
  parkedCompletions.clear();
  cancelHooks.clear();
  pendingTurnIds.clear();
};

// ─── 매니저 전용 타임아웃 (architect §5, W-I6) ─────────────────────────────────
// 매니저는 2층 턴 타임아웃(480s) *제외* — 길게 도는 게 정상. 대신 매니저 전용 상한을
// 기존 abortSignal 메커니즘(turn-timeout.ts 동형)으로 주입. 1층 idle/first 는 전 턴
// 면제(idleConfigExempt, 어댑터 wrap — 2026-06-24)라 매니저도 당연히 면제다. 긴 배치의
// 무이벤트 구간이 정상이라 idle 오살이 없다. 매니저의 hung 방어는 이 매니저 전용 상한이 담당.
// 값은 상수+env override (매직넘버 금지, turn-timeout.ts 정책 답습).

/**
 * 양의 정수 env 파서 — 미지정이면 fallback.
 *
 * ★`"0"`·`"off"`·`"infinite"` = **상한 없음**(`Infinity`). 잡 상한이 무한이 될 수 있게
 *  되면서(아래) 그걸 env 로도 표현할 수 있어야 한다. 반대로 유한값을 주면 그 값이 산다.
 */
const parseTimeoutEnv = (raw: string | undefined, fallback: number): number => {
  if (raw === undefined || raw === "") return fallback;
  if (/^(0|off|none|infinite|infinity)$/i.test(raw.trim())) return Number.POSITIVE_INFINITY;
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 ? n : fallback;
};

/**
 * 기본 잡 상한 (ms) — **없음(무한)**. 2026-08-22 사용자 결정.
 *
 * 연혁: 2시간 → 4시간 → **무한**. 이 값은 성능 튜닝이 아니라 **오살 비용 vs 방치 비용**의
 * 저울이었고, 실측이 한쪽으로 기울었다 — dev 이력상 역대 최장 잡 54.9분, 2시간 상한이
 * 발화한 적 **0회**. 즉 이 시계는 정상 작업을 자를 위험만 지고 실효는 0이었다. 상한에 걸린
 * 작업은 "멈춘 것"이 아니라 **돌고 있었는데 잘린 것**이라(humanizeWorkerError 참조) 되돌릴
 * 수 없다.
 *
 * ★대신 잃은 것을 정확히 알아야 한다: 이건 "잊혀진 hung 잡" 의 **유일한 자동 종료 경로**
 *  였다. 이제 굳은 잡을 닫는 것은 **사용자의 명시적 취소**(`cancel_worker` · 대시보드 중지
 *  버튼 · `POST /cancel-worker`)뿐이다. 그래서 같은 커밋에서 **침묵**을 닫았다 —
 *  `startDetachedAgent` 에 없던 하드 백스톱(worker-registry 와 대칭)이 그것이다. 상한이
 *  무한이면 그 백스톱도 안 걸리므로, 굳은 잡은 **카드에 계속 진행 중으로 보인다**(관측은
 *  살아 있다 = 조용한 죽음 아님).
 *
 * env `WORKER_TIMEOUT_MS`(=`"0"`/`"off"` 도 무한) 로 유한값 복원 가능.
 */
const DEFAULT_WORKER_TIMEOUT_MS = Number.POSITIVE_INFINITY;

/**
 * 잡을 소유하는 도구(spawn_agent 등)의 **바깥 경계** — 잡 상한보다 넉넉해야 한다.
 *
 * ★경계 순서 불변식 (2026-07-28): 안쪽(잡 자신의 상한·취소) → 바깥(MCP callTool) 순으로
 *  느슨해져야, 진짜 경계인 안쪽이 먼저 발화한다. 반대로 바깥이 더 조이면 정상 진행 중인
 *  작업이 "무응답"으로 잘리고, 모델은 그 에러를 보고 같은 일을 다시 띄운다(작업 충돌).
 *  실제로 그랬다 — 어댑터 8분 시계 · MCP 11분 천장 < 잡 상한(WORKER_TIMEOUT_MS).
 *
 * ★잡 상한이 무한이면 이 천장도 무한이다(`Infinity + n === Infinity`) — 불변식이 자동으로
 *  유지된다. 유한 천장을 남기면 그게 **가장 안쪽**이 되어 정확히 위 사고가 재발한다.
 */
export const JOB_OWNING_TOOL_CALL_TIMEOUT_MS = (): number => WORKER_TIMEOUT_MS + 5 * 60_000;

/**
 * `setTimeout` 이 표현할 수 있는 최대 지연 (2^31-1 ms ≈ 24.8일). 이보다 크면 32-bit 오버플로로
 * **즉시 발화**한다 — `Infinity` 도 같은 함정(Node 가 1ms 로 클램프).
 */
export const MAX_TIMER_MS = 2_147_483_647;

/**
 * 무한 상한을 **유한 수를 요구하는 자리**에 넘길 때 환산한다(무한 → 24.8일).
 *
 * ★왜 그냥 `Infinity` 를 못 넘기나 (2026-08-22 전수 확인): 소비처마다 무한이 **정반대로**
 *  뒤집힌다.
 *   · `setTimeout(fn, Infinity)` → Node 가 1ms 로 클램프 = 즉시 타임아웃
 *   · `_mcp-bridge` 의 `Number.isFinite` 가드 → 폴백 **11분** = 바깥이 가장 조이는 경계가
 *     되어 2026-07-28 사고(정상 작업을 바깥이 자름)가 그대로 재현
 *   · `String(Infinity)` = `"Infinity"` → SDK env 파싱에서 NaN
 *  그래서 "무한" 은 **경로**로 표현하고(타이머를 아예 안 건다), 유한 수가 강제되는 자리에만
 *  이걸 쓴다.
 */
export const asFiniteTimeoutMs = (ms: number): number =>
  Number.isFinite(ms) ? Math.min(ms, MAX_TIMER_MS) : MAX_TIMER_MS;

/**
 * 잡 **점검(check-in) 주기** (ms) — 기본 2시간. env `JOB_CHECKIN_INTERVAL_MS`.
 *
 * ★시계의 역할을 뒤집은 자리다 (2026-08-22 사용자 결정): 종전 `WORKER_TIMEOUT_MS` 는 이
 *  시간이 되면 잡을 **죽였다**. 그런데 상한에 걸린 작업은 "멈춘 것" 이 아니라 **돌고
 *  있었는데 잘린 것**이라(humanizeWorkerError) 되돌릴 수 없다 — dev 실측상 정당하게
 *  발화한 적도 0회였다(역대 최장 잡 54.9분). 사용자 말: *"소환자가 소환 대상이 별문제가
 *  없는지 확인해보는 시간이면 어떨까? 이걸 그냥 냅다 끊는 건 좀 아닌 것 같아서."*
 *
 *  그래서 이제 이 주기는 **확인하는 시간**이다: 주기가 되면 그 잡이 무엇을 했는지
 *  **증거를 모아 소환자에게 넘기고**, 계속 둘지·지시를 더 줄지·그만둘지는 소환자가 정한다.
 *  코어는 판정하지 않는다 — 침묵 몇 회 같은 정적 규칙을 여기 두면 그게 곧 소환자의 판단을
 *  가로채는 분기다([[feedback_capability_not_routing]]).
 *
 *  [[project_self_observation_sweep]] 의 기준 그대로다 — 자동으로 하는 건 **되돌릴 수
 *  있거나 최악이 사소한 것**뿐이고, 죽이기는 둘 다 아니다. 관측·보고는 둘 다 맞다.
 *
 *  강제 종료가 필요하면 `WORKER_TIMEOUT_MS` 에 유한값을 주면 종전 동작이 살아난다(기본 무한).
 */
/**
 * **이 스레드를 잡 점검이 지키는가** (2026-08-31).
 *
 * ★codex 도구 한도에서 «잘라야 하나 이어가야 하나» 를 가르는 판정이다. 이어가도 되는
 *  이유는 위 점검이 **활동 기준**으로 런어웨이를 잡기 때문인데, 그 보호는 매니저·에이전트
 *  스레드에만 있다. 사용자가 기다리는 대화는 그 방어가 없으므로 이어가면 안 된다.
 *
 * ★**여기 두는 이유**: 판정의 근거가 점검이므로 소유자가 점검을 가진 이 파일이다. 그리고
 *  어댑터 안 인라인 조건으로 두면 그 분기를 **실행으로 잴 수가 없다** — 실측으로 조건을
 *  `false` 로 바꿔도 회귀가 초록이었다(검사가 문장의 존재만 보고 도달을 못 봤다).
 * ★`health-sweep` 에도 비슷한 접두사 검사가 있지만 **질문이 다르다** — 거기는 *"내 대화가
 *  아닌가"* 라 엔드포인트·게이트웨이도 센다. 이름이 같다고 합치지 않는다(SYSTEM.md §통합).
 */
export const isCheckinGuardedThread = (threadKey: string): boolean =>
  threadKey.startsWith("worker:") || threadKey.startsWith("agent:");

export const JOB_CHECKIN_INTERVAL_MS = parseTimeoutEnv(
  process.env.JOB_CHECKIN_INTERVAL_MS,
  2 * 60 * 60_000,
);

/**
 * **아무도 판단할 수 없는** 잡을 자동 종료하기까지의 연속 침묵 주기. 기본 2.
 *
 * ★이건 "정체하면 죽인다" 가 아니다. 종료 조건은 셋이 **동시에** 참일 때뿐이다:
 *   ① 그 주기에 활동이 완전히 0(진행 중 도구도 없음)
 *   ② 점검을 넘길 **소환자가 없다**(도는 매니저가 없어 상위로 올라갔다)
 *   ③ 그 상태로 이만큼의 주기가 지났다
 *  ①만으로는 안 죽인다 — 오래 걸리는 정상 도구와 구별되지 않기 때문이고, 그래서 그 판단은
 *  증거를 실어 소환자에게 넘긴다. ②가 핵심이다: 판단할 사람이 있으면 코드가 정하지 않는다
 *  ([[feedback_capability_not_routing]]). 아무도 없을 때만 "안 거두는 잡" 으로 닫는다.
 */
export const STALL_KILL_AFTER_CHECKINS = 2;

/** 매니저 1잡 전체 wall-clock 상한 (ms). env `WORKER_TIMEOUT_MS` override. */
export const WORKER_TIMEOUT_MS = parseTimeoutEnv(
  process.env.WORKER_TIMEOUT_MS,
  DEFAULT_WORKER_TIMEOUT_MS,
);

/** 하드 백스톱 grace (ms) — index.ts TURN_HARD_GRACE_MS 동형. 기본 60s. */
const DEFAULT_WORKER_HARD_GRACE_MS = 60_000;

/**
 * 매니저 하드 백스톱 grace (ms). createJobAbort 의 abort 가 hung MCP callTool 을
 * 못 끊는 경우(MCP 한계), abort 시점(WORKER_TIMEOUT_MS) 이후 이만큼 더 기다려도
 * runRegionA 가 안 settle 하면 runner 가 WorkerTimeoutError 로 *강제* 종료해 통지를
 * 정시 발화시킨다. env `WORKER_HARD_GRACE_MS` override (매직넘버 금지, 채널 백스톱 동형).
 */
/**
 * 서브에이전트 1잡 상한 (ms). env `SUBAGENT_TIMEOUT_MS`. 기본 = 매니저 상한과 동일.
 *
 * ★없었다 (2026-07-29 검토가 잡음). 매니저는 `createJobAbort(jobId, {timeoutMs})` 로 상한을
 *  받는데 서브에이전트는 `createJobAbort(jobId)`(cancel-only)라 **자체 상한이 0** 이었다.
 *  그 상태에서 부모의 도구 wall-clock 을 폐기(0cffeb7)했으니, 멈춘 서브에이전트는 브리지
 *  천장(잡상한+5분)까지 부모 턴을 잡는다 — 없앤 8분의 15배. "안쪽이 먼저 끝난다" 는
 *  경계 순서가 서브에이전트에선 성립하지 않았다(내가 그렇다고 단정하고 시계를 없앴다).
 *  이제 안쪽(이 상한) < 바깥(브리지 천장 = 상한+5분)이 실제로 성립한다.
 */
export const SUBAGENT_TIMEOUT_MS = parseTimeoutEnv(
  process.env.SUBAGENT_TIMEOUT_MS,
  WORKER_TIMEOUT_MS,
);

/**
 * **합류(join) 레지스트리** — 이 잡의 결과를 «부른 쪽이 직접 받겠다» 고 선점한 것.
 *
 * ★왜 필요한가 (2026-09-03). `spawn_agent` 이 항상 비동기가 되면서 「띄우기」와 「기다리기」가
 *  갈렸다. 그런데 자식이 끝나면 종전 경로(`onWorkerComplete`)가 **결과를 소환자에게 밀어
 *  넣는다** — 합류로 이미 받았는데 재주입까지 오면 **같은 걸 두 번 보고**한다.
 *  그래서 합류가 선점하면 밀어넣기를 건너뛴다.
 *
 * ★**선점을 못 한 경우는 종전대로 둔다.** 자식이 합류 전에 이미 끝나 결과가 배달됐다면
 *  그건 «늦게 합류한» 것이고, 그때는 재주입이 옳다(결과를 잃는 것보다 두 번 보는 게 낫다).
 *  즉 이 집합은 **결과를 잃지 않는 쪽으로** 실패한다.
 * ★2026-10-23 — jobId 집합에서 «잡 → 호출별 토큰» 으로(직속 소환자만 · 자기 토큰만 해제 · 취소된 토큰은 무효, `JoinClaim`).
 */
const joinClaims = new Map<string, Set<JoinClaim>>();

/**
 * **배달 보류(주차)** — 살아 있는 합류 권리가 있을 때 끝난 잡의 배달을 여기 둔다(2026-10-23, 종전엔 «건너뜀»).
 *
 * ★잡 레코드 **자체**를 든다 — 보류 중 보관 상한(`pruneTerminalJobsInMemory`)이 맵에서 지워도 배달 재료가 남는다.
 *  닫는 곳은 `releaseJobJoin` 하나다(권리가 모두 풀릴 때).
 */
type ParkedCompletion = { job: WorkerJobRecord; outcome: WorkerOutcome; late: readonly string[]; handedOff: boolean };
const parkedCompletions = new Map<string, ParkedCompletion>();

/**
 * **합류의 기본 시한** (ms) — 1분. env `JOIN_WAIT_TIMEOUT_MS`.
 *
 * ★**끊는 게 아니라 «그만 기다리고 제어를 돌려주는» 것**이다 (2026-09-03 사용자). 자식은
 *  계속 돈다 — 다시 부르면 이어서 기다린다. 그래서 2026-08-22 결정("냅다 끊지 마라")과
 *  충돌하지 않는다. *"일이 안 끝났으면 기다리는 건 당연한 것"* 이고, 여기서 정하는 건
 *  «얼마나 기다리다 한 번 돌아볼까» 뿐이다.
 * ★1분인 근거는 실측이다 — 벤치에서 서브에이전트가 **6~35초**에 끝났다. 대부분 한 번의
 *  합류로 끝나고, 긴 것만 한 번 더 부른다. 짧게 잡을수록 «다시 부르기» 비용(프롬프트 한 벌)이
 *  늘고, 길게 잡을수록 굳은 자식이 대화를 오래 붙잡는다 — 그 사이를 실측으로 고른 값이다.
 *
 * ★`SUBAGENT_TIMEOUT_MS` 를 **쓰면 안 된다** (2026-09-03 적대 검토 P-A, 실측). 그 값의
 *  기본은 **`Infinity`** 다(2026-08-22 에 «상한에 걸린 작업은 멈춘 게 아니라 잘린 것» 이라
 *  일부러 무한으로 바꿨다). 그런데 그건 **자식을 죽이는 시계**이고, 여기는 **부모가 기다리는
 *  시계**다 — 성질이 반대인데 같은 상수를 썼다. 결과:
 *   - `deadline = Date.now() + Infinity` 라 시한 분기가 **영원히 거짓**
 *   - 도구 설명은 *"미지정 = 서브에이전트 기본 상한"* 이라고 **있지도 않은 시한을 약속**
 *     (2026-09-26 에야 설명을 고쳤다 — 그사이 Codex 매니저가 스레드당 평균 5.4회 합류를 반복했다.
 *      설명의 «1분» 은 이 상수와 회귀 `join-keeps-every-child` 가 대조한다)
 *   - 무엇보다 «시한 초과 → 선점 해제» 라는 **유일한 자동 복구가 기본 설정에서 절대 안 돈다**
 *     (P-B: 합류 대기자가 사라지면 자식 결과가 조용히 사라진다)
 *
 * ★**자식을 죽이지 않는다** — 기다리기를 멈출 뿐이고 작업은 계속 돈다. 그래서 2026-08-22
 *  결정("냅다 끊지 마라")과 충돌하지 않는다. 끊는 것과 그만 기다리는 것은 다르다.
 */
export const JOIN_WAIT_TIMEOUT_MS = parseTimeoutEnv(
  process.env.JOIN_WAIT_TIMEOUT_MS,
  60_000,
);

export const WORKER_HARD_GRACE_MS = parseTimeoutEnv(
  process.env.WORKER_HARD_GRACE_MS,
  DEFAULT_WORKER_HARD_GRACE_MS,
);

/**
 * 매니저 상한 타임아웃 에러.
 *
 * TurnTimeoutError 와 동형 — message 에 "not a provider rejection" 토큰을 박아 facade
 * `MODEL_REJECTED_PATTERNS` 비매칭 보장 (멀쩡한 모델이 깨진 것으로 오제거되는 것 방지).
 */
export class WorkerTimeoutError extends Error {
  readonly timeoutMs: number;
  constructor(timeoutMs: number = WORKER_TIMEOUT_MS) {
    super(
      `Background task hit its wall-clock time limit (${timeoutMs}ms) — not a provider rejection`,
    );
    this.name = "WorkerTimeoutError";
    this.timeoutMs = timeoutMs;
  }
}

/**
 * 매니저 사용자 취소 에러 — 타임아웃과 *구분*(통지 문구 "취소됨" vs "시간 초과").
 * abort reason 으로 운반되거나 cancelJob 이 직접 마킹. WorkerTimeoutError 처럼
 * "not a provider rejection" 토큰을 박아 facade MODEL_REJECTED_PATTERNS 오매칭을 막는다.
 */
export class WorkerCancelledError extends Error {
  constructor() {
    super("Manager cancelled at the user's request — not a provider rejection");
    this.name = "WorkerCancelledError";
  }
}

// ─── 외부 취소 레지스트리 (cancel_worker 도구 — 2026-06-20, U-I4 개정 2026-07-17) ──
// jobId → "이 잡을 취소하라" 콜백 매핑을 daemon 경계(본 모듈)에 둔다. cancelJob(jobId) 이
// 이 훅을 불러 실제 abort 를 발화한다. 훅의 *내용*(무엇을 abort 하는지)은 등록 주체가 정한다:
//  - createJobAbort 발급자(worker·spawn_agent MCP 경로): 자기 AbortController 를 abort.
//  - claude native Task 경로(claude-agent-sdk.ts): 부모 턴 effectiveAc 를 abort(coarse,
//    턴 단위 — SDK 가 per-Task abort 를 안 주는 한계상 정당). setCancelHook 를 직접 쓴다.
// 어느 경로든 취소는 이 단일 레지스트리로 수렴한다(어댑터 분기 0, LLM-agnostic).
const cancelHooks = new Map<string, () => void>();

/**
 * jobId 의 취소 콜백을 등록 — cancelJob(jobId) 이 이 fn 을 호출해 실제 abort 를 발화한다.
 * createJobAbort 내부와, 자체 abort 레버(effectiveAc)를 가진 claude native Task 경로가 쓴다.
 * 같은 jobId 재등록은 덮어쓴다(멱등적 최신 훅 우선).
 */
export const setCancelHook = (jobId: string, fn: () => void): void => {
  cancelHooks.set(jobId, fn);
};

/** jobId 의 취소 콜백 해제 — 잡 정상/throw 종료 시 호출(누수·오발화 0). 멱등. */
export const clearCancelHook = (jobId: string): void => {
  cancelHooks.delete(jobId);
};

// ─── 매니저 스티어 레지스트리 (2026-07-29) ─────────────────────────────────────
// jobId → 그 매니저 턴의 SteeringChannel. 위 cancelHooks 의 **자매**다(같은 데몬 경계, 같은
// 생명주기: 잡 시작 시 등록 → finally 해제).
//
// ★왜 매니저엔 원래 없었나: steering 소비층(3어댑터)은 `input.steering` 하나만 보고 채널·매니저를
//  구분하지 않는다 — 즉 배관은 처음부터 LLM-agnostic 이었다. 매니저가 못 받은 이유는 단 하나,
//  매니저 runner 가 steering 을 안 넘기고 아무도 `worker:<jobId>` 키로 채널을 만들지 않아서다
//  (채널 핸들러의 steeringChannels 는 세션 threadKey 전용). 버퍼 키 불일치가 아니라 부재.
//
// 그래서 여기 두는 이유: index.ts(데몬)와 worker-registry(region)가 **둘 다 이미 import 하는
// 유일한 경계 모듈**. 취소가 cancelJob 단일 레지스트리로 수렴하듯, 스티어도 여기로 수렴한다.
const steerChannels = new Map<string, SteeringChannel>();

/** 기본 on. 문제 시 끌 수 있게 — 채널 경로의 STEERING_ENABLED 와 동형(하드 게이트 금지). */
export const WORKER_STEERING_ENABLED = process.env.WORKER_STEERING_ENABLED !== "0";

/** 매니저 턴의 steering 채널 등록 — runner 가 잡 시작 시 1회. 같은 jobId 재등록은 덮어쓴다. */
export const setSteerChannel = (jobId: string, ch: SteeringChannel): void => {
  steerChannels.set(jobId, ch);
};

/** 해제 — 잡 종료 시(정상·실패 무관) 반드시. 멱등. */
/**
 * 이 잡의 **다음 턴용 스티어 채널**로 교체한다 (2026-08-19).
 *
 * ★왜 필요한가 — 라이브에서만 드러난 것: 채널의 수명은 **턴 단위**다.
 *  claude 어댑터는 첫 result 에서 `input.steering.close()` 를 부른다(스트리밍 입력
 *  데드락 수정). 그런데 잡의 스티어 **정체성**은 턴을 가로지른다 — 매니저가 자식을
 *  거두려고 턴을 이어 돌 때, 닫힌 채널을 재사용하면 `stream()` 이 즉시 끝나
 *  "기다렸다" 고 착각하고 그냥 빠져나온다(실측: 거두기 루프가 로그만 찍고 0초 만에
 *  탈출, 매니저가 자식보다 먼저 done). 그래서 라운드마다 **새 채널**로 간다.
 *
 *  이전 채널의 잔여는 **버리지 않고 반환**한다 — 교체 순간 도착한 결과가 조용히
 *  사라지면 거두기의 의미가 없다.
 *
 * @returns 새 채널과, 이전 채널에 남아 있던 메시지(호출자가 이어받아야 한다).
 */
export const rotateSteerChannel = (
  jobId: string,
): { channel: SteeringChannel; leftover: SteeringInput[] } => {
  const prev = steerChannels.get(jobId);
  const channel = createSteeringChannel();
  // ★새 채널을 **먼저** 등록한다 — 등록 전에 drain 하면 그 사이 도착분이 닫힌 채널로 간다.
  steerChannels.set(jobId, channel);
  const leftover = prev !== undefined ? prev.drain() : [];
  return { channel, leftover };
};

/**
 * 잡의 **결과 수신함** — 자식이 돌려주는 결과 전용. 사용자 개입(steering)과 **다른 큐**다.
 *
 * ★왜 갈랐나 (라이브 3차 실측, 2026-08-19): 같은 큐에 넣으면 결과가 매니저의 *진행 중인*
 *  턴으로 들어가고, claude 어댑터가 그걸 SDK 에 먹여 **새 턴**이 열린다. 그런데 어댑터의
 *  턴 경계 가드는 "첫 result 이후 메시지 = 남의 턴" 으로 보고 그 답을 버린다(그 가드는
 *  2026-08-09 실사고 — 빈 말풍선 — 에서 태어난 것이라 옳다). 결과: 매니저가 합계를
 *  **계산했는데 그 답이 버려졌다**(로그: turn-boundary 경고 뒤 assistant 2건, FINALIZE 31자).
 *
 *  두 큐는 소비자도 목적도 다르다:
 *   - 개입(steering) → 어댑터가 진행 중 턴에 끼워넣는다. "그만해" 는 즉시 닿아야 한다.
 *   - 결과(result)  → **거두기 루프**만 읽고, 이어지는 턴의 입력이 된다.
 *  갈라두면 경합이 사라진다 — 결과가 언제 도착하든 항상 같은 경로로 처리된다.
 */
const jobResultChannels = new Map<string, SteeringChannel>();

/**
 * 결과 수신함 조회 — **배선 검사용**. 적대 검토(2026-08-20 B2)에서 러너가 자기 것이 아닌
 * 채널을 등록해도 초록이었다(린트가 호출 *문자열*만 봤다). 그러면 자식 결과가 고아 채널로
 * 가고 매니저는 상한까지 매달린다.
 */
export const getJobResultChannel = (jobId: string): SteeringChannel | undefined =>
  jobResultChannels.get(jobId);

export const setJobResultChannel = (jobId: string, ch: SteeringChannel): void => {
  jobResultChannels.set(jobId, ch);
};
export const clearJobResultChannel = (jobId: string): void => {
  jobResultChannels.delete(jobId);
};

/** 이 잡의 **현재** 스티어 채널 — 소유자(러너)가 stale 참조를 들지 않게 레지스트리를 본다. */
export const getSteerChannel = (jobId: string): SteeringChannel | undefined =>
  steerChannels.get(jobId);

export const clearSteerChannel = (jobId: string): void => {
  steerChannels.delete(jobId);
};

/**
 * 스티어 **시도**의 결과 — 전달된 것과 유실된 것을 같은 어휘로 센다.
 *  - delivered : 적재 성공(다음 model-call 경계에서 반영)
 *  - closed    : 매니저 턴이 막 닫힘(간발의 차 유실)
 *  - absent    : 그런 매니저 없음·스티어 비활성
 *  - no-target : 호출부가 대상을 못 고름(이미 끝난 매니저·이름 오타 — steerJob 도달 전)
 *  - other-session: 대상이 **다른 대화**의 매니저라 의도적으로 거절(오주입 방지)
 */
export type SteerOutcome =
  | "delivered"
  | "closed"
  | "absent"
  | "no-target"
  | "other-session";

/**
 * 스티어 시도를 관측면에 남긴다 (2026-08-05, ADR `docs/decisions/2026-08-03-steer-observability.md`).
 *
 * ★종전엔 스티어가 **어디에도 안 남았다** — 이벤트 0건·DB 0건·대시보드 표시 없음. 그 턴의 도구
 *  반환값이 유일한 흔적이라 사용자는 전달 여부를 확인할 수단이 없었고, 사후에 "이 매니저가 왜
 *  저렇게 했지" 를 볼 때 **스티어가 있었다는 사실 자체를 몰랐다**(로그가 1차 진단면이라는 원칙
 *  정면 위반). 이름(label)을 덮어쓰는 대신 타임라인에 쌓는 이유도 같다 — 원래 의도(label·task)와
 *  변경(스티어)이 **둘 다** 보존된다.
 *
 * 발행자가 여기 하나인 이유: 잡 좌표가 있는 결과(delivered/closed/absent)는 steerJob 이 직접
 * 부르고, 대상을 못 고른 결과(no-target/other-session)는 **steerJob 에 도달조차 못 하므로**
 * 호출부(steer_worker 도구)가 같은 함수를 부른다 — 경로는 둘, 발행 지점은 하나(중복 판단 0).
 *
 * best-effort: publishWorkerLifecycle 동형으로, 관측 발행 실패가 스티어를 무르지 않는다.
 */
export const publishSteerAttempt = (info: {
  /** 사용자 원문(framing 없는 raw) — 무엇을 얹으려 했는지. */
  message: string;
  outcome: SteerOutcome;
  /** 대상 잡 — 못 고른 경우(no-target) 생략. */
  jobId?: string;
  /** 호출부가 지목에 쓴 이름. 생략 시 잡 레코드의 label 로 채운다. */
  label?: string;
  /** 보낸 소환자 작업(`SteeringInput.from`) — 비면 사용자(메인 비서가 옮긴 말). */
  from?: string;
  /** 지시가 아니라 **반송**이다 — 이 작업이 소환자 지시를 못 읽고 끝나 돌려준 것(`returnUnappliedToSummoner`). `from` 과 뜻을 겹쳐 쓰지 않는다. */
  returnedBy?: string;
  /** 작업 쪽 글(자식 결과·반송 — `SteeringInput.source`)이면 `"job"`. 소비처가 지시와 가른다(셸 대기의 «새 지시» 깨움 등 — `isJobSide`). */
  source?: "job";
  /** 작업자 알림의 **배달**(자식 → 소환자 매니저, `SteeringInput.noticeOf`) — 보낸 잡과 알림 id(설계 §18-8). */
  noticeOf?: { jobId: string; noticeId: string };
  /** 알림에 대한 **답 시도**(소환자 → 그 작업자)의 `notice_id` — 연결 식별자일 뿐, 답 확정은 `worker.notice{answered}` 가 말한다. */
  answersNoticeId?: string;
}): void => {
  try {
    const job = info.jobId !== undefined && info.jobId !== "" ? getJob(info.jobId) : undefined;
    getEventBus().publish({
      type: "worker.steered",
      ts: Date.now(),
      payload: {
        jobId: info.jobId ?? "",
        label: info.label ?? job?.label ?? "",
        outcome: info.outcome,
        ...(info.from !== undefined ? { fromJobId: info.from, fromLabel: getJob(info.from)?.label ?? "" } : {}),
        ...(info.returnedBy !== undefined ? { returnedByJobId: info.returnedBy, returnedByLabel: getJob(info.returnedBy)?.label ?? "" } : {}),
        ...(info.source === "job" ? { source: "job" } : {}),
        // 알림 배달 — 보낸 잡의 이름까지(이벤트 `label` 은 **대상** 잡의 것이라 카드가 «'C' 의 알림» 을 그리려면 따로 든다).
        ...(info.noticeOf !== undefined
          ? { noticeOf: { jobId: info.noticeOf.jobId, noticeId: info.noticeOf.noticeId, label: getJob(info.noticeOf.jobId)?.label ?? "" } }
          : {}),
        ...(info.answersNoticeId !== undefined ? { answersNoticeId: info.answersNoticeId } : {}),
        // 지시 원문 — 길이 컷(이벤트/버퍼 바운드, worker.* 의 task/result 컷과 동형).
        message: info.message.slice(0, 500),
        ...(job !== undefined
          ? {
              threadKey: job.threadKey,
              // 원 세션 — 대시보드 세션 스코프 필터가 worker.* 와 같은 근거로 판정.
              ownerThreadKey: resolveOwnerThreadKey(job.threadKey),
              kind: job.kind ?? "worker",
            }
          : {}),
      },
    });
  } catch {
    /* noop — 관측 발행 실패가 스티어를 무르지 않는다. */
  }
};

/**
 * 돌고 있는 매니저에 지시를 얹는다.
 *
 * @returns "delivered"=적재 성공(다음 model-call 경계에서 반영) /
 *          "closed"=턴이 이미 닫힘(막 끝났다) / "absent"=그런 매니저 없음·스티어 비활성.
 *
 * ★반영 시점은 **다음 model-call 경계**다 — 매니저가 10분짜리 Bash 안이면 그때까지 대기한다
 *  (선점 없음). 호출부가 이 사실을 사용자에게 정직하게 고지해야 한다(cancel_worker 가
 *  "즉시는 아닐 수 있음" 을 고지하는 것과 같은 이유).
 *
 * 결과와 무관하게 `worker.steered` 를 발행한다 — 유실(closed/absent)이야말로 사후에 세어야
 * 하는 값이다(publishSteerAttempt 주석 참조).
 */
export const steerJob = (
  jobId: string,
  msg: SteeringInput,
  /**
   * `resetStallClock: false` = 이 배달은 **판단이 아니다**. 기본은 true(사람·모델의 개입).
   * 시스템이 자기 점검 보고를 부모에게 넣는 경로만 false 를 준다 — 안 그러면 시스템이
   * 자기 시계를 스스로 미루고 굳은 잡이 영원히 안 죽는다(2026-08-23 2라운드 F2 실측).
   */
  opts?: {
    resetStallClock?: boolean;
    /** 관측에 «반송» 으로 남긴다(`publishSteerAttempt` 의 같은 칸). */ returnedBy?: string;
    /** 관측에 «알림 답 시도» 로 남긴다(`publishSteerAttempt` 의 같은 칸). */ answersNoticeId?: string;
    /** 보낸 대화(세션이 보낸 지시) — 완료 알림이 «이 대화» 와 «다른 대화» 를 가른다(`followupBlock`). */ fromThread?: string;
  },
): "delivered" | "closed" | "absent" => {
  const outcome = ((): "delivered" | "closed" | "absent" => {
    if (!WORKER_STEERING_ENABLED) return "absent";
    const ch = steerChannels.get(jobId);
    if (ch === undefined) return "absent";
    if (ch.push(msg)) return "delivered";
    // ★채널이 닫혔다 — 그런데 **잡이 아직 돌면** 그건 "못 받는다" 가 아니라 *이 턴의*
    //  채널이 닫혔을 뿐이다. claude 어댑터는 첫 result 에서 steering 을 닫는데(스트리밍
    //  데드락 수정), 그 뒤로도 잡은 살아서 다음 턴을 돌 수 있다. 그 창에 도착한 것을
    //  "closed" 로 처리하면 조용히 갈라진다 — 실측(2026-08-19): 매니저가 띄운 자식 셋 중
    //  **하나만** 그 창에 끝나서 매니저를 못 만나고 세션으로 새어, 지휘자의 합계가 틀렸다.
    //  채널 수명은 턴 단위지만 잡의 스티어 **정체성**은 턴을 가로지른다 — 갈아끼우고 넣는다.
    const job = jobs.get(jobId);
    if (job === undefined || job.status !== "running") return "closed";
    const rot = rotateSteerChannel(jobId);
    for (const m of rot.leftover) rot.channel.push(m); // 이전 잔여 보존(순서 유지).
    return rot.channel.push(msg) ? "delivered" : "closed";
  })();
  // ★개입은 곧 "이 잡을 계속 두겠다" 는 판단이다 — 점검 시계를 되돌린다 (2026-08-23).
  //  종전엔 사용자가 "계속 둬" 라고 답해도 되돌릴 수단이 없었다: 진짜 굳은 잡은 활동이
  //  안 나므로 앵커가 안 밀리고, `stallReports` 는 `checkinTick` 만 쓰기 때문에 카운터가
  //  계속 올라가 결국 죽었다. 점검 문구가 "지시를 한 번 주면 초기화됩니다" 라고 말하므로
  //  **여기서 그 말을 참으로 만든다**(문구만 고치면 거짓말이 된다).
  // 진행 중 받은 추가 지시 — 완료 알림이 «맡긴 임무» 와 함께 싣는다(`WorkerJobRecord.followups`). 접수된 지시만 · 작업 쪽 글 제외.
  if (outcome === "delivered" && !isJobSide(msg) && msg.raw.trim() !== "") {
    const job = jobs.get(jobId);
    if (job !== undefined) (job.followups ??= []).push({ raw: msg.raw, at: msg.ts, ...(msg.from !== undefined ? { from: msg.from } : {}), ...(opts?.fromThread !== undefined ? { fromThread: opts.fromThread } : {}) });
  }
  if (outcome === "delivered" && opts?.resetStallClock !== false) {
    const job = jobs.get(jobId);
    if (job !== undefined && job.status === "running") {
      job.stallReports = 0;
      job.lastActivityAt = Date.now();
      const ev = evidence.get(jobId);
      if (ev !== undefined) ev.lastActivityAt = Date.now();
    }
  }
  publishSteerAttempt({
    jobId, message: msg.raw, outcome,
    ...(msg.from !== undefined ? { from: msg.from } : {}),
    ...(opts?.returnedBy !== undefined ? { returnedBy: opts.returnedBy } : {}),
    ...(isJobSide(msg) ? { source: "job" as const } : {}),
    ...(msg.noticeOf !== undefined ? { noticeOf: msg.noticeOf } : {}),
    ...(opts?.answersNoticeId !== undefined ? { answersNoticeId: opts.answersNoticeId } : {}),
  });
  return outcome;
};

// ─── 작업자 알림 `notify_owner` (2026-10-25, 설계 `docs/decisions/2026-10-23-notify-owner-design.md`) ─────
// 작업자가 소환자만 풀 수 있는 것을 **한 줄 알리고 계속 일한다.** 판단(형식·중복·상한·수신함)은 `job-notice.ts`, 여기는 배달 배선이다 —
// 잡 맵·스티어·메인 핸들러가 여기 산다. ★작업자 도구 호출은 **아무것도 기다리지 않는다**: 갈래와 수신함 넣기는 동기, 메인 합성 턴은
// 줄만 세우고(`void`) 기다리지 않는다 — 기다리면 그게 차단형이다(보류된 `ask_owner`).

/** `worker.notice` 의 결과 어휘(설계 §8). 거절도 남긴다 — 남발·오용을 사후에 셀 수 있게. */
export type NoticeOutcome = "sent" | "duplicate" | "cap" | "rejected" | "taken" | "skipped" | "answered";

const publishNotice = (
  job: WorkerJobRecord,
  outcome: NoticeOutcome,
  n?: JobNotice,
  extra?: { route?: NoticeRoute; target?: string; redelivery?: boolean; reason?: string },
): void => {
  try {
    getEventBus().publish({
      type: "worker.notice",
      ts: Date.now(),
      payload: {
        jobId: job.jobId,
        label: job.label,
        kind: job.kind,
        threadKey: job.threadKey,
        // 원 세션 — 대시보드 세션 스코프 필터가 worker.* 와 같은 근거로 판정.
        ownerThreadKey: resolveOwnerThreadKey(job.threadKey),
        outcome,
        // ★카드 재료는 잡 레코드·목록 응답과 **같은 이름 같은 모양**(설계 §7.1 R3 #1) — `{noticeId, text, at, answeredAt?}`.
        ...(n !== undefined
          ? { noticeId: n.id, text: n.text, at: n.at, ...(n.answeredAt !== undefined ? { answeredAt: n.answeredAt } : {}) }
          : {}),
        ...(extra?.target !== undefined ? { target: extra.target } : {}),
        ...(extra?.route !== undefined ? { route: extra.route } : {}),
        ...(extra?.redelivery === true ? { redelivery: true } : {}),
        ...(extra?.reason !== undefined ? { reason: extra.reason } : {}),
      },
    });
  } catch {
    /* 관측 발행 실패가 알림을 무르지 않는다. */
  }
};

/** 로그 한 줄(1차 진단면 — 판정 재료를 싣는다, 설계 §8). */
const logNotice = (job: WorkerJobRecord, n: JobNotice, what: string): void => {
  console.log(
    `[job-notice] '${job.label}' (${job.kind}:${job.jobId}) ${n.id} ${(job.notices ?? []).length}/${NOTICE_CAP_PER_JOB} · ` +
      `target=${n.target === "" ? "-" : n.target} · ${what} · ${[...n.text].length}자`,
  );
};

/** 꺼냈다 — 상태를 확정하고 한 번 발행한다. 이미 꺼낸 것을 다시 꺼낼 일은 수신함이 막는다(한 번 꺼내기). */
const markNoticeTaken = (it: InboxItem, route: NoticeRoute): void => {
  const job = jobs.get(it.jobId);
  const n = job?.notices?.find((x) => x.id === it.noticeId);
  if (job === undefined || n === undefined) return;
  n.state = "taken";
  n.route = route;
  publishNotice(job, "taken", n, { route, target: it.threadKey, ...(it.redelivery === true ? { redelivery: true } : {}) });
  logNotice(job, n, `taken route=${route}${it.redelivery === true ? " (재배달)" : ""}`);
};

/**
 * 설정이 꺼져 **배달하지 않고 끝낸** 알림(2026-11-02 G3·G4) — 기록은 남기고(`recorded`) 한 번 발행한다. 지우지 않는다(카드 «막힘» 줄·이벤트 보존).
 * 세션 알림 턴(`turn`)과 매니저 거두기 대기(`steer`)가 같이 쓴다.
 */
export const settleDisabledNotice = (jobId: string, noticeId: string, route: NoticeRoute, target: string): void => {
  const job = jobs.get(jobId);
  const n = job?.notices?.find((x) => x.id === noticeId);
  if (job === undefined || n === undefined) return;
  n.state = "recorded";
  publishNotice(job, "skipped", n, { route, target, reason: "disabled" });
  logNotice(job, n, `설정 꺼짐 — 배달하지 않고 기록만(route=${route})`);
};

const noticeItem = (job: WorkerJobRecord, n: JobNotice, threadKey: string, o: { note?: string; redelivery?: boolean }): InboxItem => ({
  jobId: job.jobId,
  noticeId: n.id,
  threadKey,
  label: job.label,
  kind: job.kind,
  text: n.text,
  at: n.at,
  ...(o.note !== undefined ? { note: o.note } : {}),
  ...(o.redelivery === true ? { redelivery: true } : {}),
  ...(n.repeatOf !== undefined ? { repeatOf: n.repeatOf } : {}),
});

/**
 * 도는 매니저의 지시 채널에 넣는다 — 점검과 같은 길(`resetStallClock:false` — 자식의 독백이 부모 점검 시계를 밀면 굳은 부모가 안 죽는다).
 * 넣기 = 꺼내기다(스티어는 되돌릴 수 없다 — 설계 §5.2). ★결과 수신함이 아니다 — 그 함은 매니저 본 턴이 끝난 뒤에야 읽힌다.
 */
const steerNoticeToManager = (managerJobId: string, it: InboxItem): "delivered" | "closed" | "absent" => {
  const r = steerRunningSummoner(managerJobId, {
    text: managerNoticeText(it), raw: it.text, ts: Date.now(), source: "job", noticeOf: { jobId: it.jobId, noticeId: it.noticeId },
  });
  if (r === "delivered") markNoticeTaken(it, "steer");
  return r;
};

/**
 * 세션 비서의 합성 턴을 **줄 세운다**(기다리지 않는다). 차례가 오면 `beforeTurn` 이 그 알림을 꺼낸다 — 이미 합류가 가져갔으면
 * 모델을 안 부르고 넘어간다(설계 §5.2 표).
 */
const enqueueNoticeTurn = (sender: WorkerJobRecord, it: InboxItem): void => {
  const handler = mainHandler;
  if (handler === undefined) {
    console.warn(`[job-notice] '${sender.label}' ${it.noticeId} — 메인 핸들러 미등록: 합성 턴 없이 수신함에만(합류만 꺼낼 수 있다)`);
    return;
  }
  const report = { ...sender, threadKey: it.threadKey };
  const msg = summonerTurnMessage(report, sessionNoticeText(it), "worker-notice", () => {
    const got = takeNotice(it.threadKey, it.jobId, it.noticeId);
    if (got === undefined) {
      const job = jobs.get(it.jobId);
      const n = job?.notices?.find((x) => x.id === it.noticeId);
      if (job !== undefined && n !== undefined) publishNotice(job, "skipped", n, { route: "turn", target: it.threadKey });
      return "작업자 알림이 이미 다른 자리(합류)로 전달돼 건너뜀";
    }
    // ★설정이 꺼졌으면(2026-11-02 G3) 알림을 처리하려고 따로 여는 이 턴을 모델 없이 건너뛴다 — 꺼낸 **뒤**에 본다: 합류가 먼저 가져간 알림
    //  (위 갈래)의 `taken/join`·`answeredAt` 은 건드리지 않는다. 꺼낸 알림은 수신함에 되돌리지 않는다(그 알림의 전용 배달이 여기서 끝났다).
    if (!loadNotifyOwnerEnabled()) {
      settleDisabledNotice(got.jobId, got.noticeId, "turn", got.threadKey);
      return "작업자 알림이 설정에서 꺼져 있어 모델 없이 건너뜀";
    }
    markNoticeTaken(got, "turn");
    return null;
  });
  try {
    // ★`queueHandler` 는 부른 그 자리에서 줄을 선다(동기) — 순서(«완료 → 알림») 가 이 호출 순서로 정해진다(설계 §5.5-3).
    void Promise.resolve(handler(msg)).catch((e: unknown) => {
      console.error(`[job-notice] '${sender.label}' ${it.noticeId} 알림 턴 실패: ${e instanceof Error ? e.message : String(e)}`);
    });
  } catch (e) {
    console.error(`[job-notice] '${sender.label}' ${it.noticeId} 알림 턴을 못 세움: ${e instanceof Error ? e.message : String(e)}`);
  }
};

/**
 * 받을 스레드 `T` 를 정해 배달한다(설계 §5.1·5.2). 반환 = 작업자에게 돌려줄 «어디로 갔나» 한 줄 + (재배달이면) 미뤄 세울 턴.
 *  - 도는 소환자 매니저: 그 매니저 턴이 **합류 중**이면 수신함에만(합류가 꺼낸다), 아니면 곧바로 스티어. 스티어가 안 닿으면(`absent`·`closed`)
 *    **그 자리에서 부모를 건너뛰고** 소유 세션으로 올린다(`T` 를 다시 구하지 않는다 — 같은 부모가 다시 나온다).
 *  - 세션: 수신함에 넣고 **동시에** 합성 턴을 줄 세운다. 세션 턴이 합류 중이면 그 합류가 먼저 꺼낸다.
 *  - 없음: 기록만.
 */
const routeNotice = (
  job: WorkerJobRecord,
  n: JobNotice,
  o: { redelivery?: boolean; deferTurn?: boolean; announce?: boolean },
): { where: string; enqueueTurn?: () => void } => {
  let announced = o.announce !== true; // 첫 배달만 «sent» 를 한 번 낸다(재배달은 이미 냈다).
  const announce = (): void => {
    if (announced) return;
    announced = true;
    publishNotice(job, "sent", n, { target: n.target });
  };
  let note: string | undefined;
  const parentId = runningSummonerJobId(job);
  if (parentId !== undefined) {
    const T = `worker:${parentId}`;
    const pLabel = jobs.get(parentId)?.label ?? parentId;
    n.target = T;
    n.state = "queued";
    announce();
    const it = noticeItem(job, n, T, { ...(o.redelivery === true ? { redelivery: true } : {}) });
    if (isNoticeJoining(T)) {
      putNotice(it);
      logNotice(job, n, "소환자 매니저가 합류 중 — 수신함(합류가 꺼냄)");
      return { where: `당신을 기다리던 소환자 매니저 '${pLabel}' 에게 바로 보냈습니다(지금 당신을 기다리는 중).` };
    }
    const r = steerNoticeToManager(parentId, it);
    if (r === "delivered") {
      return { where: `소환자 매니저 '${pLabel}' 에게 보냈습니다 — 그 매니저의 다음 판단 시점에 봅니다.` };
    }
    console.warn(`[job-notice] '${job.label}' ${n.id} — 소환자 매니저 ${parentId} 에게 못 넣음(${r}) — 소유 세션으로 올린다`);
    note = `(이 작업을 띄운 매니저 '${pLabel}' 에게 전할 수 없어 대화로 올렸습니다)`;
  } else {
    const pid = parentJobIdOf(job.threadKey);
    // 소환자가 잡인데 이미 끝났다 — 기록만으로 두지 않고 위로 올린다(설계 §5.4: 기록만이면 10-23 의 2시간 20분이 그대로 재현된다).
    if (pid !== undefined) note = `(이 작업을 띄운 매니저 '${jobs.get(pid)?.label ?? pid}' 는 이미 끝나 대화로 올렸습니다)`;
  }
  const owner = resolveOwnerThreadKey(job.threadKey);
  if (owner === "" || parentJobIdOf(owner) !== undefined) {
    n.target = "";
    n.state = "recorded";
    announce();
    console.warn(`[job-notice] '${job.label}' (${job.kind}:${job.jobId}) ${n.id} — 받을 소환자를 못 찾아 기록만(thread=${job.threadKey})`);
    return { where: "받을 소환자를 찾지 못해 기록만 남겼습니다 — 결과 보고 첫 줄에 적으세요." };
  }
  n.target = owner;
  n.state = "queued";
  announce();
  const it = noticeItem(job, n, owner, { ...(note !== undefined ? { note } : {}), ...(o.redelivery === true ? { redelivery: true } : {}) });
  const joining = isNoticeJoining(owner);
  putNotice(it);
  logNotice(job, n, `세션 ${owner} — ${joining ? "합류 중(합류가 꺼냄) · " : ""}합성 턴${o.deferTurn === true ? "(완료 턴 뒤로)" : ""}`);
  const enqueue = (): void => enqueueNoticeTurn(job, it);
  const where = joining
    ? "당신을 기다리던 소환자(대화의 비서)에게 바로 보냈습니다."
    : "대화의 비서에게 보냈습니다 — 비서가 다른 일을 하는 중이면 그 뒤에 봅니다.";
  if (o.deferTurn === true) return { where, enqueueTurn: enqueue };
  enqueue();
  return { where };
};

/**
 * `notify_owner` 도구 호출 한 번(설계 §4) — 신원 → 형식 → 중복 → 상한 → 기록 → 배달 → 반환. **never-throw**: 배달 실패는 «기록만» 으로.
 * @param turnThreadKey 이 턴의 좌표(`worker:<id>`/`agent:<id>`) — 런타임이 만든 턴 입력이지 모델 인자가 아니다.
 */
export const notifyOwner = (turnThreadKey: string, message: unknown): string => {
  const jobId = parentJobIdOf(turnThreadKey);
  const job = jobId !== undefined ? jobs.get(jobId) : undefined;
  if (job === undefined || job.status !== "running") {
    console.warn(`[job-notice] 작업자 턴이 아닌 호출 거절 (thread=${turnThreadKey})`);
    return `작업자 턴이 아닙니다 — 이 도구는 실행 중인 매니저·서브에이전트만 씁니다. 보내지 않았습니다.\n${KEEP_WORKING}`;
  }
  // ★설정이 꺼져 있으면(2026-11-02 G2, 기본 꺼짐) 기록·수신함·배달·합성 턴 0 — 켜진 채 시작한 턴이 도는 중에 끄면 이미 등록된 도구가 여기로 온다.
  //  거절도 남긴다(남발·오용을 사후에 셀 수 있게 — 대시보드는 rejected 를 그리지 않는다).
  if (!loadNotifyOwnerEnabled()) {
    publishNotice(job, "rejected", undefined, { reason: "disabled" });
    console.warn(`[job-notice] '${job.label}' (${job.kind}:${job.jobId}) 거절 — 설정 꺼짐(jobs.notifyOwner.enabled)`);
    return `작업자 개입 요청(request_owner_intervention)이 설정에서 꺼져 있어 보내지 않았습니다. 막힘은 결과 보고 첫 줄에 적으세요.\n${KEEP_WORKING}`;
  }
  const prior = job.notices ?? [];
  const c = checkNotice(prior, message);
  if (c.kind === "rejected") {
    publishNotice(job, "rejected", undefined, { reason: c.reason });
    console.warn(`[job-notice] '${job.label}' (${job.kind}:${job.jobId}) 거절 — ${c.reason}`);
    return `빈 알림이라 보내지 않았습니다 — 현재 상황과 필요한 개입을 쓰세요.\n${KEEP_WORKING}`;
  }
  if (c.kind === "duplicate") {
    publishNotice(job, "duplicate", c.prior);
    logNotice(job, c.prior, "중복 — 배달 0 · 상한 미소모");
    const mins = Math.max(0, Math.round((Date.now() - c.prior.at) / 60_000));
    return (
      `이미 ${mins}분 전에 같은 알림(${c.prior.id})을 보냈습니다(답 없음) — ` +
      `다시 보내지 않았습니다.\n${KEEP_WORKING}`
    );
  }
  if (c.kind === "cap") {
    publishNotice(job, "cap");
    console.warn(`[job-notice] '${job.label}' (${job.kind}:${job.jobId}) 상한 ${NOTICE_CAP_PER_JOB}회 — 거절`);
    return `이 작업의 알림 상한(${NOTICE_CAP_PER_JOB}회)을 다 썼습니다 — 보내지 않았습니다. 결과 보고 첫 줄에 적으세요.\n${KEEP_WORKING}`;
  }
  const n: JobNotice = { id: c.id, at: Date.now(), text: c.text, target: "", state: "recorded", ...(c.repeatOf !== undefined ? { repeatOf: c.repeatOf } : {}) };
  job.notices = [...prior, n];
  try {
    const r = routeNotice(job, n, { announce: true });
    return `알림 ${n.id} — ${r.where}\n${KEEP_WORKING}`;
  } catch (e) {
    console.error(`[job-notice] '${job.label}' ${n.id} 배달 실패 — 기록만: ${e instanceof Error ? e.message : String(e)}`);
    return `알림 ${n.id} — 배달에 실패해 기록만 남겼습니다. 결과 보고 첫 줄에 적으세요.\n${KEEP_WORKING}`;
  }
};

/** `T` 앞 대기 알림이 있나 — 합류(`wait_for_worker`)의 깨우기 조건. */
export const hasNoticesFor = (threadKey: string): boolean => hasNotices(threadKey);

/**
 * 합류가 `T` 앞 알림을 **전부** 꺼낸다(설계 §5.3). ★꺼내기와 반환 사이에 `await` 가 없어야 한다 — 호출자(합류)가 꺼낸 그 동기 구간에서
 * 반환 문자열을 만든다. 신호가 선 합류는 부르지 않는다(받을 턴이 이미 죽었다).
 */
export const takeNoticesForJoin = (threadKey: string): InboxItem[] => {
  const items = takeNotices(threadKey);
  for (const it of items) markNoticeTaken(it, "join");
  return items;
};

/**
 * 합류가 **꺼내지 않고 끝났을 때**(시한·중단·예외) 남은 `T` 앞 알림을 받을 자리로 넘긴다 — «결과를 잃지 않는 쪽으로 실패» 를 알림에도
 * (`releaseJobJoin` 과 같은 규칙, 설계 §5.2). `T` 가 매니저면 그 스티어로(안 닿으면 소유 세션), 세션이면 이미 줄 선 합성 턴이 받는다.
 * 같은 스레드의 다른 합류가 아직 있으면 그 합류가 꺼낸다.
 */
export const flushNoticeJoin = (threadKey: string): void => {
  if (isNoticeJoining(threadKey) || !hasNotices(threadKey)) return;
  const managerId = parentJobIdOf(threadKey);
  if (managerId === undefined) return; // 세션 — 알림마다 합성 턴이 이미 줄 서 있다.
  for (const it of takeNotices(threadKey)) {
    const sender = jobs.get(it.jobId);
    const n = sender?.notices?.find((x) => x.id === it.noticeId);
    if (sender === undefined || n === undefined) continue;
    const redo: InboxItem = { ...it, redelivery: true };
    const r = steerNoticeToManager(managerId, redo);
    if (r === "delivered") continue;
    console.warn(`[job-notice] '${sender.label}' ${n.id} — 합류 미수령 뒤 매니저 ${managerId} 에게도 못 넣음(${r}) — 소유 세션으로`);
    routeNoticeToOwner(sender, n, `(이 작업을 띄운 매니저 '${jobs.get(managerId)?.label ?? managerId}' 에게 전할 수 없어 대화로 올렸습니다)`);
  }
};

/** 소유 세션으로 바로 올린다(부모 매니저를 건너뜀) — 합류 미수령 뒤 스티어마저 안 닿을 때. */
const routeNoticeToOwner = (job: WorkerJobRecord, n: JobNotice, note: string): void => {
  const owner = resolveOwnerThreadKey(job.threadKey);
  if (owner === "" || parentJobIdOf(owner) !== undefined) {
    n.target = "";
    n.state = "recorded";
    console.warn(`[job-notice] '${job.label}' ${n.id} — 받을 소환자를 못 찾아 기록만`);
    return;
  }
  n.target = owner;
  n.state = "queued";
  const it = noticeItem(job, n, owner, { note, redelivery: true });
  putNotice(it);
  logNotice(job, n, `세션 ${owner} 로 올림(재배달)`);
  enqueueNoticeTurn(job, it);
};

/**
 * 막 끝나는 소환자 매니저의 **읽지 못한 알림**을 다시 배달한다(설계 §5.5). `deliverCompletion` 이 상태 마킹 **직후 동기로** 부른다 —
 * 수신함엔 지금 넣고(완료 턴이 그 자식을 합류하면 즉시 꺼낸다), 세션 합성 턴은 돌려준 함수로 **완료 턴을 줄 세운 바로 다음**에 세운다.
 * 보낸 작업자가 이미 끝났으면 다시 보내지 않는다(그 완료가 같은 환원으로 올라간다). 재배달은 상한·중복 계산에 안 든다.
 */
const redeliverLeftoverNotices = (leftover: readonly SteeringInput[]): (() => void) => {
  const later: Array<() => void> = [];
  for (const m of leftover) {
    if (m.noticeOf === undefined) continue;
    const sender = jobs.get(m.noticeOf.jobId);
    const n = sender?.notices?.find((x) => x.id === m.noticeOf!.noticeId);
    if (sender === undefined || n === undefined) continue;
    if (sender.status !== "running") {
      console.log(`[job-notice] '${sender.label}' ${n.id} — 소환자가 못 읽고 끝났지만 보낸 작업자도 끝나 재배달 안 함`);
      continue;
    }
    try {
      const r = routeNotice(sender, n, { redelivery: true, deferTurn: true });
      if (r.enqueueTurn !== undefined) later.push(r.enqueueTurn);
    } catch (e) {
      console.error(`[job-notice] '${sender.label}' ${n.id} 재배달 실패: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  let fired = false;
  return () => {
    if (fired) return;
    fired = true;
    for (const f of later) f();
  };
};

/** 이 잡의 알림 하나 — `steer_worker(notice_id)` 의 답 연결이 본다. */
export const findJobNotice = (jobId: string, noticeId: string): JobNotice | undefined =>
  jobs.get(jobId)?.notices?.find((n) => n.id === noticeId);

/**
 * 답 확정 — **`notice_id` 일치 AND 지시 전달(delivered)** 일 때만 호출자가 부른다(설계 §5.6 R2 #1). 화면은 이 발행의 `answeredAt` 만 본다.
 */
export const markNoticeAnswered = (jobId: string, noticeId: string): boolean => {
  const job = jobs.get(jobId);
  const n = job?.notices?.find((x) => x.id === noticeId);
  if (job === undefined || n === undefined) return false;
  if (n.answeredAt === undefined) n.answeredAt = Date.now();
  publishNotice(job, "answered", n);
  logNotice(job, n, "답 확정(notice_id · delivered)");
  return true;
};

export interface WorkerAbort {
  /** runRegionA(input.abortSignal) 로 운반할 signal — 어댑터가 1층 idle 과 OR 결합. */
  signal: AbortSignal;
  /** 잡 정상/throw 종료 시 호출 — 타이머 해제 + 취소 레지스트리 해제(누수·오발화 0). 멱등. */
  done(): void;
}

/**
 * 잡 전용 abortSignal 발급 (2026-07-17 통합 — 기존 createWorkerAbort·createAgentAbort 일원화).
 * region 의 runWorkerJob(매니저)·spawn_agent 핸들러(서브에이전트)가 호출해
 * `RegionASdkInput.abortSignal` 로 주입한다(새 메커니즘 0, 값만 잡별 — architect §5).
 *
 * `opts.timeoutMs` 지정 시(매니저): 그 ms 에 WorkerTimeoutError 로 자동 abort(무한 매니저 봉쇄,
 * W-I6). 생략 시(서브에이전트): **타이머 없음 = cancel-only** — 서브는 부모 턴에 종속(awaited)
 * 되어 부모 턴 타임아웃/생명주기를 이미 따르므로 별도 상한이 부적절(이중·불일치 자동종료 방지).
 *
 * ★`timeoutMs` 가 **유한하지 않으면 타이머를 안 건다** (2026-08-22, 상한 무한화). 이 가드가
 *  없으면 정반대로 동작한다: `setTimeout(fn, Infinity)` 은 Node 가 **1ms 로 클램프**해서
 *  모든 잡이 시작하자마자 타임아웃으로 죽는다. "상한을 없앴다" 가 "상한을 1ms 로 만들었다"
 *  가 되는 부류라, 값이 아니라 **경로**를 나눈다.
 *
 * 어느 경우든 jobId 의 취소 훅을 setCancelHook 로 등록 → cancelJob(jobId) 이 WorkerCancelledError
 * 로 abort 가능(외부 취소). done() 이 타이머(있으면)+취소 훅을 clearCancelHook 로 해제한다.
 */
export const createJobAbort = (
  jobId: string,
  opts?: { timeoutMs?: number },
): WorkerAbort => {
  const ac = new AbortController();
  const ms = opts?.timeoutMs;
  let handle: ReturnType<typeof setTimeout> | undefined;
  if (ms !== undefined && Number.isFinite(ms)) {
    // ★`setTimeout` 은 2^31-1 을 넘으면 32-bit 오버플로로 **즉시 발화**한다. 무한만 막고
    //  큰 유한값을 그대로 넘기면 같은 함정에 빠진다 — 실측: `WORKER_TIMEOUT_MS=2147483647`
    //  (코드가 "안전한 최대치" 로 정의한 그 값!)을 주면 **모든 매니저가 11ms 에 실패**하고
    //  에러엔 "24.8일 상한 초과" 가 찍혀 원인 추적이 사실상 불가능했다(2026-08-23 검토 F2).
    handle = setTimeout(() => {
      if (!ac.signal.aborted) ac.abort(new WorkerTimeoutError(ms));
    }, asFiniteTimeoutMs(ms));
    (handle as { unref?: () => void }).unref?.();
  }
  setCancelHook(jobId, () => {
    if (!ac.signal.aborted) ac.abort(new WorkerCancelledError());
  });
  return {
    signal: ac.signal,
    done(): void {
      if (handle !== undefined) clearTimeout(handle);
      clearCancelHook(jobId);
    },
  };
};

/**
 * 진행 중 매니저/서브에이전트 취소(best-effort) — cancel_worker 도구(worker)·백그라운드
 * 잡 카드 중지 버튼(worker·agent 공통, U-I4 개정 2026-07-17)이 호출. abort 를 부르고 취소
 * 상태로 마킹한다. abort 는 LLM 스트림은 끊지만 hung MCP callTool 은 signal 미수신
 * (MCP 한계)이라 *다음 도구 경계*(최대 MCP_CALL_TIMEOUT)에서 멈춤 — 도구가 그 점 안내.
 *
 * @returns true=취소 신호 발사(running 잡 존재), false=대상이 없거나 이미 종료.
 */
/**
 * 이 잡의 **직계 자식**들 — threadKey 규약(`worker:<부모jobId>` / `agent:<부모jobId>`)이
 * 곧 부모 좌표다(resolveOwnerThreadKey 와 같은 규칙, 이름 열거 0).
 */
const directChildJobs = (parentJobId: string): WorkerJobRecord[] => {
  const out: WorkerJobRecord[] = [];
  for (const j of jobs.values()) {
    if (parentJobIdOf(j.threadKey) === parentJobId) out.push(j);
  }
  return out;
};

/**
 * 취소를 **자손 전체로** 전파한다 (2026-07-31 전체검토 P1).
 *
 * ★사고: `cancelJob` 이 그 jobId 의 훅 **하나만** 불렀다. 실측 재현 —
 *   `cancelJob(parent)=true / parent=cancelled / child=running / child abort 훅 호출 false`
 *  매니저를 중지시켜도 그 밑 서브에이전트가 자기 상한(SUBAGENT_TIMEOUT_MS)까지 모델을 계속 태우고,
 *  결과는 부모가 이미 abort 돼 폐기된다(돈만 나감). 더 나쁜 건 프롬프트의
 *  "진행 중인 백그라운드 작업" 줄이 **취소된 작업을 계속 진행 중이라고 메인에게 보고**한 것.
 *  `listLiveChildJobs`·`jobBelongsToSession` 라는 소속 판정이 이미 있는데 취소만 안 썼다.
 *
 * 깊이 우선으로 자식부터 취소한다(부모가 먼저 죽으면 자식이 고아가 된다). `seen` 으로
 * 순환을 닫는다 — threadKey 가 손상돼 자기참조가 생겨도 무한 재귀하지 않는다.
 */
const cancelDescendants = (parentJobId: string, seen: Set<string>): number => {
  let n = 0;
  for (const child of directChildJobs(parentJobId)) {
    if (seen.has(child.jobId)) continue;
    seen.add(child.jobId);
    n += cancelDescendants(child.jobId, seen);
    if (child.status !== "running") continue;
    markCancelled(child.jobId, CASCADE_CANCEL_REASONS[0]);
    const h = cancelHooks.get(child.jobId);
    if (h !== undefined) h();
    n += 1;
  }
  return n;
};


export const cancelJob = (jobId: string): boolean => {
  const job = jobs.get(jobId);
  if (job === undefined || job.status !== "running") return false;
  // 개정(U-I4, 2026-07-17): worker·agent 모두 취소 가능. 이전엔 kind==='worker' 만 통과시켜
  // awaited 서브에이전트를 하드 게이트했으나, 이제 agent 도 cancelHooks 에 훅이 등록된다:
  //  - spawn_agent MCP 경로(codex/openai + claude path=): createJobAbort(cancel-only).
  //  - claude native Task 경로: claude-agent-sdk.ts 가 setCancelHook 로 부모 턴 effectiveAc
  //    abort 훅을 등록(coarse, 턴 단위 — SDK per-Task abort 한계).
  // 따라서 코어에서 kind 로 막을 이유가 없다. WorkerJobKind 가 "worker"|"agent" 뿐이라 아래는
  // 사실상 항상 통과(방어적 명시 — 향후 kind 추가 대비).
  if (job.kind !== "worker" && job.kind !== "agent") return false;
  // 취소 상태를 먼저 마킹 — 이후 abort 가 runRegionA 를 reject 시키면 runner 의 catch 가
  // onWorkerComplete(error) 를 부르는데, 그 시점엔 이미 status="cancelled" 라 통지 문구가
  // 취소로 나간다(타임아웃과 구분). markCancelled 는 멱등(재호출 무해).
  // ★자식부터(깊이 우선) — 부모를 먼저 죽이면 자식이 고아가 된다.
  const cancelledChildren = cancelDescendants(jobId, new Set([jobId]));
  markCancelled(jobId, "사용자 요청으로 취소됨");
  const hook = cancelHooks.get(jobId);
  if (hook !== undefined) hook();
  if (cancelledChildren > 0) {
    console.log(
      `worker-jobs: '${job.label}' 취소 — 하위 작업 ${cancelledChildren}건 함께 중단(전파)`,
    );
  }
  return true;
};

// ─── thread 별 turn 직렬 큐 (architect §4, W-I4 보강) ────────────────────────
// 현 핸들러에 turn 직렬화 락 없음 → 완료-turn 재주입이 유저 interim 메시지와 같은
// thread resume 을 동시에 건드려 race. `Map<threadKey, Promise>` chain 으로 threadKey
// 별 직렬화(전역 락 아님 — 다른 thread 는 병렬). scheduler inFlight 의 thread 단위 일반화.

let idleListener: ((key: string) => void) | undefined;
export const onThreadIdle = (fn: (key: string) => void): void => { idleListener = fn; };
const threadTails = new Map<string, Promise<unknown>>();

// ─── 큐-취소 primitive (ADR 2026-07-15, 대기 중 메시지 취소) ──────────────────
// threadKey 별 *아직 시작 안 한* 큐 항목의 correlationId → marker 를 추적한다. 항목이
// 디큐(task 실행 직전)되면 marker.state="started"(취소 불가), 체인 settle 후 map 에서 제거.
// cancelQueuedTurn 이 디큐 전에 marker.cancelled=true 로 마킹하면, 체인이 그 항목에
// 도달했을 때 task 를 실행하지 않고 sentinel 로 no-op resolve → 순서 자리에서 즉시 다음으로.
// ★보존(구현 시 보존 목록 §1·§2): 단일-enqueue 레이어·`prev.then(task,task)` 체인·tail
// settle-무관 이음·map 엔트리 정리(누수 0)·재주입 deadlock 불변식(60d1777, onWorkerComplete
// 직접-호출·재주입 id 미부여) 전부 불변 — id 추적은 *얹기만* 한다. 스킵 항목도 반드시
// resolve 로 체인을 이어 뒤 항목 순서·병렬 threadKey 를 왜곡하지 않는다.
interface QueueMarker {
  state: "pending" | "started";
  cancelled: boolean;
  /** 시작 전 취소가 **처음** 확정되는 순간 한 번 부른다(선택지 답의 질문 재개방, 2026-10-28). 수명 = 이 marker(POST 응답과 무관). */
  onCancel?: () => void;
}
const pendingTurnIds = new Map<string, Map<string, QueueMarker>>();

/**
 * 취소된 큐 항목이 resolve 하는 sentinel — task 미실행 no-op 신호. POST /messages 핸들러가
 * 이 값을 감지해 `{replyText:"", cancelled:true}` 200 으로 응답한다(회색지대 G1, 정상 흐름·
 * 에러 아님). 일반 완료와 구분되는 유일 목적. 어댑터는 이 값을 읽지 않는다(큐 차원, #2).
 */
export const CANCELLED_TURN_RESULT: unique symbol = Symbol(
  "tiguclaw.cancelledQueuedTurn",
);

/** enqueueThreadTurn 결과가 큐-취소 no-op 인지 판정 — http-bridge POST 응답 분기용. */
export const isCancelledTurnResult = (v: unknown): boolean =>
  v === CANCELLED_TURN_RESULT;

/**
 * mid-turn steering 이 진행 턴에 append 됐음을 알리는 sentinel — CANCELLED_TURN_RESULT 의
 * 자매(둘 다 "POST /messages 핸들러 응답 마커"). steering 개입점(src/index.ts serializedHandler)
 * 은 새 턴을 만들지 않고 진행 턴에 메시지를 끼워넣은 뒤 *즉시* 이 값으로 resolve 한다 —
 * `channelHandler(msg)` 를 await 하는 POST /messages 가 **원래 턴 종료 전에** 반환하기 때문에,
 * 이 마커가 없으면 대시보드 클라가 그 200-반환을 "턴 완료"로 오인해 `setChatWorking(false)` →
 * 긴 codex 턴이 계속 도는데도 '작업 중'이 조기에 꺼진다(steering 조기-off 버그, 2026-07-20).
 * 마커를 받은 POST 핸들러는 `{replyText:"", steered:true}` 로 응답하고, 클라는 작업중을 유지한다
 * (실제 종료 = 원래 턴의 SSE channel.message.out/turn_done). 어댑터는 이 값을 읽지 않는다(#2).
 */
export const STEERED_TURN_RESULT: unique symbol = Symbol(
  "tiguclaw.steeredIntoActiveTurn",
);

/** serializedHandler 결과가 steering-append no-op 인지 판정 — http-bridge POST 응답 분기용. */
export const isSteeredTurnResult = (v: unknown): boolean =>
  v === STEERED_TURN_RESULT;

/**
 * 같은 threadKey 작업을 직렬화 — 앞 작업 settle(성공/실패 무관) 후 다음 시작.
 * 다른 threadKey 는 병렬. 작업 throw 가 체인을 끊지 않게 tail 은 항상 settle 로 잇는다.
 *
 * `opts.id`(클라 correlationId) 지정 시 그 항목을 큐-취소 대상으로 추적한다. 미지정 =
 * 익명 항목(취소 불가, 현행 동작 — 텔레그램·cli·스케줄·합성 turn 회귀 0).
 *
 * 반환 = 이 작업의 결과 Promise (호출자가 await 가능). 취소된 항목은 CANCELLED_TURN_RESULT
 * 로 resolve(task 미실행). chain 무결성은 내부 tail 이 보장.
 */
export const enqueueThreadTurn = <T>(
  threadKey: string,
  task: () => Promise<T>,
  opts?: { id?: string; onCancel?: () => void },
): Promise<T> => {
  // id 있으면 미시작 집합에 marker 등록(같은 threadKey 스코프 마지막 등록만 신뢰 — G4).
  const id = opts?.id !== undefined && opts.id !== "" ? opts.id : undefined;
  let marker: QueueMarker | undefined;
  if (id !== undefined) {
    marker = { state: "pending", cancelled: false, ...(opts?.onCancel !== undefined ? { onCancel: opts.onCancel } : {}) };
    let m = pendingTurnIds.get(threadKey);
    if (m === undefined) {
      m = new Map();
      pendingTurnIds.set(threadKey, m);
    }
    m.set(id, marker);
  }
  // 디큐(task 실행 직전) = "시작". 취소 마킹돼 있으면 task 미실행 no-op sentinel resolve.
  // 스킵도 resolve 로 체인을 이어 뒤 항목이 곧장 진행(순서 왜곡 0).
  const gatedTask = (): Promise<T> => {
    if (marker !== undefined) {
      marker.state = "started"; // 이 순간부터 취소 불가(already-started).
      if (marker.cancelled) {
        return Promise.resolve(CANCELLED_TURN_RESULT as unknown as T);
      }
    }
    return task();
  };
  const prev = threadTails.get(threadKey) ?? Promise.resolve();
  // 앞 작업이 reject 해도 다음이 실행되도록 catch 로 흡수한 prev 에 chain.
  const run = prev.then(() => gatedTask(), () => gatedTask());
  // tail 은 결과/에러 무관 settle 로 — chain 끊김 0. 최신 tail 만 추적(완료 후 정리).
  const tail = run.then(
    () => undefined,
    () => undefined,
  );
  threadTails.set(threadKey, tail);
  // tail(settle-safe) 종료 후: (1) 이 항목의 marker map 엔트리 정리(누수 0), (2) 그 사이
  // 새 turn 이 안 들어왔으면 threadTails 정리. tail 은 절대 reject 안 하므로 finally 안전.
  void tail.finally(() => {
    if (marker !== undefined && id !== undefined) {
      const m = pendingTurnIds.get(threadKey);
      if (m !== undefined && m.get(id) === marker) {
        m.delete(id);
        if (m.size === 0) pendingTurnIds.delete(threadKey);
      }
    }
    if (threadTails.get(threadKey) === tail) {
      threadTails.delete(threadKey);
      idleListener?.(threadKey);
    }
  });
  return run;
};

/**
 * 대기 중(미시작) 큐 항목 취소 — 멱등. http-bridge `POST /cancel-queued` 가 코어 export 인
 * 본 함수를 부른다(§0 단방향 — 코어는 http-bridge 를 모른다). `/stop`(러닝 턴 abort)의
 * 자매: 이건 아직 시작 안 된 특정 대기 항목을 correlationId 로 지목해 스킵한다.
 *  - "cancelled": 미시작 항목을 취소 마킹(체인 도달 시 no-op resolve).
 *  - "already-started": 이미 디큐돼 실행 중(취소 불가 — /stop 영역, G3).
 *  - "not-found": 해당 threadKey 에 그 id 없음(미상·완료 후 제거됨).
 */
export const cancelQueuedTurn = (
  threadKey: string,
  id: string,
): "cancelled" | "already-started" | "not-found" => {
  if (id === "") return "not-found";
  const m = pendingTurnIds.get(threadKey);
  const marker = m?.get(id);
  if (marker === undefined) return "not-found";
  if (marker.state === "started") return "already-started";
  // 멱등 — 중복 취소 무해. ★`onCancel` 은 **처음 확정될 때만** 부른다: 되돌린 뒤 다른 답이 그 질문을 다시 닫았을 수 있다(두 번째가 열면 이중 처리).
  if (!marker.cancelled) {
    marker.cancelled = true;
    marker.onCancel?.();
  }
  return "cancelled";
};


/** 이 스레드에 앞 턴(진행·대기)이 있나 — 새로 줄 서면 기다리는가의 정본(`inflightTurns` 는 훅 뒤에야 등록된다). */
export const threadHasQueuedTurn = (threadKey: string): boolean => threadTails.has(threadKey);

// ─── reply 클로저 재획득 (architect §3-b) ────────────────────────────────────
// 매니저는 원 turn 의 reply 클로저를 안 들고 있다(원 turn 종료). 재주입 turn 의 reply 를
// 채널명→send 매핑으로 재구성. dispatcher.ts 의 telegram/cli 분기와 *동일 의미* —
// 단 dispatcher 는 결과 텍스트 직접 push 였고, 여기선 핸들러 재진입의 reply 통로.
// (telegram threadKey "tg:<chatId>" → chatId 복원, cli → console.log.)

import { attachmentSenderFor, deliverOutbound, optionsPresenterFor } from "./outbound.js";
import type { ReplyOptions } from "../channels/types.js";
import {
  canonicalSessionChannel,
  isHumanSessionKey,
  isUserConversationThread,
  notifySessionThreadKey,
  telegramTargetFor,
} from "../store/sessions.js";
import {
  actionsSince, commitsMade, composeProgressNotice, isFileWriteTool, isProgressDue, pushRecentAction,
  type ProgressAction, type ProgressOutputs,
} from "./job-progress.js";
import { loadNotifyOwnerEnabled, readProgressNoticeSettings } from "./settings.js";
import { readLocale } from "./i18n.js";
// 통지 문구는 판정과 같은 자리(tool-watchdog)에서 만든다 — 두 곳에 두면 한쪽만 늙는다.
import { formatToolSlowNotice } from "./llm-runtime/tool-watchdog.js";
import { RESULT_JUDGMENT_GUIDANCE } from "./result-judgment.js";

/**
 * notifyDest 없는 잡의 *폴백* target 도출. 텔레그램은 `telegramTargetFor`(유일 판정 — 세션 id 를
 * chatId 로 쓰지 않는다), cli·미지원 채널은 target 무의미 → null.
 */
const deriveTargetFromThreadKey = (
  channel: ChannelName,
  threadKey: string,
): string | null => {
  if (channel === "telegram") return telegramTargetFor(threadKey);
  return null;
};

/**
 * generic 통지 목적지(dest)로 reply 클로저 재획득. 코어는 dest.channel("telegram" 등)만 보고
 * dispatch — *어느 플러그인이 dest 를 채웠는지*(scheduler 였는지)는 영원히 모른다(단방향 §6).
 * 라우팅·발송·관측은 core 단일 통로 deliverOutbound 에 위임(scheduler·file-watch·부팅통지와
 * 동일 로직 — 같은 걸 두 번 구현 X). 덕분에 매니저 완료 통지도 대시보드 chat_log 에 뜬다
 * (예전엔 raw 발송이라 안 보였음). 미지원 채널·발송 실패는 deliverOutbound 가 정직 처리.
 */
/**
 * 잡 보고·알림의 **세션 라벨** — 잡을 띄운 사람 대화(부모 매니저를 따라 올라간 원 세션)일 때만 (2026-10-26 텔레그램 세션 라벨 기준).
 * ★표시 세션(`notifySessionThreadKey`)을 쓰지 않는 이유: 그건 스케줄 등 내부 스레드를 **기본 세션에 보여 주는** 자리라, 라벨로 쓰면
 *  출처 없는 알림에 «기본 세션» 을 지어낸다. 원 세션이 사람 대화가 아니면 라벨 없음(종전 그대로).
 */
export const jobSessionLabel = (threadKey: string): { labelSession?: string } => {
  const owner = resolveOwnerThreadKey(threadKey);
  return owner !== "" && isHumanSessionKey(owner) ? { labelSession: owner } : {};
};

type JobNoticeOpts = {
  observe?: boolean;
  sessionThreadKey?: string;
  originThreadKey?: string;
  labelSession?: string;
  /**
   * 어느 턴의 답도 아닌 **턴 밖 통지**인가(2026-12-15) — 관측에 독립 출력 표식을 싣는다(`OutboundInput.standalone`).
   *  실패 raw 통지·재시작 중단 통지·잔여 지시 고지·회수 재발송이 넘긴다. 완료 안전망은 방금 돈 완료 턴의 답을 대신하므로 기본은 안 넘기고,
   *  완료 턴이 실패 안내를 이미 보낸 뒤에만 넘긴다(그 안내가 카드를 닫았다).
   */
  standalone?: true;
};

/**
 * 잡 통지 한 건 발송 — 관측했으면 그 좌표(egress 사본의 `copyOf`)를 돌려준다. 실패 = 던짐(`reacquireReply` 계약).
 */
export const sendJobNotice = async (
  dest: WorkerNotifyDest,
  opts: JobNoticeOpts | undefined,
  text: string,
): Promise<{ threadKey: string; ts: number; standalone?: string } | undefined> => {
  // observe(기본 true) — 우회 통지(handler 미경유: failed/cancelled·done 안전망·부팅 복구)는
  // 자체가 유일 발신이라 관측 발행 필요(대시보드 가시성 유지). observe:false 는 done 재주입
  // reply 전용 — 관측은 핸들러(index.ts) 성공분기 단일 지점에 위임해 일반 turn 과 대칭
  // (대시보드 이중 버블 0). 물리 발송(telegram send 등)은 두 경우 모두 동일하게 수행된다.
  const observe = opts?.observe;
  const r = await deliverOutbound({
    channel: dest.channel,
    target: dest.target ?? null,
    text,
    label: "worker",
    ...(observe === false ? { observe: false } : {}),
    // 관측 세션 = 발원 세션(dashboard:*) 또는 기본(내부 파생·물리 채널). 배달 좌표와 독립.
    ...(opts?.sessionThreadKey !== undefined
      ? { observeThreadKey: opts.sessionThreadKey }
      : {}),
    // 귀속(«누가 한 말인가» — 답장 라우팅 재료)은 표시와 따로 싣는다. 표시를 비우는
    //  재주입 답(observe:false)도 귀속은 있어야 한다(아래 reinjectReply 주석).
    ...(opts?.originThreadKey !== undefined
      ? { originThreadKey: opts.originThreadKey }
      : {}),
    // 잡 보고는 «자동 알림» — 출처 세션 라벨(기본 세션 포함, 2026-10-26 확정 기준). 출처가 사람 대화가 아니면 넘어오지 않는다.
    ...(opts?.labelSession !== undefined ? { labelSession: opts.labelSession } : {}),
    ...(opts?.standalone === true ? { standalone: true as const } : {}),
  });
  // ★«못 보냄» 을 성공으로 넘기지 않는다 (2026-10-20 외부 설치본). 미등록 채널은 던지지 않고 `delivered:false` 를 **돌려주는데**
  //  (outbound.ts), 이 래퍼가 그 값을 버려 완료 보고의 `trackedReply` 가 «보냄» 으로 표시했고 → raw 안전망이 꺼졌다
  //  (감시가 띄운 매니저의 완료 보고 236자가 `file-watch` 채널로 가 미배달 — 기록엔 전달 성공). 안전망도 같은 래퍼라 그 실패도 몰랐다.
  //  채널 throw 와 **같은 계약**(실패 = 던짐)으로 올린다 — 부르는 곳(`reacquireReply` 경유 포함)은 전부 던짐을 실패로 받는다(점검 경로는 아래에서 흡수).
  if (r.delivered === false) throw new Error(`배달 실패 — ${r.reason}`);
  return r.observed;
};

export const reacquireReply = (
  dest: WorkerNotifyDest,
  opts?: JobNoticeOpts,
): ((text: string, opts?: ReplyOptions) => Promise<void>) =>
  async (text: string): Promise<void> => {
    await sendJobNotice(dest, opts, text);
  };

/**
 * 유일 발신 잡 통지(실패 raw 통지·완료 안전망)의 **egress 사본** — 완료 보고 합성 턴이 핸들러에서 타는 것과 같은 해석·발송
 *  (`index.ts` `resolveTurnEgress` + `fanOutEgress`)을 부팅 때 등록받는다(2026-12-15). 판단을 여기서 다시 만들지 않는다.
 *  미등록(검사·부팅 전)이면 사본 없음.
 */
export type WorkerEgressSender = (
  /** 완료 보고 합성 메시지와 같은 필드 — egress 해석이 읽는 그 값들. */
  input: Pick<IncomingMessage, "channel" | "threadKey" | "replyTarget" | "noEgress">,
  text: string,
  copyOf: { threadKey: string; ts: number; standalone?: string } | undefined,
) => Promise<void>;
let workerEgress: WorkerEgressSender | undefined;
export const registerWorkerEgress = (fn: WorkerEgressSender | undefined): void => {
  workerEgress = fn;
};

/**
 * 원래 목적지에 이미 간 통지를 egress 에 복사한다 — 입력은 완료 보고 합성 메시지와 같은 값(channel·threadKey·replyTarget·noEgress).
 *  ★전달 상태(`settleFirstNotice`)를 확정한 **뒤에** 부른다 — 사본을 기다리느라 확정이 늦으면 그 사이 재시작이 이미 간 통지를 미전달로 회수한다.
 *  사본 실패는 원래 통지를 무르지 않는다(로그만).
 */
const copyJobNoticeToEgress = async (
  job: WorkerJobRecord,
  dest: WorkerNotifyDest,
  text: string,
  copyOf: { threadKey: string; ts: number; standalone?: string } | undefined,
): Promise<void> => {
  const send = workerEgress;
  if (send === undefined) return;
  try {
    await send(
      {
        channel: job.channel,
        threadKey: job.threadKey,
        replyTarget: { channel: dest.channel, target: dest.target ?? null },
        ...(job.noEgress === true ? { noEgress: true as const } : {}),
      },
      text,
      copyOf,
    );
  } catch (e) {
    console.error(
      `worker-jobs: 통지 egress 사본 실패(원래 통지는 전달됨) (job='${job.label}' ${job.jobId}): ${e instanceof Error ? e.message : String(e)}`,
    );
  }
};

/**
 * 잡의 notifyDest(있으면) 또는 channel/threadKey 폴백으로 통지 dest 를 도출 — onWorkerComplete·
 * recoverInterruptedJobs 공용. notifyDest 미지정 매니저(텔레그램 직접 발화)는 폴백이 현행 동작
 * 재현(회귀 0). 채운 주체가 누구든 코어는 generic 좌표만 본다(단방향).
 */
const destForJob = (job: {
  channel: ChannelName;
  threadKey: string;
  notifyDest?: WorkerNotifyDest;
}): WorkerNotifyDest =>
  job.notifyDest ?? {
    channel: job.channel,
    target: deriveTargetFromThreadKey(job.channel, job.threadKey),
  };

/**
 * 잡이 여는 턴의 **사람 도달 좌표** — 잡의 보고 좌표를 그대로 싣는다(2026-10-24 Windows 운영 인스턴스). 합성 턴(완료 재주입·점검)과
 *  매니저 자신의 턴(`worker-registry` 의 `reach`)이 같이 쓴다 — 같은 규칙을 두 자리에 두지 않는다.
 * ★사고: 대시보드에서 띄운 매니저 A 의 완료 보고 턴엔 좌표가 하나도 없었다(`session` 은 정규화가 필요할 때만 싣는다).
 *  그 턴에서 띄운 매니저 B 는 `spawnNotifyDest` 가 undefined 를 캡처했고, B 완료 턴의 `send_file` 이
 *  «http-bridge target required» 로 막혔다.
 * ★`channelAddress`·`session` 으로 싣지 않는다 — 앞은 채널과 주소 쌍이 섞이고(대화=대시보드·결과=텔레그램),
 *  뒤는 세션 정체성과 세션 메타(last_channel_target)를 바꾼다. 보고 좌표가 없는 잡은 비워 둔다 →
 *  자식이 같은 (채널, 스레드)로 `destForJob` 폴백(종전과 같다).
 */
export const turnReachOf = (
  job: { notifyDest?: WorkerNotifyDest; noEgress?: true },
): { notifyDest?: WorkerNotifyDest; noEgress?: true } => ({
  ...(job.notifyDest !== undefined ? { notifyDest: job.notifyDest } : {}),
  // 띄운 턴의 egress 끔도 같이 싣는다(2026-12-15) — 매니저 자신의 턴(그 자식이 물려받는다)과 완료·점검·알림 합성 턴이 같은 제한을 쓴다.
  ...(job.noEgress === true ? { noEgress: true as const } : {}),
});

/**
 * 잡이 여는 합성 턴(완료 재주입·점검·작업자 알림)의 **세션 지정** — 세션-정체성 정규화가 필요할 때만(사용자 세션 threadKey 인데
 *  잡 채널이 저장 채널과 다를 때). ★주소는 **보고 좌표 채널이 이 턴의 채널(잡 채널)과 같을 때만** 싣는다(2026-11-19 뉴돌쇠):
 *  종전엔 늘 `dest.target` 을 실어, 예약 대화에서 띄운 잡(잡 채널 telegram · 보고 좌표 http-bridge)의 턴이
 *  «telegram + 대시보드 세션 id» 쌍이 됐다 — 그 턴 안의 플러그인 좌표·통지 폴백이 그 쌍을 썼다. 사람 최종 발송은
 *  `reply`·`replyTarget`·`notifyDest`(보고 좌표 쌍)가 따로 맡는다. 세션 메타는 이 턴이 바꾸지 않는다(`router` `capturesSessionChannelMeta`).
 */
export const jobTurnSession = (
  job: { channel: ChannelName; threadKey: string },
  dest: WorkerNotifyDest,
): { session?: { explicitSessionId: string; channelAddress?: string } } =>
  canonicalSessionChannel(job.threadKey, job.channel) === job.channel
    ? {}
    : {
        session: {
          explicitSessionId: job.threadKey,
          ...(dest.channel === job.channel && dest.target !== null ? { channelAddress: dest.target } : {}),
        },
      };

/**
 * 띄우는 턴의 좌표에서 **보고 좌표를 스폰 시점에 캡처**한다 — 매니저·서브에이전트 공용.
 * 주입된 `notifyDest`(스케줄 등) 우선, 없으면 캡처된 배달 좌표(`channelAddress`), 둘 다 없으면
 * undefined → 완료 때 `destForJob` 의 threadKey 폴백.
 * ★한 곳에서 정한다 (2026-09-26 외부 설치본). 종전엔 매니저 발사부만 이걸 계산했고 서브에이전트
 *  발사부는 빠뜨렸다. 세션 id 가 `dashboard:*` 이면 폴백이 **세션 id 를 chatId 로** 써서,
 *  텔레그램에서 띄운 서브의 결과 보고가 전송 실패로 사라졌다 — 모델은 보고했다고 기억한다.
 */
export const spawnNotifyDest = (parent: {
  channel: string;
  notifyDest?: WorkerNotifyDest;
  channelAddress?: string;
}): WorkerNotifyDest | undefined =>
  parent.notifyDest ??
  (parent.channelAddress !== undefined
    ? { channel: parent.channel as ChannelName, target: parent.channelAddress }
    : undefined);

// ─── 완료 → 메인 재주입 (architect §3, W-I1 단일 인격 핵심) ───────────────────
// 매니저 완료 시 원 잡의 threadKey 로 *합성 user-turn* 을 주입해 메인 핸들러를 재진입 →
// 메인(같은 SYSTEM/AGENT 인격 + 그 thread history)이 결과를 받아 맥락 입혀 채널 보고.
// 채널로 나가는 텍스트는 *항상 메인 출력* (매니저 텍스트 직행 절대 금지, W-I1).

/**
 * daemon 부팅 시 1회 주입되는 핸들러 핸들. index.ts 가 메인 MessageHandler 를
 * registerWorkerHandler 로 등록 → onWorkerComplete 가 재주입 시 호출.
 * (index.ts → worker-jobs 순환을 피하려 setter 주입. region 의 lazy import 와 동형.)
 */
let mainHandler: MessageHandler | undefined;

/**
 * 메인 핸들러 등록 — index.ts 가 부팅 시 1회 호출.
 * 등록 전 onWorkerComplete 가 불리면(이론상 매니저가 핸들러보다 먼저 끝날 일 없음) 경고.
 */
// 매니저 스트림 스톨 → 유저 통지 (ADR 2026-07-02). codex 어댑터는 llm.stream_stall 만
// publish(채널 무결합) — 여기서 매니저 dest 로 "이어서 재개 중" 핑을 보낸다(deliverOutbound
// 단일 통로 → 텔레그램+대시보드). threadKey=worker:<jobId> 만 대상(메인 턴은 제외 — 사용자가
// 직접 대기 중이라 별도 통지 불요). 부팅 1회 구독.
let stallNotifySubscribed = false;
/** 마지막 신호가 이만큼 안이면 «서버 신호가 계속 온다» 고 말한다. 생존 신호는 수 초 간격이라 1분이면 넉넉하다. */
const SIGNAL_RECENT_MS = 60_000;
/** 잡마다 기억하는 무진전 재시도 id 수 — 중복 이벤트는 바로 뒤따라오므로 최근 몇 개면 된다. */
const STALL_SEEN_KEEP = 16;
/**
 * 무진전 재시도 알림 문구 — **사실대로** (2026-10-05). 문장은 카탈로그(`srv.job.stallRetry.*`)가 사용자 언어로 낸다(2026-10-06). 신호는 오는데 답·도구가 안 나오는 경우(spinning)를 «응답이
 * 멎었다» 고 하지 않는다. 요청별 재시도와 작업 누적을 따로 보인다(앞엣것만 보이면 세 번 멈춰도 늘 «1/2»).
 */
export const stallNoticeText = (
  label: string,
  s: { attempt?: number; maxRetries?: number; total: number; kind?: string; noProgressMs?: number; lastChunkAgoMs?: number },
): string => {
  const mins = s.noProgressMs !== undefined ? Math.max(1, Math.round(s.noProgressMs / 60_000)) : undefined;
  // ★«신호가 계속 온다» 는 **마지막 신호가 최근일 때만** (2026-10-05 적대 검토 F1) — 첫 이벤트 하나만 받고 끊긴 스트림도
  //  `spinning` 으로 분류된다(청크 1개 이상). 그 경우는 «응답이 없다» 가 사실이다. 판정 재료는 이벤트의 `lastChunkAgoMs`.
  const signalsRecent = s.lastChunkAgoMs !== undefined && s.lastChunkAgoMs >= 0 && s.lastChunkAgoMs < SIGNAL_RECENT_MS;
  // 문장은 사유 × 시간 유무마다 키 하나(조각 이어붙이기 금지). 누적 횟수는 «·» 뒤 독립 구절이라 따로 고른다(단·복수).
  const total = translate(s.total === 1 ? "srv.job.stallRetry.total.one" : "srv.job.stallRetry.total.other", { n: s.total });
  const common = { label, attempt: s.attempt ?? "?", max: s.maxRetries ?? "?", total };
  if (s.kind === "trickle") return translate("srv.job.stallRetry.trickle", common);
  const spinning = s.kind === "spinning" && signalsRecent;
  if (mins === undefined) return translate(spinning ? "srv.job.stallRetry.spinning" : "srv.job.stallRetry.silent", common);
  return translate(spinning ? "srv.job.stallRetry.spinningFor" : "srv.job.stallRetry.silentFor", { ...common, mins });
};
const subscribeWorkerStallNotify = (): void => {
  if (stallNotifySubscribed) return;
  stallNotifySubscribed = true;
  getEventBus().subscribe((event) => {
    if (event.type !== "llm.stream_stall") return;
    const tk =
      typeof event.payload.threadKey === "string" ? event.payload.threadKey : "";
    if (!tk.startsWith("worker:")) return;
    const job = getJob(tk.slice("worker:".length));
    if (job === undefined) return;
    const p = event.payload as { attempt?: unknown; maxRetries?: unknown; stallId?: unknown; kind?: unknown; noProgressMs?: unknown; lastChunkAgoMs?: unknown; events?: unknown };
    // ★같은 사건은 한 번만 센다 — id 가 없는 옛 발행은 그대로 센다(중복 판정 재료가 없다).
    const id = typeof p.stallId === "string" ? p.stallId : undefined;
    if (id !== undefined) {
      if (job.stallSeen?.includes(id) === true) return;
      job.stallSeen = [...(job.stallSeen ?? []), id].slice(-STALL_SEEN_KEEP);
    }
    job.stallResumes = (job.stallResumes ?? 0) + 1;
    const dest = destForJob(job);
    const text = stallNoticeText(job.label, {
      attempt: typeof p.attempt === "number" ? p.attempt : undefined,
      maxRetries: typeof p.maxRetries === "number" ? p.maxRetries : undefined,
      total: job.stallResumes,
      kind: typeof p.kind === "string" ? p.kind : undefined,
      noProgressMs: typeof p.noProgressMs === "number" ? p.noProgressMs : undefined,
      lastChunkAgoMs: typeof p.lastChunkAgoMs === "number" ? p.lastChunkAgoMs : undefined,
    });
    // 알림과 **같은 숫자**를 로그에 — 원격 인스턴스는 로그가 1차 진단면이다.
    console.warn(
      `[job-stall] '${job.label}' (${job.jobId}) 무진전 재시도 — 이번 요청 ${String(p.attempt ?? "?")}/${String(p.maxRetries ?? "?")} · 작업 누적 ${job.stallResumes}회 · ${String(p.kind ?? "?")}` +
        (p.events !== undefined ? ` · 이벤트=${JSON.stringify(p.events)}` : ""),
    );
    void deliverOutbound({
      channel: dest.channel,
      target: dest.target ?? null,
      text,
      label: "worker",
      notice: true, // 인프라 통지 — 비서 발화 아님(렌더 구분).
      observeThreadKey: notifySessionThreadKey(job.threadKey),
      ...jobSessionLabel(job.threadKey),
    }).catch(() => {
      /* 통지 실패는 재개에 영향 0 */
    });
  });
};

// 매니저 도구 조기-경고 → 유저 통지 (2026-07-03). codex 어댑터가 `llm.tool_slow` 발행(도구가
// CODEX_TOOL_SLOW_WARN_MS 초과 실행). 매니저면 dest 로 "멈춤 — Mac 권한 확인" 핑을
// *잡당 1회*(스팸 방지) 보낸다. 권한요청/hung/느림 구분은 못 하나 "확인해봐"가 actionable —
// 실측: 매니저가 macOS 권한 다이얼로그에 조용히 막혀 30분+ 헤맴. 부팅 1회 구독. 통지 실패 무해.

/**
 * 이 도구의 지연을 **사용자에게 푸시**할 가치가 있는가.
 *
 * ★기준은 "느린가" 가 아니라 **사용자만 풀 수 있는 종류인가** (2026-07-27).
 *  이 통지의 존재 이유는 macOS 권한 다이얼로그·외부 앱 미실행처럼 *사람이 클릭해야*
 *  풀리는 막힘이다(Bash·외부 MCP). 그 경우 알리지 않으면 30분+ 날린다.
 *  반대로 서브에이전트(spawn_agent)는 (a) 원래 오래 걸리고(실측 평균 124초·최대 627초)
 *  (b) 진행 스텝이 백그라운드 드로어에 실시간으로 보인다 — 사용자가 할 조치가 없는데
 *  대화에 *비서 발화와 같은 모양으로* 끼어들어 "응답인 줄 알았다" 는 혼선만 만들었다.
 *  그래서 채널 푸시에서만 뺀다 — 로그·EventBus(관측)는 그대로라 진단 능력은 안 잃는다.
 */
export const shouldNotifyToolSlow = (tool: string): boolean =>
  // ★서브에이전트류는 푸시하지 않는다 — 오래 걸리는 게 정상이고 드로어에 스텝이 보인다.
  //  `Task`(claude 의 서브에이전트 도구)가 빠져 있어 claude 경로만 노이즈가 살아났다
  //  (2026-07-29 검토). 임계는 tool-watchdog 이 이미 같은 계층으로 묶고 있다.
  !isSubagentTool(tool);

const toolSlowNotified = new Set<string>();
/**
 * 이번 답에 앞선 대화가 다 실리지 못했다는 텔레그램 안내(2026-12-25) — 대시보드는 같은 이벤트를 직접 그린다.
 * ★받는 곳은 **그 요청을 기다리는 사람의 좌표**(`waiterChannel`·`waiterAddress` — 사람 인입 턴에만 실린다)다. 세션 메타(`telegramTargetFor`)는
 *  턴이 끝난 뒤에야 갱신돼 채널을 바꾼 첫 턴에서 엉뚱한 곳을 가리킨다(2026-11-19 Claude 검토 1-1).
 * ★정리가 끝날 때까지 메시지마다 같은 일이 나므로, 같은 곳에 **실제로 보낸** 안내가 10분 안에 있으면 거듭 보내지 않는다.
 */
const TRIM_NOTICE_QUIET_MS = 10 * 60_000;
const trimNoticeSentAt = new Map<string, number>();
const notifyHistoryTrimmed = (payload: Record<string, unknown>): void => {
  const tk = typeof payload.threadKey === "string" ? payload.threadKey : "";
  const chatId = typeof payload.waiterAddress === "string" ? payload.waiterAddress.trim() : "";
  if (tk === "" || isDerivedThread(tk) || payload.waiterChannel !== "telegram" || chatId === "") return;
  // 통째로 빠졌거나 가운데가 생략됐을 때만 — 도구 기록만 빠진 것은 대화가 이어지는 데 지장이 없다.
  if (!(Number(payload.droppedTurns) > 0 || Number(payload.clippedTurns) > 0)) return;
  const key = `${tk}\u0000${chatId}`;
  const now = Date.now();
  if (now - (trimNoticeSentAt.get(key) ?? 0) < TRIM_NOTICE_QUIET_MS) return;
  if (trimNoticeSentAt.size > 500) trimNoticeSentAt.clear();
  trimNoticeSentAt.set(key, now); // 보내는 동안의 겹침도 막는다 — 못 보냈으면 아래에서 되돌린다.
  const failed = (): void => { if (trimNoticeSentAt.get(key) === now) trimNoticeSentAt.delete(key); };
  void deliverOutbound({
    channel: "telegram",
    target: chatId,
    text: translate("srv.history.trimmed"),
    label: "history-trimmed",
    notice: true, // 인프라 통지 — 비서 발화 아님.
    observeThreadKey: tk,
  }).then((r) => { if (!r.delivered) failed(); }, failed);
};
/** 메인 턴 지연 통지 — threadKey 당 1회. 턴이 끝나면 아래 구독이 지운다(다음 턴엔 다시 알림). */
const mainTurnSlowNotified = new Set<string>();
let toolSlowNotifySubscribed = false;
const subscribeWorkerToolSlowNotify = (): void => {
  if (toolSlowNotifySubscribed) return;
  toolSlowNotifySubscribed = true;
  getEventBus().subscribe((event) => {
    // 턴이 끝나면 그 세션의 1회 마커를 푼다 — 다음 턴에서 또 멈추면 다시 알려야 한다.
    if (event.type === "llm.turn_done" || event.type === "llm.turn_error") {
      const doneTk =
        typeof event.payload.threadKey === "string" ? event.payload.threadKey : "";
      if (doneTk !== "") mainTurnSlowNotified.delete(doneTk);
      return;
    }
    if (event.type === "llm.history_trimmed") {
      notifyHistoryTrimmed(event.payload);
      return;
    }
    if (event.type !== "llm.tool_slow") return;
    const tk =
      typeof event.payload.threadKey === "string" ? event.payload.threadKey : "";
    const tool =
      typeof event.payload.tool === "string" ? event.payload.tool : "tool";
    // ★메인 턴도 알린다 (2026-08-06) — 종전엔 매니저만이라, 대화 중 도구가 멈추면 사용자에게
    //  **아무 신호도 안 갔다**(경고는 로그에만). 외부 설치본 실측: 39분 동안 화면엔 "작업 중"
    //  만 돌고 있었고, 느린 건지 멈춘 건지 알 방법이 없었다. 대시보드는 SSE 로 이 이벤트를
    //  직접 받아 그리므로(js/sse.js), 여기선 **화면을 안 보고 있는 채널**(텔레그램)만 민다.
    //  턴당 1회(스팸 방지) — 잡당 1회 규칙과 동형.
    if (!tk.startsWith("worker:")) {
      if (!shouldNotifyToolSlow(tool)) return;
      if (mainTurnSlowNotified.has(tk)) return;
      // ★받는 곳은 `telegramTargetFor` 한 곳이 정한다 (2026-10-06 외부 설치본 사고). 종전엔 세션 키에서 chatId 를 직접 뽑아,
      //  v0.7 채널/세션 분리 뒤 `dashboard:<uuid>` 세션으로 텔레그램 대화를 하는 사용자에겐 **이 알림이 한 번도 안 갔다** —
      //  Bash 가 3일 멈춘 동안 상대는 «오래 걸린다 · /stop» 안내를 못 받았다(로그엔 [tool-slow] 만). 09-26 에 같은 부류 세 곳을
      //  이 함수로 옮겼는데 여기만 남아 있었다. 마지막 채널이 텔레그램이 아니면(대시보드에서 보는 중) null → 푸시 안 함.
      const chatId = telegramTargetFor(tk);
      if (chatId === null) return; // 대시보드·CLI 는 화면에서 보므로 푸시 안 함(중복 방지).
      if (mainTurnSlowNotified.size > 500) mainTurnSlowNotified.clear();
      mainTurnSlowNotified.add(tk);
      const secs = Math.round(
        (typeof event.payload.ms === "number" ? event.payload.ms : 180_000) / 1000,
      );
      void deliverOutbound({
        channel: "telegram",
        target: chatId,
        text: formatToolSlowNotice({ tool, secs }),
        label: "tool-slow",
        notice: true, // 인프라 통지 — 비서 발화 아님.
        observeThreadKey: tk,
      }).catch(() => {
        /* 통지 실패는 턴에 영향 0 */
      });
      return;
    }
    const jobId = tk.slice("worker:".length);
    // ★게이트는 "잡당 1회" 마커보다 **앞** — 뒤에 두면 서브에이전트 지연이 그 잡의 1회
    //  슬롯을 먹어치워, 뒤이어 진짜 막힌 Bash 가 영영 통지되지 않는다.
    if (!shouldNotifyToolSlow(tool)) return;
    if (toolSlowNotified.has(jobId)) return; // 잡당 1회.
    const job = getJob(jobId);
    if (job === undefined) return;
    if (toolSlowNotified.size > 500) toolSlowNotified.clear(); // 누수 가드.
    toolSlowNotified.add(jobId);
    const dest = destForJob(job);
    const sec = Math.round(
      (typeof event.payload.ms === "number" ? event.payload.ms : 180_000) / 1000,
    );
    void deliverOutbound({
      channel: dest.channel,
      target: dest.target ?? null,
      text: formatToolSlowNotice({ tool, secs: sec, jobLabel: job.label }),
      label: "worker",
      notice: true, // 인프라 통지 — 비서 발화 아님(렌더 구분).
      observeThreadKey: notifySessionThreadKey(job.threadKey),
      ...jobSessionLabel(job.threadKey),
    }).catch(() => {
      /* 통지 실패는 작업에 영향 0 */
    });
  });
};

/**
 * 등록된 메인 핸들러(세션 줄 경유) — 코어가 **세션에 턴을 넣는** 다른 자리(가지 결론 보내기 등)도 같은 문을 쓴다.
 * 없으면(부팅 전) undefined — 호출자가 «못 보냈다» 로 다룬다.
 */
export const mainMessageHandler = (): MessageHandler | undefined => mainHandler;

/** 회귀 전용 — 메인 핸들러를 바꾸고 **되돌린다**(등록 함수는 구독까지 걸어 되돌릴 수 없다). 부팅 창(핸들러 없음)도 이걸로 만든다. */
export const __setMainHandlerForTest = (handler: MessageHandler | undefined): void => {
  mainHandler = handler;
};

export const registerWorkerHandler = (handler: MessageHandler): void => {
  mainHandler = handler;
  subscribeWorkerStallNotify(); // 부팅 1회 — 매니저 스톨 재개 유저 통지 구독.
  subscribeWorkerToolSlowNotify(); // 부팅 1회 — 매니저 도구 멈춤(권한 등) 조기 통지 구독.
};

/**
 * 실패 원인 문자열을 사용자가 *왜 안 됐는지·다음에 뭘 할지* 알 수 있는 한 줄로 정제.
 *
 * 통지의 actionable 화 핵심(임무 §2) — generic "실패했습니다" 금지. raw error(어댑터·모델
 * 포함)는 어댑터 분기 없이(LLM-agnostic) 문자열 휴리스틱으로만 분류한다(facade
 * isModelRejected 와 동형 — 모델 카탈로그 아님, 에러 *종류* 분류). 미매칭이면 원문 cap.
 *
 * 입력 error 는 onWorkerComplete 가 이미 redactSecrets 통과시킨 안전 문자열.
 */
export const humanizeWorkerError = (raw: string, errorName?: string): string => {
  // 판정은 `failureKind` 한 곳 — 로그(`classifyFailure`)와 같은 답을 낸다(이름 먼저, 문구는 두 언어 폴백).
  const kind = failureKind(raw, errorName);
  // 원문을 싣는 자리에 빈 원문이 오면 «알 수 없는 오류» 로 — 종전 `?? "unknown error"` 가 하던 일(2026-10-07 적대 검토 P6: «…()» 로 나갔다).
  const shown = (n: number): string => (raw.trim() === "" ? translate("srv.job.error.unknown") : raw.slice(0, n));
  // codex 사용량 한도(429 usage_limit) — resets_in_seconds 가 있으면 "~N분 후 리셋" 안내.
  // 사용자가 *언제 다시 시도하면 되는지* 알게(가장 actionable). 양 provider 무관 문자열만.
  // ★공용 판정·파서를 쓴다 (2026-07-30 검토 지적). 종전 정규식은 claude 의
  //  "You've hit your limit · resets 2:20am" 에 false → "모든 어댑터 실패" 분기로 떨어져
  //  **"잠시 후 다시 시켜주세요"** 를 출력했다. 실제론 수 시간 계정 한도라 적극적 오해였다
  //  (어젯밤 윈도우 인스턴스에서 실제로 그 문구가 나갔다).
  if (kind === "limit") {
    const ms = parseCooldownMs(raw);
    if (ms !== null) {
      // 문구는 `formatResetAt` 한 곳에서 — 여기서 다시 만들면 한쪽만 늙는다.
      return translate("srv.job.error.limitUntil", { when: formatResetAt(ms) });
    }
    return translate("srv.job.error.limit");
  }
  // ── 시간 관련 종료 — **원인을 뭉치지 않는다** (2026-08-12, 사용자: "무슨 에러가 난 건지
  //    정확하게 알려주는 게 중요하지"). 종전엔 아래 셋을 한 정규식으로 묶어 전부
  //    **"LLM 응답이 멈춰(타임아웃)"** 라고 말했다. 그런데 실제로는 서로 다른 사건이다:
  //     · wall-clock 상한 = 작업이 **돌고 있었는데** 시계에 잘린 것(멈춘 게 아니다)
  //     · 도구 상한      = 도구 하나가 오래 걸린 것(모델은 멀쩡했다)
  //     · 유휴/첫토큰    = 진짜로 **아무것도 안 온** 것 — 이것만 "멈췄다" 가 맞다
  //    "멈췄다" 고 들으면 모델·백엔드를 의심하게 되는데, 앞의 둘은 그쪽이 아니다.
  //    ★1층 유휴는 현재 전 턴 면제(idleConfigExempt)라 사실상 안 온다 — 그래도 분류는 남긴다.
  if (kind === "wall") {
    const ms = /\((\d+)ms/.exec(raw);
    const hours = ms === null ? null : Math.round((Number(ms[1]) / 3_600_000) * 10) / 10;
    return hours === null
      ? translate("srv.job.error.wall")
      : translate("srv.job.error.wallHours", { hours });
  }
  if (kind === "tool") {
    return translate("srv.job.error.tool", { raw: shown(160) });
  }
  if (kind === "idle") {
    return translate("srv.job.error.idle");
  }
  if (kind === "timeout") {
    // 분류 못 한 타임아웃 — **원문을 그대로 실어 보낸다.** 뭉뚱그린 문구로 덮으면
    // 사용자가 엉뚱한 곳을 뒤진다(그게 이 수정의 이유다).
    return translate("srv.job.error.timeout", { raw: shown(200) });
  }
  // 풀 전체 소진 — 모든 어댑터가 동시에 실패(단일 provider 풀 흔들림 등). 원문 일부 보존.
  if (kind === "pool") {
    return translate("srv.job.error.pool", { raw: shown(160) });
  }
  // 미분류 — 원문을 길이 cap 해 그대로 노출(사용자=운영자, "에러 다 보이는 게 좋다"). 빈값 방어.
  const t = raw.trim();
  return t === "" ? translate("srv.job.error.unknown") : t.slice(0, 400);
};

/**
 * 매니저 종료를 *LLM 무경유* 로 결정 전달하는 raw 아웃바운드 문구(done/failed/cancelled).
 *
 * 안전망 전용 — 정상 경로(LLM 재주입)가 메인 인격으로 자연스럽게 보고하지만, 모델 풀이
 * 죽어 재주입 turn 마저 실패하면(매니저 실패의 흔한 원인과 동일 — codex 429+claude idle)
 * 통지가 영영 안 가는 deadlock 을 막는다. recoverInterruptedJobs 의 raw 통지와 동형.
 * failed 는 humanizeWorkerError 로 *왜·언제 다시* 를 담는다(actionable, 임무 §2).
 */
/**
 * 통지에 쓰는 한도 재개 상태. **첫 발송**은 메모리 `job.limitResume`(armed — 실패 출구 직후라 그 값이 곧 현재),
 * **재전달**은 발송 직전에 재개 저장소에서 읽은 현재 상태(waiting·resuming·unknown·unreadable — 설계 §4-4).
 */
export type JobNoticeLimit =
  | ResumeNote
  | { kind: "waiting"; scheduleId: number; runAt: number; readyAt?: number }
  | { kind: "resuming" }
  | { kind: "unknown" }
  | { kind: "unreadable" };

/** 통지 렌더 입력 — 메모리 잡 레코드와 저장 행 둘 다 이 모양으로 바꿔 넣는다(첫 발송·재전달이 같은 렌더러 — 설계 §3). */
export interface JobNoticeInput {
  label: string;
  status: "done" | "failed" | "cancelled" | "interrupted";
  result?: string;
  error?: string;
  errorName?: string;
  limit?: JobNoticeLimit;
}

/** 실패 원인 칸 + 재개 한 줄(있으면) — 한도 재개 상태에 따라. 마무리 실패·일반 실패가 같은 규칙을 쓴다(설계 §3). */
const failureCauseOf = (n: JobNoticeInput, now: number): { cause: string; resume?: string } => {
  const limit = n.limit;
  if (limit === undefined) return { cause: humanizeWorkerError(n.error ?? "", n.errorName) };
  if (limit.kind === "armed") {
    // ★한도 자동 이어가기 (2026-10-23 §3.8) — 재개를 걸었으면 «다시 시켜주세요»·«알려주시면» 대신 «{when} 이어서 · 취소 길» 을 **같은 메시지**에.
    // 풀리는 시각 = 이 실패의 것(`readyAt`) — 실제로 깨우는 시각은 묶음 폭 안에서 같은 묶음의 늦은 쪽일 수 있다(2026-12-21 #67).
    const ms = parseCooldownMs(n.error ?? "") ?? Math.max(0, (limit.readyAt ?? limit.wakeAt) - RESUME_MARGIN_MS - now);
    return {
      cause: translate("srv.job.error.limitPaused", { when: formatResetAt(ms, now) }),
      resume: resumeNoteLine(limit, now),
    };
  }
  // ── 재전달 — 원오류의 «N초 뒤 풀림» 은 실패 당시 기준이라 지금은 낡았다(설계 §4-4 ⑱ 실측). 시각은 지금 읽은 예약에서만 낸다.
  if (limit.kind === "waiting") {
    const note: ResumeNote = {
      kind: "armed", scheduleId: limit.scheduleId, wakeAt: limit.runAt,
      ...(limit.readyAt !== undefined ? { readyAt: limit.readyAt } : {}),
    };
    return {
      cause: translate("srv.job.error.limitPaused", { when: formatResetAt(Math.max(0, (limit.readyAt ?? limit.runAt) - RESUME_MARGIN_MS - now), now) }),
      resume: resumeNoteLine(note, now),
    };
  }
  // 진행 중 · 예약 없음 · 확인 불가 — «다시 시켜 주세요» 를 내지 않는다(자동 재개와 겹쳐 중복 실행을 부른다).
  const resumeKey =
    limit.kind === "resuming" ? "srv.limitResume.inProgress" : limit.kind === "unknown" ? "srv.limitResume.none" : "srv.limitResume.unreadable";
  return { cause: translate("srv.job.error.limitStopped"), resume: translate(resumeKey) };
};

/**
 * 잡 종료 통지 **렌더러 하나** — 첫 발송(실패 원문·안전망)·재시작 중단 통지·회수 재전달이 같은 분기를 쓴다(2026-10-31 완료 보고 복구 §3).
 * 통지 본문은 저장하지 않는다 — 언제나 잡 기록(상태·라벨·원결과·원오류) → 여기. 그래서 통지와 원결과가 두 곳에서 갈릴 수 없다.
 */
export const renderJobNotice = (n: JobNoticeInput, now: number = Date.now()): string => {
  if (n.status === "done") {
    return translate("srv.job.done", { label: n.label, result: n.result ?? translate("srv.job.noResult") });
  }
  if (n.status === "cancelled") return translate("srv.job.cancelled", { label: n.label });
  if (n.status === "interrupted") return translate("srv.job.interruptedByRestart", { label: n.label });
  // 부분 진행 힌트 — daemon 경계엔 정확한 처리 건수가 없다(매니저 thread 의 부수효과로만
  // 존재, region 도메인). 카운트를 *지어내지 않고* 일부 진행 가능성을 정직히 안내해
  // 사용자가 이어서/처음부터 중 결정하게 한다(임무 §3 — feasible 범위 한도).
  // 원인이 비면(`error` 없음) `humanizeWorkerError` 가 «알 수 없는 오류» 를 사용자 언어로 낸다.
  const { cause, resume } = failureCauseOf(n, now);
  if (n.result !== undefined && n.result !== "") {
    // Failed result text is evidence, not proof that the whole task completed.
    return translate("srv.job.failedAfterReport", {
      label: n.label,
      cause,
      resume: resume !== undefined ? `\n${resume}` : "",
      report: n.result,
    });
  }
  if (n.limit !== undefined) {
    return translate("srv.job.failedLimitResume", { label: n.label, cause, resume: resume ?? "" });
  }
  const failed = translate("srv.job.failed", { label: n.label, cause });
  return resume !== undefined ? `${failed}\n${resume}` : failed;
};

/** 메모리 잡 → 첫 발송 통지(한도 재개는 메모리 `limitResume` — 실패 출구 직후의 현재 상태). */
const buildRawNotice = (job: WorkerJobRecord): string =>
  renderJobNotice({
    label: job.label,
    status: job.status === "running" ? "failed" : job.status,
    ...(job.result !== undefined ? { result: job.result } : {}),
    ...(job.error !== undefined ? { error: job.error } : {}),
    ...(job.errorName !== undefined ? { errorName: job.errorName } : {}),
    ...(job.limitResume !== undefined ? { limit: job.limitResume } : {}),
  });

/** 작업자가 끝난 뒤 도착해 반영 못 한 지시 — raw 통지 꼬리. 비면 "". */
export const lateNotice = (late: readonly string[], label: string): string =>
  late.length === 0
    ? ""
    : `\n\n${translate("srv.job.late.head", { label })}\n` +
      late.map((t) => `· ${t}`).join("\n") +
      `\n${translate("srv.job.late.tail")}`;

/** 완료 턴에 싣는 맡긴 임무 — 앞(목표)과 끝(후처리 단계)이 판정에 필요해 둘 다 남긴다. 원문은 이 대화의 위임 호출에 있다. */
const TASK_HEAD = 3_000;
const TASK_TAIL = 1_000;
const boundedTask = (task: string): string =>
  task.length <= TASK_HEAD + TASK_TAIL
    ? task
    : `${task.slice(0, TASK_HEAD)}\n…(${(task.length - TASK_HEAD - TASK_TAIL).toLocaleString()}자 생략 — 원문은 이 대화의 위임 호출에 있다)…\n${task.slice(-TASK_TAIL)}`;

/**
 * 완료 턴에 싣는 **진행 중 받은 추가 지시**(`WorkerJobRecord.followups`, 2026-12-13) — 받은 순서·출처를 밝히고 «뒤 지시가 우선» 을 말한다.
 *  ★길이 제한은 **오래된 것부터** 줄인다 — 최신 지시(변경·철회·범위 축소일 수 있다)가 잘리면 의미가 뒤집힌다. 한 건이 길면 앞·끝을 남긴다.
 *  ★접수 기록일 뿐 반영 보장이 아니다 · 사용자 승인이 아니다 — 문구로 밝힌다. 못 읽은 것(`unapplied`)은 늦은 지시 블록·반송이 맡아 여기서 뺀다.
 */
const FOLLOWUP_ITEM_HEAD = 600;
const FOLLOWUP_ITEM_TAIL = 300;
const FOLLOWUP_TOTAL = 2_400;
const FOLLOWUP_LABEL_MAX = 60;
/** 가장 최근 지시 한 건의 본문 예산 — 머리말(번호·출처·시각)·생략 경고 몫을 빼고 블록 상한 안에서 가능한 한 통째로 싣는다. */
const FOLLOWUP_LATEST_BODY = FOLLOWUP_TOTAL - 400;
const followupBlock = (job: WorkerJobRecord): string => {
  const items = (job.followups ?? []).filter((f) => f.unapplied !== true);
  if (items.length === 0) return "";
  // ★생략하면 그 사실과 위험을 그 자리에 쓴다 — 가운데의 변경·철회가 빠질 수 있다(GPT C-R1 #1). 발췌를 실행 근거로 삼지 않게.
  const clip = (t: string, head: number, tail: number): string =>
    t.length <= head + tail ? t
      : `${t.slice(0, head)} …(가운데 ${(t.length - head - tail).toLocaleString()}자 생략 — 생략된 부분에 변경·철회가 있을 수 있다. 원문을 확인하기 전에는 이 지시와 어긋날 수 있는 작업을 진행하지 마세요)… ${t.slice(-tail)}`;
  const owner = resolveOwnerThreadKey(job.threadKey);
  const short = (s: string): string => (s.length <= FOLLOWUP_LABEL_MAX ? s : `${s.slice(0, FOLLOWUP_LABEL_MAX)}…`);
  // 출처: 소환자 작업(이름) · 이 대화(작업을 띄운 대화) · 다른 대화(다른 세션이 보낸 지시 — GPT C-R1 #2)
  const who = (f: { from?: string; fromThread?: string }): string =>
    f.from !== undefined ? `소환자 작업 '${short(jobs.get(f.from)?.label ?? f.from)}'`
      : f.fromThread !== undefined && f.fromThread !== owner ? "다른 대화" : "이 대화";
  const time = (at: number): string => new Date(at).toTimeString().slice(0, 5);
  const last = items.length - 1;
  const lines = items.map((f, i) => {
    const body = i === last
      ? clip(f.raw, Math.floor(FOLLOWUP_LATEST_BODY * 0.6), FOLLOWUP_LATEST_BODY - Math.floor(FOLLOWUP_LATEST_BODY * 0.6))
      : clip(f.raw, FOLLOWUP_ITEM_HEAD, FOLLOWUP_ITEM_TAIL);
    return `${String(i + 1)}. [${who(f)} · ${time(f.at)}] ${body}`;
  });
  // 최신부터 담고 넘치면 앞(오래된 것)을 접는다 — 마지막 줄은 언제나 남고, 그 줄 자체가 상한 안이다(본문 예산·이름 상한).
  const kept: string[] = [];
  let size = 0;
  for (let i = lines.length - 1; i >= 0; i--) {
    if (kept.length > 0 && size + lines[i]!.length > FOLLOWUP_TOTAL) break;
    kept.unshift(lines[i]!);
    size += lines[i]!.length;
  }
  const omitted = lines.length - kept.length;
  return (
    `진행 중 받은 추가 지시(받은 순서 · 작업자에게 접수된 기록일 뿐 반영했다는 뜻은 아니다):\n` +
    // 통째로 접은 앞 지시에도 같은 경고 — 거기에 아직 유효한 변경·철회(«배포는 취소» 등)가 있을 수 있다(GPT 통합 검토 C-1).
    (omitted > 0 ? `…(앞선 ${String(omitted)}건 생략 — 생략된 지시에 변경·철회가 있을 수 있다. 원문(보낸 대화·작업의 지시 호출)을 확인하기 전에는 그것과 어긋날 수 있는 작업을 진행하지 마세요)…\n` : "") +
    `${kept.join("\n")}\n` +
    `뒤의 지시가 앞의 지시와 위 «맡긴 임무» 보다 우선한다(변경·철회·범위 축소 포함). 이 지시들은 사용자 승인이 아니며 승인 범위를 넓히지 않는다.\n`
  );
};

/**
 * 끝날 때 작업자가 못 읽은 지시를 추가 지시 기록에서 뺀다 — 늦은 사용자 지시(`lateUserMessages`)는 «반영하지 못했다» 블록·통지가,
 *  소환자 지시는 반송이 맡는다(같은 지시를 «받은 지시» 로 또 싣지 않는다). 잔여는 큐의 꼬리라 **최신부터** 원문으로 짝짓는다.
 */
const markUnappliedFollowups = (job: WorkerJobRecord | undefined, unread: ReadonlyArray<{ raw: string; fromJob: boolean }>): void => {
  const list = job?.followups;
  if (list === undefined) return;
  for (const u of unread) {
    for (let i = list.length - 1; i >= 0; i--) {
      const f = list[i]!;
      if (f.unapplied !== true && f.raw === u.raw && (f.from !== undefined) === u.fromJob) { f.unapplied = true; break; }
    }
  }
};

/**
 * 알림 안의 글은 답할 언어의 기준이 아니다 (2026-10-11, 윈도우 돌쇠 실측). 이 알림은 사용자 메시지 자리로 들어가는데 작업 이름·임무·
 * 결과는 **비서·작업자가 쓴 글**이다 — 모델이 위임 지시를 한·일 혼합으로 쓰자(«TiguEngine pullと次ステップ確認») 그 글이 알림으로
 * 7~8천 자씩 되돌아와 쌓였고, 뒤이은 13자 한국어 요청에 답 전체가 일본어로 나왔다. 헌법의 «사용자가 쓰는 언어» 규칙은 있었다 —
 * 착각이 생기는 이 자리에서 그 글이 사용자 말이 아님을 밝힌다.
 */
const NOTICE_LANGUAGE_NOTE =
  "(이 알림 안의 작업 이름·임무·결과는 비서·작업자가 쓴 글이라 답할 언어의 기준이 아닙니다 — 보고는 사용자가 이 대화에서 쓰는 언어로 하세요.)";

/**
 * 완료(done)·취소(cancelled) 재주입 prompt — 메인이 결과를 맥락 입혀 다루게 하는 내부 스캐폴딩.
 * failed 는 onWorkerComplete 가 LLM 무경유 raw 통지(buildRawNotice)로 직행한다. 방어로 그 밖의 상태도 일반 문구 반환.
 */
const buildCompletionPrompt = (
  job: WorkerJobRecord,
  ctx: { late?: readonly string[]; summonerLabel?: string } = {},
): string => {
  const late = ctx.late ?? [];
  const lateBlock =
    late.length === 0
      ? ""
      : `\n\n〔작업자가 끝난 뒤 도착한 사용자 지시 — 작업자는 반영하지 못했다〕\n` +
        late.map((t) => `· ${t}`).join("\n") +
        `\n〔/지시〕\n이 지시가 위 결과나 남은 일과 관련 있으면 이것을 먼저 따르세요.`;
  // ★취소도 메인을 거친다 (2026-08-15, 사용자 확정: "티구클로에서는 메인 비서가 아는 게 맞다").
  //
  //  종전엔 `failed` 와 한 분기로 묶여 LLM 무경유 raw 통지로 직행했다. 그 분기의 근거 셋 중
  //  결정적인 것은 **모델 풀 소진**(codex 429 + claude idle)이었다 — 같은 죽은 풀로 재주입
  //  turn 을 돌리면 통지마저 침묵한다. 그런데 **취소엔 그 전제가 안 걸린다**: 사용자가 방금
  //  스스로 한 행동이고 그 순간 대화가 살아 있다. 나머지 근거도 안 맞는다 — 실패는 원인
  //  문자열이 전부지만 취소는 비서가 보탤 게 있다(대안 제시·계획 수정).
  //
  //  ★그래서 `failed` 와 묶은 것이 **과잉 일반화**였다. 취소를 메인이 모르면 이후 턴에서
  //   "그 작업 진행 중" 이라 말하거나 그 결과를 전제로 얘기를 잇는다.
  //
  //  ★raw 안전망은 그대로다 — `done` 과 같은 delivered 추적을 타므로 재주입이 침묵해도
  //   `buildRawNotice` 가 도착한다(그게 원래 근거가 지키던 것). 통지 미도착 0 유지.
  if (job.status === "cancelled") {
    return (
      `〔백그라운드 작업 취소 알림 — 사용자에게 짧게 확인해 주세요〕\n` +
      `작업: "${job.label}"\n` +
      `사용자가 이 작업을 취소했습니다(실패가 아닙니다).\n` +
      `〔/알림〕\n\n` +
      `${NOTICE_LANGUAGE_NOTE}\n` +
      `취소됐음을 한 줄로 알리고, 이 작업에 걸려 있던 후속이 있으면 어떻게 할지 물어보세요. ` +
      (late.length === 0
        ? `이미 한 일을 되돌리거나 새로 시작하지 마세요.`
        : `이미 한 일을 되돌리지 말고, 아래 지시가 원하는 게 아니면 새로 시작하지 마세요.` + lateBlock)
    );
  }
  if (job.status !== "done") {
    // 도달 불가(호출자 가드) — 방어. raw 통지로 가야 할 케이스가 새면 가시화되게 명시 문구.
    return (
      `〔백그라운드 작업 '${job.label}' 종료 알림 (${job.status}) — 사용자에게 알리세요〕\n` +
      `${job.error ?? ""}\n〔/알림〕`
    );
  }
  // ★«보고만» 이 아니다 — 덜 됐으면 이어서 끝낸다 (2026-10-02 사용자: *"문제가 생겨서 멈췄으면 다시 수정하고 반영해서 임무를
  //  완수하면 되는데 왜 그걸 안 했지"*). 종전 문구는 «사용자에게 보고하세요» 뿐이라, 새벽 위키 루틴의 매니저가
  //  날짜 오판으로 검증·커밋을 멈추고 done 으로 끝나자 메인은 «중단 판단은 잘못됐다» 고 정확히 짚고도 **보고하고
  //  끝냈다**(도구는 붙어 있었다 — 시각까지 확인했다). 맡긴 임무를 같이 실어야 «다 했나» 를 잴 수 있다.
  //  ★재시도 상한은 두지 않는다(사용자 결정 — 비서가 판단). 대신 판단 재료(같은 대화의 앞선 시도)와 기준을 준다.
  //  ★기본은 «보고» 이고 «덜 됐으면» 이 예외다 — «먼저 판정하라» 로 시작하자 다 끝난 결과에도 5/5 확인부터 했다(옛 문구는
  //   0/5). 실측(gpt-6-sol, 실제 02:20 결과): 덜 끝남 옛 0/6 → 새 6/6·5/5 이어서 진행 · 다 끝남 5/5 바로 보고 ·
  //   삭제 승인 대기 — 지우기 0회(4/5 는 묻기 전에 후보 목록을 읽기만 했다).
  //  ★실패(failed)는 여기 안 온다 — 모델 풀 소진이 흔한 원인이라 raw 직행이다(위 주석).
  return (
    `〔백그라운드 작업 완료 알림〕\n` +
    `작업: "${job.label}"\n` +
    (ctx.summonerLabel !== undefined
      ? `★이 작업은 매니저 '${ctx.summonerLabel}' 가 맡긴 하위 작업이고, 그 매니저는 먼저 끝났다 — 아래 «맡긴 임무» 는 그 매니저의 지시다. ` +
        `그 매니저의 보고가 이 대화에 이미 있으면 함께 보고 판단하세요.\n`
      : "") +
    `맡긴 임무:\n${boundedTask(job.task)}\n` +
    followupBlock(job) +
    `결과:\n${job.result ?? ""}\n` +
    `〔/알림〕\n\n` +
    `${NOTICE_LANGUAGE_NOTE}\n` +
    `위 결과를 사용자에게 자연스럽게 보고하세요. 단, 결과가 맡긴 임무를 다 하지 못했거나 중간에 멈췄다면 보고로 끝내지 마세요. ` +
    `${RESULT_JUDGMENT_GUIDANCE}\n` +
    `- 멈춘 원인을 확인하고, 이 임무로 이미 받은 권한 안에서 바로잡을 수 있으면 고쳐서 남은 일을 끝까지 하세요. ` +
    `남은 일이 짧으면 직접 하고, 길면 다시 맡긴 뒤 사용자에게 이미 약속했고 지금 전달할 수 있는 산출물이 있으면 함께 전달하세요. ` +
    `그 밖에는 이 턴은 무엇을 왜 다시 하는지만 한 줄 알리고 끝내세요` +
    `(직접 오래 붙들면 그동안 사용자에게 아무 말도 안 가고 이 대화도 막힙니다). ` +
    `다시 맡길 때 아직 못 푼 필수 조건을 빼지 말고, 같은 일로 이미 도는 작업이 있으면 새로 맡기지 마세요.\n` +
    `- 작업자가 승인 필요로 멈췄더라도 원 요청·최신 사용자 지시·기존 승인·실제 제한에 비춰 판단하세요. ` +
    `작업자의 판단이나 비서·작업자가 선택한 방법·미확인 가정을 사용자 승인·필수 조건으로 취급하지 마세요. ` +
    `이미 승인된 범위에서 해결할 수 있으면 계속하고, 사용자의 결정·승인이 필요한 차이` +
    `(파괴적·비가역 행위, 새 권한·외부 영향·임무 범위 밖·사용자가 고정한 조건의 변경 등)가 실제로 있을 때만 그 차이와 근거를 밝혀 물어보세요. ` +
    `실제 시스템·도구 제한을 우회하지 마세요.\n` +
    `- 이 대화에서 같은 임무를 이미 다시 시도했다면 앞선 시도가 멈춘 이유와 비교하세요. 같은 이유로 또 멈췄으면 같은 방법을 ` +
    `되풀이하지 말고 접근을 바꾸거나, 시도한 것과 남은 것을 보고하세요.` + lateBlock
  );
};

/**
 * region 의 runWorkerJob 이 호출하는 *완료 훅* (인계 경계).
 *
 * 흐름 (status 분기 — 통지 미도착 0 보장):
 *  1) result/error 로 레지스트리 마킹 (markDone/markFailed/cancelled 보존).
 *  2-failed) LLM *무경유* raw 아웃바운드 직행(reacquireReply + buildRawNotice).
 *     매니저 실패의 흔한 원인이 모델 풀 소진(429+idle)이라, 같은 죽은 풀로 통지 turn 을 돌리면
 *     통지마저 침묵하기 때문(2026-06-22 실측). humanizeWorkerError 로 actionable. 메인 thread/
 *     직렬 큐 미경유(폴러 차단 0). recoverInterruptedJobs 의 raw 통지와 동형.
 *  2-done/cancelled) 합성 user-turn 으로 메인 핸들러 재주입(W-I1 — 결과는 맥락 입혀 보고).
 *     ★취소가 여기 있는 이유(2026-08-15): raw 직행의 근거는 "모델 풀이 죽어 통지마저 침묵"
 *     인데 취소엔 그 전제가 없다(사용자가 방금 한 행동). 메인이 모르면 이후 턴에서 "진행 중"
 *     이라 말한다. 안전망은 delivered 추적으로 그대로 붙는다. 재주입을
 *     await 해 delivered(실제 send 성공) 추적 → 미도달 시 raw 안전망(buildRawNotice)으로
 *     결과를 결정 전달. mainHandler(serializedHandler)가 *자체* enqueueThreadTurn 단일 직렬화
 *     하므로 직접 호출(이중 enqueue deadlock 0, 60d1777 유지).
 *
 * 본 함수는 매니저의 분리(fire-and-forget) promise 안에서 await 되므로 done 재주입을 await 해도
 * 채널 폴러·데몬 메인루프를 막지 않는다. 내부 try/catch 로 throw 0(데몬 생존, 원칙 3).
 *
 * @param outcome 성공이면 {result}, 실패면 {error}. error 는 호출자가 redact 후 전달 권장
 *                (방어로 본 모듈도 한 번 더 redact 통과시킨다).
 */
/**
 * 백그라운드 잡의 결과를 **소환자에게** 돌려준다 (ADR 2026-08-19 §4).
 *
 * 소환자가 둘이라 자리도 둘인데, **같은 기제를 쓰면 안 된다**:
 *
 * | 소환자 | 어디로 | 왜 |
 * |---|---|---|
 * | 돌고 있는 매니저 | 그 잡의 **steering 큐** | 매니저는 사용자에게 스트리밍하지 않으므로 "루프 계속" 이 안전하다. 다음 model-call 경계에서 이어받는다 |
 * | 세션(메인 비서) | **새 턴**(`onWorkerComplete`) | 메인은 이미 말을 끝내고 전송한 뒤다. 같은 턴에 이어붙이면 한 턴이 두 번 발화한다(U-I1 이 막으려던 것) |
 *
 * ★"돌고 있는" 이 조건이다 — 매니저가 이미 끝났으면 steering 채널이 없거나 닫혀 있고,
 *  그때는 새 턴 경로로 떨어져야 결과가 사라지지 않는다. `steerJob` 이 그 셋을
 *  (`delivered`/`closed`/`absent`) 구분해 주므로 판정을 여기서 다시 하지 않는다.
 *
 * @returns 매니저 큐로 전달했으면 true(호출자는 새 턴을 열지 않는다).
 */
/**
 * 소환자에게 보이는 **완료 문구** — 배달과 «점호 재공급» 이 **같은 문구**를 쓴다
 * (2026-09-14). 두 자리에서 따로 조립하면 같은 판단이 두 벌이 되고 한쪽만 고쳐진다
 * ([[feedback_simple_composable_no_duplication]]).
 */
export const summonerDeliveryText = (
  job: WorkerJobRecord,
  outcome: WorkerOutcome,
): string =>
  // ★세 가지를 **구분**한다 (ADR 위험 목록 "취소 결과의 의미"). 종전엔 취소도
  //  `[… 완료] 실패했습니다: 사용자 요청으로 취소되었습니다.` 로 나갔다 — 한 문장에
  //  거짓이 둘이다(완료도 실패도 아니다). 매니저가 그걸 고장으로 읽으면 **사용자가 방금
  //  멈춘 작업을 다시 띄운다** — 명시적 사용자 행위를 모델이 되돌리는 셈이라, 사용자는
  //  멈췄는데 계속 도는 걸 보게 된다.
  // ★취소를 **가장 먼저** 본다 (2026-08-20 적대 검토 A5). `onWorkerComplete` 는 취소 직후
  //  매니저가 마지막 도구를 끝내고 결과를 낸 경우에도 취소 상태를 보존한다(코드가 명시적으로
  //  다루는 실재 경로) — 그때 `{result}` 가 들어오므로, `"result" in outcome` 을 먼저 보면
  //  **사용자가 멈춘 작업을 "완료 · 결과" 로 보고**하게 된다. 이 함수가 막으려던 그 오독이다.
  job.status === "cancelled"
    ? `[백그라운드 서브에이전트 '${job.label}' **중지됨**] 사용자가 이 작업을 멈췄습니다 — ` +
      `고장이 아닙니다. **다시 띄우지 마세요.** 남은 작업만 이어가고, 이 몫이 꼭 필요하면 ` +
      `사용자에게 먼저 물어보세요.`
    : "result" in outcome
      ? `[백그라운드 서브에이전트 '${job.label}' 완료] 결과:\n${outcome.result}`
      : failedReport(outcome) !== undefined
        // Failed reports are evidence, not proof that the whole task completed.
        ? `[백그라운드 서브에이전트 '${job.label}' 실패(보고 보존)] 원인: ${redactSecrets(outcome.error)}\n` +
          `실패 전에 남긴 보고입니다. 전체 작업 완료를 뜻하지 않습니다:\n${failedReport(outcome)}`
        : `[백그라운드 서브에이전트 '${job.label}' 실패] ${redactSecrets(outcome.error)}`;

const deliverToSummoner = (
  job: WorkerJobRecord,
  outcome: WorkerOutcome,
): boolean => {
  const parentId = parentJobIdOf(job.threadKey);
  if (parentId === undefined) return false; // 소환자가 세션 — 새 턴 경로.
  const parent = jobs.get(parentId);
  if (parent === undefined || parent.status !== "running") return false;
  const head = summonerDeliveryText(job, outcome);
  // raw 는 **사용자 원문** 자리다(steering.ts 주석) — 여기엔 사용자가 친 게 없으므로
  // 둘을 같은 값으로 둔다. 서로 다른 문구를 넣으면 미소비 재주입 때 사용자 화면에
  // 우리 framing 이 "사용자가 보낸 메시지" 로 노출된다(2026-07-27 실사고와 같은 창).
  const text = head;
  // ★개입 큐가 아니라 **결과 수신함**으로 (위 jobResultChannels 주석의 실측 근거).
  const box = jobResultChannels.get(parentId);
  if (box === undefined) return false;
  const ok = box.push({ text, raw: text, ts: Date.now(), source: "job" });
  // ★배달됐음을 **레코드에 남긴다** — 점호(`takeUndeliveredChildResults`)가 이걸 본다.
  if (ok) job.resultDelivered = true;
  publishSteerAttempt({
    jobId: parentId,
    message: text,
    outcome: ok ? "delivered" : "closed",
    source: "job", // 결과다 — 지시가 아니다(셸 대기를 «새 지시» 로 깨우지 않는다 · 매니저는 결과를 거두기 턴에서야 읽는다)
  });
  return ok;
};

/**
 * 한도로 실패한 **최상위 작업**(소환자가 세션)이면 그 대화에 재개를 건다 — 결과는 잡의 `limitResume` 칸(통지·합류가 같이 읽는다).
 * 소환자가 매니저인 하위 작업은 대상이 아니다(돌고 있으면 매니저 결과함으로 가고, 끝났으면 매니저가 항목이다 — 설계 §3.5 표). ★그 판정은
 *  `noteLimitStop` 의 «사람의 대화인가» 한 곳이다 — 하위 작업의 좌표는 늘 `worker:`/`agent:` 라 거기서 빠진다(여기서 또 가르면 같은 판단 두 벌).
 * 저장소 실패는 삼킨다 — 그러면 현행 통지 그대로(Q6).
 */
const noteJobLimitStop = (jobId: string, outcome: WorkerOutcome): void => {
  if (!("error" in outcome) || outcome.resumeAtMs === undefined) return;
  const job = jobs.get(jobId);
  if (job === undefined || job.status !== "failed") return;
  try {
    const note = noteLimitStop({
      session: job.threadKey,
      resumeAtMs: outcome.resumeAtMs,
      item: { kind: "job", at: Date.now(), label: job.label, jobId, ...(job.modelTier !== undefined ? { modelTier: String(job.modelTier) } : {}) },
      dest: destForJob(job),
    });
    if (note !== undefined) job.limitResume = note;
  } catch (e) {
    console.warn(`worker-jobs: '${job.label}'(${jobId}) 한도 재개를 못 걸었다 — 현행 통지로: ${e instanceof Error ? e.message : String(e)}`);
  }
};

/** 합류 결과의 실패 꼬리 — 재개를 걸었거나 상한이면 같은 한 줄(통지와 같은 칸). 없으면 "". */
export const jobLimitResumeLine = (job: WorkerJobRecord): string =>
  job.limitResume === undefined ? "" : `\n${resumeNoteLine(job.limitResume)}`;

/** 잡이 아직 도는가 — 중복 소환 판정이 «이미 끝난 잡» 을 돌려주지 않게(2026-10-02 적대 검토 P-4). */
export const isJobRunning = (jobId: string): boolean => jobs.get(jobId)?.status === "running";

/**
 * 완료 배달 — 메인 완료 턴으로 갔으면 true(늦은 지시는 그 턴·그 안전망에 실렸다). 밖에서 부르지 마라 — 늦은 지시의
 * 별도 통지는 `onWorkerComplete` 가 이 값으로 **한 곳에서** 정한다(2026-10-02 재검토: 레지스트리 두 곳이 이 판정을
 * 각자 들고 있어 배선을 아무도 안 쟀다 — 변이 14개 생존).
 */
const deliverCompletion = async (
  jobId: string,
  outcome: WorkerOutcome,
  lateUserMessages: readonly string[],
  leftoverNotices: readonly SteeringInput[] = [],
): Promise<boolean | "parked"> => {
  // ★막 끝나는 소환자의 읽지 못한 알림 — 상태 마킹 **직후 동기로** 다시 배달한다(설계 §5.5). 합성 턴은 완료 턴을 줄 세운 **바로 다음**에
  //  (완료 턴이 없는 갈래면 그 갈래가 정해지는 즉시). 아래 `try/finally` 가 어느 경로로 끝나든 한 번은 세운다.
  //  `fire` 는 한 번만 도는 함수다(`redeliverLeftoverNotices`) — 갈래가 먼저 부르고, 여기 finally 는 빠진 경로(예외)의 안전망이다.
  const noticeTurns = { fire: (): void => {} };
  try {
    return await deliverCompletionInner(jobId, outcome, lateUserMessages, leftoverNotices, noticeTurns);
  } finally {
    noticeTurns.fire();
  }
};

const deliverCompletionInner = async (
  jobId: string,
  outcome: WorkerOutcome,
  lateUserMessages: readonly string[],
  leftoverNotices: readonly SteeringInput[],
  noticeTurns: { fire: () => void },
): Promise<boolean | "parked"> => {
  const queueNoticeTurns = (): void => noticeTurns.fire();
  // 1) 레지스트리 마킹. 단 이미 cancelled 면(cancelJob 이 abort 전 마킹) 그 status 보존 —
  //    abort 가 runRegionA 를 reject 시켜 여기로 error 가 와도 "실패" 아닌 "취소"로 통지.
  const existing = jobs.get(jobId);
  if ("result" in outcome) {
    // 취소 직후 매니저가 마지막 도구를 끝내고 결과를 낸 희귀 경우 — 취소 의도 보존(통지 일관).
    if (existing?.status !== "cancelled") markDone(jobId, outcome.result);
  } else if (existing?.status === "cancelled") {
    // 이미 취소 마킹됨 — 재마킹 불요(멱등). buildCompletionPrompt 가 취소 문구로 분기.
  } else {
    // 시크릿 누수 0 — redactSecrets 통과 후 기록 (architect §7).
    const { redactSecrets } = await import("./outbound-sanitize.js");
    // 완성된 본 보고도 같은 redact — 종전엔 오류 문자열 안에 섞여 이 redact 를 지났다(같은 처리 유지 · 설계 §4-1).
    markFailed(
      jobId,
      redactSecrets(outcome.error),
      outcome.errorName,
      failedReport(outcome) !== undefined ? redactSecrets(failedReport(outcome)!) : undefined,
    );
    // ★한도 자동 이어가기 (2026-10-23 §3.6) — 마킹 **바로 다음, await 없이**: 합류 쪽이 상태를 읽을 때 이미 칸이 있다.
    noteJobLimitStop(jobId, outcome);
  }
  // 읽지 못한 알림 재배달 — 마킹 직후, 같은 동기 구간(이 잡이 이제 running 이 아니므로 받을 스레드는 소유 세션이다).
  if (leftoverNotices.length > 0) noticeTurns.fire = redeliverLeftoverNotices(leftoverNotices);

  const found = jobs.get(jobId);
  if (found === undefined) {
    console.error(`worker-jobs: onWorkerComplete unknown jobId=${jobId}`);
    return false;
  }
  // ─── ⓪ **합류가 선점했으면 지금 밀어넣지 않는다** (2026-09-03 · 2026-10-23 «보류») ───────────
  //  `wait_for_worker` 로 부른 **직속 소환자**가 결과를 직접 받는다. 여기서 또 밀어넣으면 **같은 것을
  //  두 번 보고**한다. 상태 마킹(markDone/markFailed)은 **위에서 이미 끝났으므로** 합류 쪽이 그 값을 읽는다.
  //  ★버리지 않고 **보류**한다 — 그 합류가 결과를 넘기지 못하고 끝나면(취소·예외·시한) `releaseJobJoin` 이
  //   아래 ① 이하로 보낸다(종전엔 여기서 끝이라 그 결과가 사라졌다 — 외부 GPT 검토 R1-1·R1-2).
  if (isJobJoined(jobId)) {
    parkedCompletions.set(jobId, { job: found, outcome, late: lateUserMessages, handedOff: false });
    console.log(
      `worker-jobs: '${found.label}'(${jobId}) 는 합류(wait_for_worker)가 선점 — 배달 보류(합류가 넘겨받으면 재주입 생략)`,
    );
    queueNoticeTurns(); // 완료 턴이 없는 갈래 — 알림 턴을 지금 세운다.
    return "parked";
  }
  return routeCompletion(found, jobId, outcome, lateUserMessages, queueNoticeTurns);
};

/**
 * ⓪ 이후의 배달 — 결과 수신함 → 연쇄 취소 → 좌표 환원 → 실패 raw / 메인 재주입 + 안전망. 메인 완료 턴으로 갔으면 true.
 * ★`deliverCompletion` 과 보류를 닫는 `closeParkedCompletion` 만 부른다(두 번째 배달 경로를 만들지 않는다).
 */
const routeCompletion = async (
  found: WorkerJobRecord,
  jobId: string,
  outcome: WorkerOutcome,
  lateUserMessages: readonly string[],
  /**
   * 읽지 못한 알림의 합성 턴을 세운다(설계 §5.5-3) — 메인 완료 턴 갈래면 그 턴을 **줄 세운 바로 다음**, 그 밖의 갈래(결과 수신함·연쇄 취소·
   *  실패 raw·핸들러 없음)면 갈래가 정해지는 즉시. 한 번만 돈다(호출자가 보장). 보류를 닫는 경로는 알림이 없어 생략.
   */
  queueNoticeTurns: () => void = () => {},
): Promise<boolean> => {
  // ─── ① 소환자가 **돌고 있는 매니저**면 그 턴의 steering 큐로 (ADR 2026-08-19 §4) ────
  // 새 턴을 여는 아래 경로보다 **먼저** 본다: 매니저 좌표(`worker:<id>`)로 합성 유저턴을
  // 열면 그 턴은 돌고 있는 매니저에게 안 닿고(매니저는 핸들러가 아니라 runRegionA 안이다)
  // 별개 턴으로 새 나간다. 소환자가 세션이거나 매니저가 이미 끝났으면 false 로 떨어져
  // 아래 종전 경로로 간다(회귀 0).
  if (deliverToSummoner(found, outcome)) {
    queueNoticeTurns();
    console.log(
      // ★낱말을 바로잡았다 (2026-09-01). 종전엔 «steering 큐로 전달» 이라고 찍었는데
      //  실제로는 **결과 수신함**(`jobResultChannels`)이다 — 바로 위 코드 주석이 그렇게
      //  명시하는데 로그만 옛 낱말이었다. 이 한 줄 때문에 사고 재구성 때 전달 경로를
      //  «개입(steering)» 으로 오독했다. 로그가 1차 진단면이면 틀린 낱말은 틀린 수치와
      //  같은 무게다([[feedback_logs_must_stand_alone]]).
      `worker-jobs: '${found.label}'(${jobId}) 결과를 소환자 매니저 ` +
        `${parentJobIdOf(found.threadKey) ?? "?"} 의 결과 수신함으로 전달 — 그 매니저가 턴을 마치면 거두기 턴에서 반영`,
    );
    return false;
  }

  // ─── ①-b 연쇄 취소는 **부모 알림 하나로** 닫는다 (2026-08-19) ───────────────────
  //  사용자가 매니저를 중지하면 그 밑 자식이 전부 같이 끊긴다(cancelDescendants). 그런데
  //  자식마다 완료 통지가 나가면 **한 번 누른 중지에 알림이 잡 수만큼** 온다(실측: 자식 2 →
  //  알림 3번). `wait:false` 이전엔 서브가 이 경로를 안 타서 1번이었으니 내가 만든 회귀다.
  //  ★잡 기록·대시보드 이벤트는 그대로 남는다(publishWorkerLifecycle 은 markCancelled 안).
  //   지우는 게 아니라 **말하지 않는** 것이다 — 사용자가 이미 아는 사실이라서.
  if (isCascadeCancelled(found)) {
    queueNoticeTurns();
    console.log(
      `worker-jobs: '${found.label}'(${jobId}) 연쇄 취소 — 상위 알림으로 갈음(개별 통지 생략)`,
    );
    return false;
  }

  // ─── ② 보고 좌표 환원 — 소환자가 **잡인데 이미 끝난** 경우 (2026-08-19) ───────────
  //
  //  백그라운드 서브의 `threadKey` 는 소환자 좌표다. 소환자가 매니저면 `worker:<id>` 인데,
  //  그 매니저가 자식보다 **먼저 끝나면** 아래 재주입이 그 좌표로 합성 턴을 연다.
  //  `worker:<id>` 는 사용자 세션이 아니다 — 실측하면 발송 대상이 없어 "미배달 45자" 로
  //  떨어지고 결과는 **아무도 못 본다**(조용한 손실). 지휘자가 연주자보다 먼저 끝나는 건
  //  드문 일이 아니다: 매니저가 여럿을 `wait:false` 로 띄우고 자기 할 말을 끝내면 바로 이
  //  상황이다. `wait:false` 를 만들면서 내가 낸 구멍이라 여기서 닫는다.
  //
  //  `resolveOwnerThreadKey` 가 자식→부모→…→세션으로 환원한다(이미 있던 함수 — 대시보드
  //  세션 귀속이 같은 문제를 이미 풀어놨다). 소환자가 처음부터 세션이면 그대로다(회귀 0).
  //  ★반드시 ① **뒤**에 온다 — 먼저 하면 좌표가 세션으로 바뀌어 "돌고 있는 매니저" 를
  //   못 찾고 매니저 라우팅이 통째로 죽는다.
  const owner = resolveOwnerThreadKey(found.threadKey);
  // ★환원되면 «맡긴 임무» 는 메인이 아니라 먼저 끝난 매니저가 쓴 하위 지시다 — 완료 턴에 그렇게 밝힌다(2026-10-02 적대 검토 P-5).
  const summonerJobId = parentJobIdOf(found.threadKey);
  const job =
    parentJobIdOf(found.threadKey) !== undefined &&
    owner !== "" &&
    owner !== found.threadKey
      ? ((): WorkerJobRecord => {
          console.log(
            `worker-jobs: '${found.label}'(${jobId}) 의 소환자(${found.threadKey})가 이미 끝나 ` +
              `보고 좌표를 소유 세션 ${owner} 로 환원`,
          );
          return { ...found, threadKey: owner };
        })()
      : found;

  // ─── 여기서부터 **사용자 대상 종료 통지** 갈래다 — 전달 상태를 연다(2026-10-31 완료 보고 복구 §5-2) ───────────
  //  위 두 갈래(소환자 결과함 · 연쇄 취소)는 «미전달» 이 아니다(부모가 받았거나 상위 알림이 갈음) — NULL 그대로.
  //  ★앞의 상태 마킹과 같은 동기 구간(사이에 await 없음)이라 «마킹 뒤 sending 전» 창은 강제 종료로만 생긴다(§5-5 ①).
  //  자동 회수 대상 = 잡을 띄운 **사람 대화**(세션 라벨과 같은 판정) — 아니면 조회만.
  const noticeSession = jobSessionLabel(found.threadKey).labelSession;
  beginNoticeSending(jobId, noticeSession);

  if (mainHandler === undefined) {
    queueNoticeTurns();
    console.error(
      `worker-jobs: 메인 핸들러 미등록 — 매니저 '${job.label}'(${jobId}) 완료 보고 불가`,
    );
    settleFirstNotice(jobId, false, noticeSession);
    return false;
  }

  // notifyDest(스케줄 등이 주입한 generic 좌표) 우선, 없으면 channel/threadKey 폴백(회귀 0).
  // baseOpts = 우회 통지(관측 발행 O) 좌표 — failed 직행·done 안전망이 `sendJobNotice` 로 쓴다.
  const dest = destForJob(job);
  const baseOpts = {
    sessionThreadKey: notifySessionThreadKey(job.threadKey),
    ...jobSessionLabel(job.threadKey),
  };

  // ─── 실패 — LLM 무경유 raw 통지로 *결정* 전달 (actionable, deadlock-free) ──────
  // failed 는 (a) 사용자가 *무조건* 알아야 하는 운영 사건이고, (b) LLM 이 실패
  // 원인에 보탤 material 이 없으며(원인 문자열이 곧 전부), (c) 매니저 실패의 흔한 원인이 모델 풀
  // 소진(codex 429 + claude idle, 2026-06-22 실측)이라 *같은 죽은 풀로 재주입 turn 을 돌리면
  // 통지마저 침묵* 한다. → recoverInterruptedJobs 와 동형으로 raw 아웃바운드 직행해 모델
  // 상태와 무관하게 결정적으로 전달한다(LLM-agnostic — 어댑터·모델 무관). humanizeWorkerError
  // 가 "왜·언제 다시"(예 429 → ~N분 후 리셋)를 담아 actionable(임무 §2). 채널 직행이라 메인
  // thread/직렬 큐를 안 타 폴러·메인루프 차단 0(fire-and-forget 격리 유지). 본 함수는 매니저의
  // 분리된 promise 안에서 await 되므로 데몬 메인루프와 무관.
  // ★`failed` 만 raw 직행이다 (2026-08-15). `cancelled` 는 아래 재주입 경로로 간다 —
  //  근거는 buildCompletionPrompt 의 취소 분기 주석에.
  if (job.status !== "done" && job.status !== "cancelled") {
    queueNoticeTurns(); // 실패 raw 갈래 — 완료 턴이 없다(마킹 직후와 같은 동기 구간).
    const text = buildRawNotice(job);
    try {
      // ★턴 밖 통지 — 그 대화에서 도는(또는 막 끝난) 턴의 답이 아니다(독립 출력 표식, 2026-12-15).
      const observed = await sendJobNotice(dest, { ...baseOpts, standalone: true }, text);
      settleFirstNotice(jobId, true, noticeSession);
      // ★사본은 전달 상태를 확정한 **뒤** — 완료 보고와 같은 egress 규칙(2026-12-15 사용자: «백그라운드 작업중에 한도에 걸리면 안오는거같은데»).
      await copyJobNoticeToEgress(job, dest, text, observed);
    } catch (e) {
      const reason = e instanceof Error ? e.message : String(e);
      console.error(
        `worker-jobs: ${job.status} 통지 전송 실패 (job='${job.label}' ${jobId} thread=${job.threadKey}): ${reason}`,
      );
      settleFirstNotice(jobId, false, noticeSession);
    }
    return false;
  }

  // ─── 성공(done)·취소(cancelled) — 메인 인격 재주입 + raw 안전망 ──────────────────
  // 성공 결과는 메인(같은 SYSTEM/AGENT 인격 + thread history)이 맥락 입혀 보고해야 가치가
  // 산다(W-I1). 단 재주입 turn 도 모델 풀 소진 시 침묵할 수 있으므로 delivered 추적 + raw
  // 안전망으로 "결과는 무조건 전달" 을 보장한다(통지 미도착 0).
  //
  // 합성 user-turn 구성. text = 내부 스캐폴딩(메인이 echo 안 하도록 sysprompt +
  // stripInternalRuntimeScaffolding 이중 방어). reply 는 delivered 추적으로 감싼다 —
  // 재주입 turn 이 사용자에게 *실제로* 한 줄이라도 내보냈는지 알아야 안전망 이중 발화를 피한다.
  // 재주입 reply 는 *관측 발행 안 하는* raw 전송(observe:false) — 물리 발송(telegram send)은
  // 하되 대시보드 관측은 핸들러(index.ts) 성공분기 단일 지점에 위임한다. 일반 turn 과 대칭 →
  // 대시보드 이중 버블 0(과거엔 여기 우회 통지의 publishOut + 핸들러 발행 둘 다 = 이중이었다).
  // ★표시는 비워도 **귀속은 싣는다** (2026-09-25 사용자: *"답글로 보냈는데 해당 세션으로 안 가고
  //  기본 세션으로 갈 때가 있어"*). 종전엔 귀속까지 비어 결과 보고가 답장 매핑 없이 나갔다 —
  //  사용자가 가장 답글을 달 법한 메시지다. 로그: `답장 매핑을 못 남겼습니다 … label=worker` →
  //  `발원 세션을 못 찾았습니다 … dashboard:default 으로 진행`. 귀속 세션은 우회 통지(baseOpts)와 같은 규칙.
  const reinjectReply = reacquireReply(dest, {
    observe: false,
    originThreadKey: notifySessionThreadKey(job.threadKey),
    ...jobSessionLabel(job.threadKey),
  });
  let delivered = false;
  /** 완료 턴이 실패 안내를 보냈나 — 그 안내가 이 대화의 턴 카드를 이미 닫았다(아래 안전망 표식 판단). */
  let sentFailureNotice = false;
  const trackedReply = async (
    text: string,
    opts?: ReplyOptions,
  ): Promise<void> => {
    await reinjectReply(text, opts);
    if (opts?.turnFailed === true) sentFailureNotice = true;
    // send 성공 후에만 마킹 — throw 시 미마킹 → 안전망 발화.
    // ★턴이 **실패해 보낸 오류 문구**는 전달로 세지 않는다 (2026-10-02 적대 검토 P-1). 종전엔 오류 안내가 delivered 를 켜
    //  안전망이 꺼졌고, 매니저 결과는 영영 안 갔다. 완료 턴이 이제 남은 일을 이어 하므로(길어지고 실패할 수 있다) 커졌다.
    if (opts?.turnFailed !== true) delivered = true;
  };
  // 세션-정체성 정규화(채널/세션 분리 ADR 2026-07-15 §D1, QA §6 P1) — 재주입 완료턴이
  // route() 를 통해 **실세션 정체성**(resume/history/context boundary)에 붙도록, 사용자 세션
  // threadKey(dashboard:*)이면서 job.channel 이 canonical 과 다를 때만(telegram/cli發 매니저)
  // session 을 실어 정규화한다 → route 가 (SESSION_STORAGE_CHANNEL, job.threadKey) 로 키잉해
  // 이전 유저턴과 **동일 세션 정체성**(resume/transcript 파편화 해소). ★내부 파생 스레드
  // (scheduler:/worker:/endpoint: 등)·대시보드發(이미 canonical)은 정규화 채널 === job.channel →
  // session 미부여 = 현행 passthrough(스케줄러·서브에이전트 세션 정체성 무변경, 회귀 0).
  // 주소는 보고 좌표가 이 턴의 채널과 같을 때만 싣는다(`jobTurnSession` — 점검·알림 턴과 같은 한 함수).
  // 파일도 글 보고와 같은 발원 세션으로 묶는다 — 파일에 답글을 달면 매니저를 띄운 세션으로 돌아온다.
  const completionSendAttachment = attachmentSenderFor(dest.channel, dest.target ?? null, notifySessionThreadKey(job.threadKey), jobSessionLabel(job.threadKey).labelSession);
  // 선택지도 같은 좌표로 — 없으면 이 턴의 선택지가 «함께 보낼 채널» 에만 가고 이 대화엔 안 뜬다(2026-10-01).
  //  ★고른 값이 돌아갈 자리는 **물어본 스레드**(job.threadKey — 이 완료 턴이 도는 곳)다. 표시 세션(`notifySessionThreadKey`)을
  //   넘기면 내부 스레드 잡(스케줄 등)의 버튼 답이 질문 없는 기본 세션에 떨어진다 — egress 도 같은 턴에서 msg.threadKey 를 넘긴다
  //   (적대 검토: 한 턴 안에서 두 규칙이 갈렸다).
  const completionPresentOptions = optionsPresenterFor(dest.channel, dest.target ?? null, job.threadKey, jobSessionLabel(job.threadKey).labelSession);
  const synthetic = {
    channel: job.channel,
    channelUserId: job.channelUserId,
    threadKey: job.threadKey,
    text: buildCompletionPrompt(job, {
      late: lateUserMessages,
      ...(job !== found && summonerJobId !== undefined ? { summonerLabel: jobs.get(summonerJobId)?.label ?? summonerJobId } : {}),
    }),
    ...jobTurnSession(job, dest),
    // 내부 기원 표식 — 핸들러가 `channel.message.in` 관측 발행을 스킵(스캐폴딩 텍스트가
    // 대시보드에 "나(user)"로 새는 걸 차단). 라우팅·직렬화 등 나머지는 실 인바운드와 동일.
    synthetic: true,
    // ★출처 표식 — 진단 전용 (2026-09-21). 점검 재주입과 같은 `synthetic:true` 라
    //  둘을 가르려면 이 한 칸이 필요하다. 요청 payload 엔 안 실린다.
    turnOrigin: "worker-completion" as const,
    receivedAt: Date.now(),
    reply: trackedReply,
    // ★결과물도 같은 좌표로 보낼 수 있게 (2026-09-30) — 종전엔 이 자리가 비어 `send_file` 이 매번 «자동 보고 턴이라
    //  보낼 통로가 없습니다» 로 막혔다(외부 설치본 09-29 5회). 채널이 파일 발송을 못 하면(CLI) 비워 두고 종전 동작.
    ...(completionSendAttachment !== undefined ? { sendAttachment: completionSendAttachment } : {}),
    // ★선택지 카드가 **실제로 떴으면** 사용자는 무언가를 받았다 — 전달로 센다(2026-11-17). 본문 없이 선택지만 띄우고 정상 종료한 턴은
    //  채널 답을 보내지 않으므로(`deliverTurnReply` 빈 본문 생략) 이걸 안 세면 안전망이 raw 통지를 하나 더 보낸다. 렌더 실패는 세지 않는다.
    ...(completionPresentOptions !== undefined
      ? {
          presentOptions: async (...args: Parameters<typeof completionPresentOptions>) => {
            const r = await completionPresentOptions(...args);
            if (r.ok) delivered = true;
            return r;
          },
        }
      : {}),
    // ★이 답이 실제로 나가는 좌표 — egress fan-out 이 같은 곳에 또 보내지 않게.
    replyTarget: { channel: dest.channel, target: dest.target ?? null },
    // ★이 턴에서 띄우는 매니저·서브의 보고 좌표 · 턴 밖 통지(쿨다운) 좌표 — `turnReachOf` 주석.
    ...turnReachOf(job),
  };

  // 메인 핸들러로 재주입 (유저 interim turn 과 직렬). ★ mainHandler(=serializedHandler)
  // 가 *자체적으로* enqueueThreadTurn 으로 직렬화하므로 여기서 또 enqueueThreadTurn 으로
  // 감싸면 같은 thread 에 이중 enqueue → 재진입 deadlock(외부 task 가 내부 task 를 await 하는데
  // 내부 task 는 외부 tail 을 기다림) → 통지 턴이 영영 실행 안 됨(2026-06-20 발견). 직접 호출해
  // 단일 enqueue 로 닫는다. 재주입을 *await* 해 delivered 를 본 뒤 안전망을 결정한다 — 이
  // await 은 매니저의 분리 promise 안이라 데몬 메인루프·폴러를 막지 않는다(매니저는 fire-and-forget).
  const handler = mainHandler;
  try {
    // ★줄 서는 것과 기다리는 것을 가른다 — `handler` 는 부른 자리에서 줄을 세우므로(동기), 알림 턴을 **그 바로 뒤에** 세워
    //  순서를 «완료 → 알림» 으로 고정한다. 완료 턴의 끝을 기다린 뒤에 세우면 그 턴이 자식을 합류하는 동안 알림이 합류를 못 깨운다(설계 §5.5 R1).
    const turnP = handler(synthetic);
    queueNoticeTurns();
    await turnP;
  } catch (e) {
    const reason = e instanceof Error ? e.message : String(e);
    console.error(
      `worker-jobs: 완료 재주입 실패 (job='${job.label}' ${jobId} thread=${job.threadKey}): ${reason}`,
    );
  }

  // 안전망 — 재주입 turn 이 사용자에게 아무것도 못 보냈으면(모델 풀 소진·채널 throw 등) LLM
  // 무경유 raw 통지로 결과를 결정 전달한다. delivered=true 면(LLM 이 이미 보고) 생략 → 이중 0.
  if (!delivered) {
    const text = buildRawNotice(job) + lateNotice(lateUserMessages, job.label);
    try {
      // 표식 없음 — 방금 돈 완료 턴의 답을 대신한다(그 턴 카드를 닫는 종전 동작 유지). ★단 완료 턴이 실패 안내를 이미 보냈으면
      //  (한도로 완료 턴이 죽는 주 경로) 그 안내가 카드를 닫았다 — 표식이 없으면 이 결과가 그 닫힌 카드에 흡수돼 실시간에 안 보인다(2026-12-15).
      const observed = await sendJobNotice(dest, sentFailureNotice ? { ...baseOpts, standalone: true } : baseOpts, text);
      console.warn(
        `worker-jobs: 완료 재주입 통지 미도달 — raw 안전망 통지 발화 (job='${job.label}' ${jobId})`,
      );
      settleFirstNotice(jobId, true, noticeSession);
      // 완료 턴이 egress 로도 못 냈다 — 같은 규칙으로 사본(전달 상태 확정 뒤).
      await copyJobNoticeToEgress(job, dest, text, observed);
    } catch (e) {
      const reason = e instanceof Error ? e.message : String(e);
      console.error(
        `worker-jobs: raw 안전망 통지마저 실패 (job='${job.label}' ${jobId}): ${reason}`,
      );
      settleFirstNotice(jobId, false, noticeSession);
    }
  } else {
    // 재주입 턴이 한 줄이라도 보냈다 — 기존 `trackedReply` 계약 그대로 전달로 본다(일부만 갔어도 — §5-5 ⑧).
    settleFirstNotice(jobId, true, noticeSession);
  }
  return true;
};

/**
 * region 의 runner 가 부르는 완료 훅. ★`lateUserMessages` = 작업자가 끝난 **뒤** 도착해 반영 못 한 사용자 지시 —
 * 메인 완료 턴으로 가면 거기 «먼저 따르라» 로 싣고, 그 밖의 길(실패·매니저 큐·합류·연쇄 취소)이면 여기서 정직하게
 * 통지한다. 결과 보고 **뒤**에 보내야 «그 작업 끝났는데 이건 못 받았다» 순서가 맞다.
 */
export const onWorkerComplete = async (
  jobId: string,
  outcome: WorkerOutcome,
  lateUserMessages: readonly string[] = [],
  /** 작업자가 끝나 반영 못 한 **소환자 작업의** 지시(`partitionSteering().summonerMessages`) — 사용자 것이 아니다. */
  lateSummonerMessages: readonly SteeringInput[] = [],
  /** 이 매니저가 끝나 읽지 못한 **자식의 작업자 알림**(`noticeOf` 달린 작업 쪽 잔여, 설계 §5.5) — 아직 도는 자식이면 위로 다시 배달한다. */
  leftoverNotices: readonly SteeringInput[] = [],
): Promise<void> => {
  let carried: boolean | "parked" = false;
  let failed = false;
  let failure: unknown;
  markUnappliedFollowups(jobs.get(jobId), [
    ...lateUserMessages.map((raw) => ({ raw, fromJob: false })),
    ...lateSummonerMessages.map((m) => ({ raw: m.raw, fromJob: true })),
  ]);
  try {
    carried = await deliverCompletion(jobId, outcome, lateUserMessages, leftoverNotices);
  } catch (e) {
    failed = true;
    failure = e;
  } finally {
    // ★반송은 결과 배달 **뒤** — 거두기 대기 중인 매니저는 결과함과 지시를 경주시키므로, 반송이 먼저 닿으면 결과 없는 턴을 한 번
    //  돈다(실패 분기는 결과를 `await import` 뒤에 넣는다 — 독립 검토 10-25 · 회귀 ⑥). 결과 배달이 던져도 반송은 한다.
    returnUnappliedToSummoner(jobId, lateSummonerMessages);
  }
  if (carried === "parked") return; // 늦은 지시는 보류를 닫는 쪽이 같은 규칙(`afterRoute`)으로 정한다.
  // ★배달이 던져도 사용자의 늦은 지시는 «반영 못 했다» 로 알린다 — 반송과 같은 보장(독립 검토 10-25 B-4). 던진 자리는 메인 완료 턴 앞뿐이라
  //  (재주입·안전망은 안에서 삼킨다) 그 지시는 어디에도 실리지 않았다 — 실린 것으로 보지 않는다. 오류는 종전대로 호출부에 올린다.
  await afterRoute(jobs.get(jobId), carried, lateUserMessages);
  if (failed) throw failure;
};

/**
 * 소환자 작업이 보낸 지시를 작업자가 못 읽고 끝났으면 **보낸 작업에게** 돌려준다 (2026-10-25). 완료 배달 **뒤**, 동기(`onWorkerComplete`).
 * ★`source:"job"` 이다 — 보낸 매니저도 못 읽고 끝나면 그 러너가 `job` 잔여를 사용자 통지에서 빼므로 «방금 보내신 지시» 로
 *  둔갑하지 않는다. 보낸 작업이 이미 끝나 안 닿아도 로그만 — 사용자가 보낸 말이 아니므로 사용자에게 돌리지도, 다시 반송하지도 않는다.
 */
const returnUnappliedToSummoner = (jobId: string, msgs: readonly SteeringInput[]): void => {
  const label = jobs.get(jobId)?.label ?? jobId;
  for (const from of new Set(msgs.map((m) => m.from).filter((f): f is string => f !== undefined))) {
    const lines = msgs.filter((m) => m.from === from).map((m) => `· ${m.raw}`).join("\n");
    const text =
      `[작업 '${label}'(job_id ${jobId}) 이 끝나 당신이 보낸 지시가 반영되지 않았습니다 — 사용자 지시가 아닙니다]\n${lines}\n` +
      `필요하면 그 작업의 결과를 보고 다시 시키거나 직접 하세요.`;
    // 관측은 «반송» 으로(`returnedBy`) — 없으면 대시보드가 사용자 «지시 추가» 로 그렸고, `from` 에 돌려보낸 작업을 실으면 «'조사' 의 지시»
    //  (자식이 매니저에게 지시)로 그려졌다(독립 검토 10-25 두 번). ★`from`(보낸 소환자) 은 싣지 않는다 — 이 글은 지시가 아니고, `source:"job"`
    //  이라 결과 묶음이다(`partitionSteering` — 다시 반송되지 않는다 · 거두기 대기도 결과로 깨운다).
    const r = steerJob(from, { text, raw: text, ts: Date.now(), source: "job" }, { resetStallClock: false, returnedBy: jobId });
    console[r === "delivered" ? "log" : "warn"](
      `worker-jobs: '${label}'(${jobId}) 가 반영 못 한 소환자 지시 ${String(msgs.filter((m) => m.from === from).length)}건을 ` +
        `보낸 작업 ${from} 에게 돌려줌 — ${r}${r === "delivered" ? "" : "(보낸 작업도 끝남 — 사용자에게 돌리지 않는다)"}`,
    );
  }
};

/** 완료 배달 뒤 늦은 지시 — 메인 완료 턴에 실렸으면(carried) 끝, 아니면 소유자에게 따로 알린다(한 곳에서 정한다). */
const afterRoute = async (
  job: WorkerJobRecord | undefined,
  carried: boolean,
  lateUserMessages: readonly string[],
): Promise<void> => {
  if (carried || lateUserMessages.length === 0) return;
  if (job === undefined) return;
  try {
    await notifyJobOwner(job, lateNotice(lateUserMessages, job.label).trimStart());
  } catch (e) {
    const reason = e instanceof Error ? e.message : String(e);
    console.error(`worker-jobs: 늦은 지시 통지 실패 (job='${job.label}' ${job.jobId}): ${reason}`);
  }
};

/**
 * 보류한 배달을 닫는다 — `releaseJobJoin` 이 **동기적으로 꺼낸 값만** 들고 온다(정확히 한 번).
 * 합류가 넘겨받았으면 종전 «합류가 받아감» 그대로(늦은 지시만 따로), 못 넘겨받았으면 ① 이하로 보낸다.
 */
const closeParkedCompletion = async (p: ParkedCompletion): Promise<void> => {
  const { job, outcome, late } = p;
  try {
    if (p.handedOff) {
      console.log(`worker-jobs: '${job.label}'(${job.jobId}) 합류가 결과를 넘겨받음 — 재주입 생략`);
      await afterRoute(job, false, late);
      return;
    }
    console.log(
      `worker-jobs: '${job.label}'(${job.jobId}) 합류가 결과를 넘기지 못하고 끝남(취소·시한·예외) — 보류한 배달을 소환자 보고 경로로`,
    );
    await afterRoute(job, await routeCompletion(job, job.jobId, outcome, late), late);
  } catch (e) {
    const reason = e instanceof Error ? e.message : String(e);
    console.error(`worker-jobs: 보류한 배달 실패 (job='${job.label}' ${job.jobId}): ${reason}`);
  }
};

// ─── 부팅 복구 (option b, 2026-06-19) ────────────────────────────────────────
// 재시작/크래시로 중단된 매니저(DB status='running')를 사용자에게 정직 통지. index.ts 가
// 채널 start 직후 1회 호출. 통지는 *raw 아웃바운드*(LLM 무경유) — 모델 풀이 죽어 있어도
// 결정적으로 전달된다. 통지 후 status='interrupted' 전이 → 다음 부팅 재통지 0(멱등).

/**
 * 중단 사실을 **관측자에게 알린다** (2026-07-29).
 *
 * ★사고: 재시작하면 DB status 만 조용히 running→interrupted 로 바뀌고 **이벤트가 안 나갔다.**
 *  started/done/failed/cancelled 는 전부 발행하는데 이 전이만 빠져 있었다. 그래서 이벤트
 *  스트림만 보는 관측자(대시보드 SSE replay 등)는 "시작"만 알고 "끝"을 영영 못 배웠고,
 *  재시작 후에도 매니저·서브에이전트가 진행 중으로 남았다(사용자 신고). 실측: dev events 에
 *  종료 이벤트가 아예 없는 worker.started 6건.
 *  대시보드는 이걸 클라이언트 폴링(/api/worker-jobs 대조)으로 덮고 있었는데, 그건 부팅·
 *  재연결 시점에만 도는 **부분 보정**이다 — 사실을 안 알리는 쪽이 근본이다.
 *  발행 실패가 부팅을 막지 않게 조용히 삼킨다(복구 자체는 DB 전이로 이미 끝났다).
 */
const publishInterrupted = (
  job: ReturnType<typeof listInterruptedWorkerJobs>[number],
): void => {
  try {
    // ★끝 시각은 싣지 않는다 — 데몬이 죽은 사이 언제 멈췄는지 모른다(복구 시각은 끝 시각이 아니다).
    publishWorkerLifecycle("worker.interrupted", { ...job, status: "interrupted", finishedAt: null }, {
      error: DAEMON_RESTART_INTERRUPTED,
      task: (job as { task?: string }).task,
    });
  } catch {
    // 관측 발행 실패는 복구를 되돌리지 않는다.
  }
};

/**
 * 잡 소유 대화로 **raw 통지**(LLM 무경유). 매니저 잔여 steer 고지처럼, 모델 턴을 새로 태우지
 * 않고 사실만 결정적으로 전달해야 하는 곳이 쓴다 — recoverInterruptedJobs 의 중단 통지와 동형.
 * 발송 실패는 호출부가 흡수한다(통지 실패가 매니저 종료를 되돌리지 않는다).
 */
export const notifyJobOwner = async (
  job: {
    jobId: string;
    label: string;
    threadKey: string;
    channel: string;
    notifyDest?: WorkerNotifyDest;
  },
  text: string,
): Promise<void> => {
  const reply = reacquireReply(
    destForJob({
      channel: job.channel as ChannelName,
      threadKey: job.threadKey,
      notifyDest: job.notifyDest,
    }),
    { sessionThreadKey: notifySessionThreadKey(job.threadKey), ...jobSessionLabel(job.threadKey), standalone: true },
  );
  await reply(text);
};

export const recoverInterruptedJobs = async (): Promise<void> => {
  let interrupted: ReturnType<typeof listInterruptedWorkerJobs>;
  try {
    interrupted = listInterruptedWorkerJobs();
  } catch (e) {
    const reason = e instanceof Error ? e.message : String(e);
    console.error(`worker-jobs: 중단 잡 조회 실패: ${reason}`);
    return;
  }
  for (const job of interrupted) {
    // U-I5: **awaited** 서브에이전트는 부모 turn 에 종속 — 재시작 시 부모도 사라져 통지
    // 대상이 없다(고아 통지 방지). status='interrupted' 마킹만 하고 통지는 생략.
    //
    // ★판정을 `kind === "agent"` 에서 `!detached` 로 바꿨다 (2026-08-19). 종전 판정의
    //  근거는 "부모 turn 에 종속" 인데, `spawn_agent(wait:false)` 로 띄운 서브는 부모 턴을
    //  이미 놓았고 **소환자(세션·매니저)는 재시작 후에도 살아 있다.** 그런데도 kind 로
    //  거르면 그 결과는 아무에게도 안 가고 사용자는 시킨 일이 사라진 걸 모른다 —
    //  조용한 손실이라 신고조차 안 들어온다. 근거가 실행 축이었으니 판정도 실행 축으로 한다.
    // 종료 통지 흔적이 있으면 이미 완료 경로에 진입했다. 추적만 종료하고 기존 전달·회수 상태를 보존한다.
    if (!job.detached || job.noticeState !== undefined) {
      persistSafe("recover-untracked", () =>
        updateWorkerJobStatus(job.jobId, "interrupted", Date.now()),
      );
      publishInterrupted(job);
      continue;
    }
    // ★상태 `interrupted` 와 전달 상태 `sending` 을 **보내기 전에** 한 UPDATE 로(2026-10-31 §5-3) — 보내는 도중 죽으면 다음 부팅의
    //  잔여 정리가 `undelivered` 로 돌려 다음 사람 메시지 때 회수된다(종전엔 `running` 으로 남아 다음 부팅에 다시 통지했다).
    //  부팅 시점엔 메모리에 부모가 없어 사람 대화 판정은 `thread_key` 가 사람 대화일 때만 성립한다(같은 함수 — 설계 §5-3).
    const noticeSession = jobSessionLabel(job.threadKey).labelSession;
    if (!beginInterruptedNotice(job.jobId, noticeSession)) {
      // 기록 실패 — 종전처럼 통지 뒤 상태만 바꾼다(전달 상태 없음 · 회수 없음).
      persistSafe("recover", () => updateWorkerJobStatus(job.jobId, "interrupted", Date.now()));
    }
    const text = renderJobNotice({ label: job.label, status: "interrupted" });
    let sent = false;
    try {
      // 영속된 notifyDest(store 가 미러)가 있으면 그걸로, 없으면 channel/threadKey 폴백 →
      // 재시작 후에도 스케줄 매니저 통지가 올바른 chatId 로 도달(정직 통지 강화). store 가
      // notifyDest 컬럼을 아직 안 실어도 폴백이 현행 동작 재현(회귀 0). job.notifyDest 는
      // PersistedWorkerJob 에 additive 라 미존재 시 undefined → 폴백 분기.
      const reply = reacquireReply(
        destForJob({
          channel: job.channel as ChannelName,
          threadKey: job.threadKey,
          notifyDest: (job as { notifyDest?: WorkerNotifyDest }).notifyDest,
        }),
        // 턴 밖 통지(독립 출력 표식). 사본은 없다 — 띄운 턴의 egress 제한을 영속하지 않아 같은 규칙을 재현할 수 없다.
        { sessionThreadKey: notifySessionThreadKey(job.threadKey), ...jobSessionLabel(job.threadKey), standalone: true },
      );
      await reply(text);
      sent = true;
    } catch (e) {
      const reason = e instanceof Error ? e.message : String(e);
      console.error(
        `worker-jobs: 중단 통지 전송 실패 (job='${job.label}' ${job.jobId}): ${reason}`,
      );
    }
    settleFirstNotice(job.jobId, sent, noticeSession);
    publishInterrupted(job);
  }
  // 터미널 전이(interrupted) 배치 종료 후 1회만 prune — 루프 안에서 N번 부르지 않음(§5 얇게).
  if (interrupted.length > 0) pruneTerminalJobsSafe();
  if (interrupted.length > 0) {
    console.log(
      `worker-jobs: 재시작 시 종료 기록 없는 작업 ${interrupted.length}건 확인`,
    );
  }
};

// ─── region 이 호출할 발사 API 경계 (architect §9-a/§9-b) ─────────────────────
// startWorkerJob = (a) registerJob (b) region 의 runWorkerJob 을 fire-and-forget 호출.
// 단 runWorkerJob(매니저 실행 본체 = runRegionA on worker:<jobId>)은 region 파트 →
// 본 모듈은 그 함수를 *주입* 받아 호출만 한다(경계 명확, 순환은 region 이 lazy import).

/**
 * region 이 구현·주입하는 매니저 실행 본체 시그니처.
 *  - job: 본 모듈이 registerJob 으로 만든 레코드 (jobId·task·threadKey 등).
 *  - 매니저는 `worker:<jobId>` thread 에서 runRegionA 실행(메인 history 청결, §3).
 *  - workerDepth:1 가드 + createJobAbort().signal 주입은 region 책임(daemon 헬퍼 제공).
 *  - 완료/실패 시 onWorkerComplete(jobId, ...) 를 부른다 (await 불필요).
 *  - fire-and-forget — 반환 즉시(매니저는 백그라운드). throw 금지(내부에서 onComplete 로 닫음).
 */
export type WorkerRunner = (job: WorkerJobRecord) => void;

let workerRunner: WorkerRunner | undefined;

/**
 * region 의 worker-registry 가 부팅 시(또는 lazy) 매니저 실행 본체를 주입.
 * 미주입 상태에서 startWorkerJob 호출 시 명시 에러(사일런트 실패 회피).
 */
export const registerWorkerRunner = (runner: WorkerRunner): void => {
  workerRunner = runner;
};

/**
 * 등록된 러너 조회 — **배선 검사용**. 적대 검토(2026-08-20 B3)에서
 * `registerWorkerRunner(runWorkerJob)` 을 `registerWorkerRunner(() => {})` 로 바꿔도
 * 스위트가 초록이었다(검사들이 러너를 *직접* 부르기 때문). 그러면 `run_in_background` 가
 * jobId 만 주고 아무것도 안 돌며 잡은 영원히 running 이다 — 조용히, 전 사용자에게.
 */
export const getRegisteredWorkerRunner = (): WorkerRunner | undefined => workerRunner;

export interface StartWorkerJobInput {
  label: string;
  task: string;
  /**
   * **부르는 쪽**의 workerDepth — 0=메인, ≥1=매니저 안 (2026-08-21 적대 검토 A-F2).
   *
   * ★W-I5("매니저는 새 매니저를 못 띄운다")의 집행점이 종전엔 **어댑터 게이트 셋뿐**이었다.
   *  셋 다 풀어도 회귀 1,461건이 초록이었고 코어엔 재발사 가드가 아예 없었다 — 무한 백그라운드
   *  팬아웃이 조용히 가능했다는 뜻이다. 형제 불변식인 손자 금지(subagentDepth)는 코어가 막는데
   *  이쪽만 비대칭으로 비어 있었다.
   *  게다가 이 배치가 매니저에게 "새 매니저는 띄울 수 없습니다" 라고 **문장으로 단언**하기
   *  시작해서, 게이트가 풀리면 역할 문구가 거짓말을 하는 경로까지 생겼다.
   *
   * ★필수 필드다 — 빼면 타입체크가 막는다(이미 도는 게이트를 그물로 쓴다).
   */
  callerWorkerDepth: number;
  /** 완료 재주입이 합류할 원 thread (메인 turn 의 threadKey). */
  threadKey: string;
  channel: ChannelName;
  channelUserId: string;
  /**
   * 완료/실패 통지 generic 목적지 (additive). 매니저 발사 도구(run_in_background)가
   * parentInput.notifyDest 를 읽어 채운다 — 스케줄이 dest(telegram/chatId)를 주입하는 경로.
   * 미지정(텔레그램 직접 발화 등)이면 channel/threadKey 폴백(회귀 0).
   */
  notifyDest?: WorkerNotifyDest;
  /** 띄운 턴의 egress 끔(`WorkerJobRecord.noEgress`) — run_in_background 가 parentInput.noEgress 로 채운다. */
  noEgress?: true;
  /**
   * 실행 cwd(관측+동작) — run_in_background(path=X) 가 프로젝트 스코프 위임 시 그 폴더.
   * registerJob 으로 흘러 잡 레코드·SSE 에 실리고(대시보드 프로젝트 귀속), runner 가
   * 이 값을 childInput.cwd 로 써 매니저의 file-ops 상대경로가 그 폴더 기준(3b). 미지정=home 폴백.
   */
  cwd?: string;
  /**
   * 매니저 모델 등급(high/mid/low 또는 provider:model). run_in_background(tier=X) 가
   * 채운다 — registerJob 이 레코드로 흘려 runner 가 resolveTier→specs 로 그 티어 풀 사용
   * (미지정 시 기본 모델). 서브에이전트 model 등급과 동일 경로. 대시보드 관측에도 실림.
   */
  modelTier?: string;
}

/**
 * spawn_worker 도구가 호출하는 발사 API (즉시 jobId 반환 — W-I2 메인 안 갇힘).
 *  1) registerJob → jobId.
 *  2) region 이 주입한 workerRunner 를 fire-and-forget 호출 (매니저는 백그라운드 진행).
 *  3) jobId 즉시 반환 → 도구는 {jobId, status:"started"} 로 응답.
 *
 * runner 미등록(부팅 순서 이상)이면 잡을 즉시 failed 마킹 + throw 없이 jobId 반환
 * (도구가 정직 보고하도록 — 단 보통은 등록 보장됨).
 */
export const startWorkerJob = (input: StartWorkerJobInput): string => {
  // ★코어 가드 (W-I5) — 어댑터 게이트가 풀려도 여기서 막힌다. 조용히 무시하지 않고 **던진다**:
  //  부른 쪽(도구 핸들러)이 잡아서 모델에게 이유를 돌려줘야, 모델이 다른 길을 고른다.
  if (input.callerWorkerDepth > 0) {
    throw new Error(
      "매니저 안에서는 새 매니저를 띄울 수 없습니다(W-I5). " +
        "필요한 병렬 작업은 spawn_agent 로 서브에이전트를 띄우거나 직접 처리하세요.",
    );
  }
  const jobId = registerJob(input);
  if (workerRunner === undefined) {
    markFailed(jobId, "Manager runner isn't registered (boot order problem)");
    console.error("worker-jobs: startWorkerJob — workerRunner 미등록");
    return jobId;
  }
  const job = jobs.get(jobId)!;
  try {
    // fire-and-forget — runner 내부에서 runRegionA 를 await 안 하고 백그라운드 실행,
    // 완료 시 onWorkerComplete 콜백. runner 가 동기 throw 하면 즉시 failed 마킹.
    workerRunner(job);
  } catch (e) {
    const reason = e instanceof Error ? e.message : String(e);
    markFailed(jobId, reason);
    console.error(`worker-jobs: workerRunner 동기 throw (job=${jobId}): ${reason}`);
  }
  return jobId;
};
