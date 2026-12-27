/**
 * scheduler MCP — SDK in-process MCP server (memory.ts 동형).
 *
 * tools 5종 (contract §5):
 *  - add_schedule    — cron expression dry-parse + nextRun ISO 응답
 *  - list_schedules  — id(한 건 상세·원문) · 요약 목록 페이지(after_id 커서, 진입 상한 안) · only_enabled + 각 row 의 next_run ISO 계산
 *  - update_schedule — 부분 패치 + cron 재검증 + enable/disable 토글 흡수
 *  - delete_schedule — 멱등
 *  - run_schedule    — 지금 한 번 실행(정해진 시각과 같은 실행 경로 — 이력 정책·겹침 방지·목적지 그대로)
 *
 * SDK 외부 노출 이름: mcp__scheduler__{tool}.
 * 권한 게이트가 차단하려면 src/auth/permissions.ts DISALLOWED_TOOLS 에 그 이름으로 추가 가능.
 *
 * cron 객체 생성·취소는 plugin entry (index.ts) 의 startSchedule/stopSchedule 가 담당.
 * 본 모듈은 *등록·조회·삭제* + 새 schedule 활성 시 cron 등록 trigger 만.
 */
import { isAbsolute, resolve } from "node:path";
import { z } from "zod";
import { listOutboundChannels } from "../../../src/core/channel-outbound.js";
import { onDemand } from "../../../src/core/llm-runtime/tool-load-policy.js";
import { fitsToolEntry, TOOL_OUTPUT_ENTRY_CAP } from "../../../src/core/llm-runtime/tool-output-limits.js";
import {
  createSdkMcpServer,
  tool,
  type McpSdkServerConfigWithInstance,
} from "@anthropic-ai/claude-agent-sdk";
import { Cron } from "croner";
import {
  KEEP_RUNS_MAX,
  addSchedule,
  deleteSchedule,
  endWait,
  getSchedule,
  isTimer,
  listSchedules,
  updateSchedule,
  type ScheduleRow,
} from "../../../src/store/schedules.js";
import type { PluginHost } from "../../../src/core/plugins/host.js";
import { enableBlock, parseScheduleTime, scheduleTiming } from "../../../src/core/schedule-timing.js";
import { waitPathState } from "../../../src/core/wait-path.js";
import { moveLimitResumeWith } from "../../../src/core/limit-resume.js";

const okJson = (
  obj: unknown,
): { content: Array<{ type: "text"; text: string }> } => ({
  content: [{ type: "text", text: JSON.stringify(obj) }],
});

/** 외부에서 plugin lifecycle 콜백 주입 — add_schedule 성공 시 cron 등록 trigger. */
type LifecycleHooks = {
  onScheduleAdded?: (row: ScheduleRow) => void;
  onScheduleDeleted?: (id: number) => void;
  /** update_schedule 성공 시 갱신 row 전달 — cron 재등록/해제는 plugin index.ts 가 판단. */
  onScheduleUpdated?: (row: ScheduleRow) => void;
  /**
   * run_schedule — 지금 한 번 실행. 정해진 시각의 실행과 **같은 경로**(runScheduleFiring)를 탄다.
   * `busy` = 그 스케줄이 이미 실행 중 · `ended` = 종료 시각이 지나 실행 입구가 받지 않았다 · `unavailable` = 실행기가 아직 안 떴다.
   */
  onScheduleRunNow?: (row: ScheduleRow) => "started" | "busy" | "ended" | "unavailable";
};

let lifecycle: LifecycleHooks = {};

export const setSchedulerLifecycleHooks = (hooks: LifecycleHooks): void => {
  lifecycle = hooks;
};

/** cron expression 안전 dry-parse + 다음 발화 시각 ISO. */
const validateCronExpr = (
  expr: string,
  timezone: string,
): { ok: true; nextRun: string | null } | { ok: false; error: string } => {
  try {
    const dry = new Cron(expr, { timezone, paused: true });
    const next = dry.nextRun();
    return { ok: true, nextRun: next === null ? null : next.toISOString() };
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    return { ok: false, error: msg };
  }
};

/** 타이머 최소 — **지금부터 1분 이상**(2026-10-20 정태님 «최소 1분 이상이어야지»). 더 짧은 기다림은 작업 안에서 한다. */
export const TIMER_MIN_MS = 60 * 1000;
/** 타이머 최대 — 1년. 그보다 먼 일은 cron 스케줄이다. */
const TIMER_MAX_MS = 365 * 24 * 60 * 60 * 1000;
/** 이 턴의 사람 대화(서버 판정 — 호스트 턴 좌표). 감시와 같은 기준. */
type TurnSession = () => string | null;

const waitRefused = (error: string, detail: string, extra: Record<string, unknown> = {}) => okJson({ ok: false, error, detail, ...extra });
const NOT_THE_CONVERSATION = "사용자와 직접 말하는 대화에서만 쓸 수 있습니다(매니저·전용 세션 제외).";

/** 대기를 걸 수 있나 — 정규화한 경로, 아니면 거절 응답. 거절이면 행을 만들지 않는다. `self` = 이 턴이 직접 도는 사람 대화(매니저 턴이면 null). */
const checkWaitPath = (input: string, self: string | null): { path: string } | { reply: ReturnType<typeof okJson> } => {
  if (self === null) return { reply: waitRefused("no_conversation", NOT_THE_CONVERSATION) };
  const path = resolve(input);
  // Windows 네트워크 경로 — 없는 서버를 볼 때마다 데몬이 멈춘다.
  if (!isAbsolute(input) || path.startsWith("\\\\")) return { reply: waitRefused("invalid_wait_path", "이 컴퓨터의 절대 경로를 주세요(네트워크 경로 제외).") };
  const state = waitPathState(path);
  if (state === "present") return { reply: waitRefused("already_exists", "이미 있는 경로라 새로 끝난 것인지 알 수 없습니다 — 상태를 직접 확인하거나 prompt_options 로 «다 했어요 / 그만하기»를 주세요.") };
  if (state === "unknown") return { reply: waitRefused("cannot_check", "이 경로를 볼 수 없습니다(권한 등) — prompt_options 로 «다 했어요 / 그만하기»를 주세요.") };
  const same = listSchedules({ onlyEnabled: true, triggerType: "once" }).find((r) => r.waitPath === path && r.originThreadKey === self);
  if (same !== undefined) return { reply: waitRefused("already_waiting", `이 대화가 이미 기다리는 경로입니다(#${same.id}).`, { id: same.id }) };
  return { path };
};

const isoOrNull = (ms: number | null): string | null => (ms === null ? null : new Date(ms).toISOString());

/**
 * 발송 채널 검증 — 등록·수정이 같은 함수를 부른다(2026-12-21 P3). 이름을 하드코딩하지 않고 레지스트리에서 뽑는다.
 *  레지스트리가 비면 통과(종전). 거절이면 도구 응답(오류 문장)을 돌려준다.
 */
const rejectUnknownChannel = (channel: string): { content: Array<{ type: "text"; text: string }>; isError: true } | null => {
  const known = listOutboundChannels();
  if (known.length === 0 || known.includes(channel)) return null;
  return {
    content: [
      {
        type: "text" as const,
        text:
          `🔴 발송 채널 "${channel}" 은 지금 등록돼 있지 않습니다 — ` +
          `등록하면 알림이 **아무 데도 안 갑니다**.\n` +
          `사용 가능: ${known.join(", ")}`,
      },
    ],
    isError: true,
  };
};

/** 시각 입력 해석 실패 → 도구 응답. `field` = 인자 이름. */
const timeInputError = (field: "ends_at" | "run_at", input: string, error: "invalid" | "date_only" | "gap" | "ambiguous" | "invalid_timezone") =>
  okJson({
    ok: false,
    error: error === "invalid" ? `invalid_${field}` : `${field}_${error}`,
    detail:
      error === "date_only"
        ? `${field} 에 날짜만 주셨습니다 — 시각까지 주세요(예: 2026-12-19T09:00, 오프셋을 붙이면 그 순간).`
        : error === "gap" || error === "ambiguous"
          ? `${field} ${input} 은 예약 시간대에서 ${error === "gap" ? "존재하지 않는(일광절약 전환으로 건너뛴)" : "두 번 있는(일광절약 전환으로 겹친)"} 시각입니다 — 오프셋을 붙여 주세요(예: -05:00).`
          : error === "invalid_timezone"
            ? `timezone 을 읽지 못해 ${field} 를 해석할 수 없습니다.`
            : `${field} 를 시각으로 읽지 못했습니다(ISO 8601 날짜·시각): ${input}`,
  });

/** `ends_at` 입력 → 절대 시각. 해석 실패·이미 지남이면 그 도구 응답 — 등록·수정이 같이 부른다(«끝 전 실행» 검사는 호출부: 수정은 계획 변경 호출에서만 본다). */
const resolveEndsAt = (input: string, tz: string, now: number): { ms: number } | { reply: ReturnType<typeof okJson> } => {
  const parsed = parseScheduleTime(input, tz, "endOfDay");
  if (!parsed.ok) return { reply: timeInputError("ends_at", input, parsed.error) };
  if (parsed.ms <= now) return { reply: okJson({ ok: false, error: "ends_at_past", detail: `ends_at(${new Date(parsed.ms).toISOString()})이 이미 지났습니다.` }) };
  return { ms: parsed.ms };
};
const noRunBeforeEnd = (endAt: number) =>
  okJson({ ok: false, error: "no_run_before_end", detail: `ends_at(${new Date(endAt).toISOString()}) 전에 실행될 시각이 없습니다 — cron_expr·timezone·ends_at 을 확인하세요.` });

const ENDS_AT_DESCRIBE =
  "cron 전용 — 기간이 정해진 반복의 종료(이 시각부터는 실행하지 않음). 날짜만(YYYY-MM-DD)이면 그날 포함(예약 시간대의 다음 날 00:00), " +
  "오프셋 없는 날짜·시각은 예약 timezone 기준, 오프셋 있는 ISO 시각은 그 순간. 끝난 예약은 지워지지 않고 꺼진 채 남는다(ended:true).";

const addScheduleTool = (turnSession: TurnSession, selfSession: TurnSession) => tool(
  "add_schedule",
  "새 schedule·타이머 등록. trigger_type 'cron' (default — cron 표현식 5/6 필드 또는 @daily/@hourly 매크로) · 'reboot' (데몬 부팅 때마다 발화, cron_expr 무시) · " +
    "**'once' = 한 번 울리는 타이머**(«10분 뒤 확인해 줘», «3시에 알려 줘») — `in_minutes`(1 이상) 또는 `run_at`(ISO 시각, 지금부터 1분 이상 뒤). 울리면 지워진다. " +
    "간격 반복 종류는 없다 — «5분마다 확인하다 끝나면 알려 줘» 는 once 타이머를 걸고, 울린 턴에서 아직이면 다음 once 를 다시 건다. 끝없이 도는 반복은 cron. " +
    "기간이 정해진 반복(«12/18까지 매일» 등)은 cron 에 `ends_at` 을 준다 — 프롬프트에 «~ 후 삭제» 를 적지 않는다. " +
    "★스케줄·타이머는 **이 대화에서 처리된다**(울리면 이 대화에 차례가 들어와 맥락을 알고 판단한다). 사람의 대화가 아닌 자리에서 등록하면 전용 세션에서 돈다. " +
    "timezone (IANA, 기본 Asia/Seoul), prompt (발화 때 사용자 메시지처럼 들어갈 prompt — ★스케줄러가 이 turn 의 *답* 을 dest_channel 로 자동 전달한다. 그러니 사용자가 '이런 알림 보내줘 <문구>' 처럼 고정 문구 통지를 요청하면 prompt 를 정확히 이 틀로 써라: `다음 문구로만 짧게 정확히 답하라: '<문구>'`. 이러면 turn 이 그 문구만 답하고 스케줄러가 전달한다. '<채널>로 보내라' 같은 *능동 발송* 지시로 쓰지 마라 — 그러면 비서가 외부발송 확인 게이트에 걸려 확인 질문을 하거나 매니저로 우회하고, '전송 완료' 같은 완료 보고까지 함께 전달돼 알림이 지저분해진다), dest_channel (telegram/cli/http-bridge 등), dest_target (채널별 — telegram chatId 등).",
  {
    label: z.string().min(1).max(120),
    trigger_type: z.enum(["cron", "reboot", "once"]).optional(),
    cron_expr: z.string().max(120).optional(),
    in_minutes: z.number().int().min(1).max(TIMER_MAX_MS / 60000).optional().describe("once 전용 — 지금부터 몇 분 뒤(1 이상)."),
    run_at: z.string().max(64).optional().describe("once 전용 — 울릴 시각(ISO 8601). 오프셋이 없으면 timezone 기준, 날짜만은 거절. 지금부터 1분 이상 뒤."),
    wait_path: z.string().min(1).max(1024).optional().describe(
      "once 전용 — 사용자가 직접 할 일(설치·내려받기 등)을 부탁하고 **끝난 것을 새 파일·폴더가 생기는 것으로 알 수 있을 때** 그 경로(이 컴퓨터의 절대 경로 — 네트워크 드라이브 제외). «끝나면 말해 주세요» 로 멈추지 않아도 된다: 모델 없이 30초마다 존재만 보고, 생기면 이 대화를 한 번 이어 간다. " +
        "in_minutes/run_at 은 시한 — 그때까지 안 보이면 한 번 안내한다. 끝날 때 마지막에 생기는 경로를 고르고 prompt 엔 이어서 할 일을 적는다. " +
        "로그인·권한 허용·이미 있는 파일의 갱신처럼 이렇게 알 수 없는 일에는 쓰지 말고 prompt_options 만 쓴다(둘을 같이 쓰지 않는다)."),
    ends_at: z.string().max(64).optional().describe(ENDS_AT_DESCRIBE),
    timezone: z.string().min(1).max(64).optional(),
    prompt: z.string().min(1).max(4096),
    dest_channel: z.string().min(1).max(64),
    dest_target: z.string().max(256).optional(),
    report_default: z.enum(["deliver", "omit"]).optional().describe("보고 정책 — 생략 또는 deliver는 기존처럼 결과를 전달합니다. omit는 사용자가 선택한 확인용 실행에서만, 정상 확인 후 새 소식이 없으면 메시지·대체 안내 없이 기록만 남길 수 있게 합니다. 요청한 알람·최종 결과를 임의로 omit로 바꾸지 마세요. 중요한 변화·오류·승인/결정 요청은 report_to_user 또는 prompt_options로 전달합니다. 실행·사용량·이력·타이머 정산은 생략하지 않습니다."),
    keep_runs: z
      .number()
      .int()
      .min(0)
      .max(KEEP_RUNS_MAX)
      .nullable()
      .optional()
      .describe("이력 정책 — 생략·null = 이전 발화 대화를 계속 이어감(기본), 0 = 매번 새로 시작, N = 직전 N회만 이어감. 매일 도는 보고·점검처럼 지난 내용이 필요 없는 스케줄은 0 이 싸고 빠르다(이력이 쌓일수록 매 발화 입력이 커진다)."),
  },
  async (args) => {
    const triggerType = args.trigger_type ?? "cron";
    if (args.report_default === "omit" && args.prompt.startsWith("!say ")) {
      return okJson({ ok: false, error: "verbatim_requires_delivery", detail: "!say는 명시 전송 계약이라 omit와 함께 쓸 수 없습니다." });
    }
    const tz = args.timezone ?? "Asia/Seoul";

    // ★발송 채널을 **등록 시점에** 검증한다 (2026-07-31 전체검토 P1). 종전엔
    //  `z.string().max(64)` 뿐이라 한 글자만 틀려도 영구 무발신이 됐고, 그마저
    //  `ok` 로 기록돼(발송 실패가 성공으로 보고됐다) 자가 점검도 못 잡았다.
    //  이름을 하드코딩하지 않고 **레지스트리에서 뽑아** 비교한다(드리프트 0).
    const badChannel = rejectUnknownChannel(args.dest_channel);
    if (badChannel !== null) return badChannel;
    if (args.ends_at !== undefined && triggerType !== "cron") {
      return okJson({ ok: false, error: "ends_at_not_allowed", detail: "ends_at 은 반복 예약(cron)에만 줄 수 있습니다." });
    }

    let waitPath: string | null = null;
    if (args.wait_path !== undefined) {
      if (triggerType !== "once") return waitRefused("wait_path_not_allowed", "wait_path 는 once 에만 줄 수 있습니다(in_minutes/run_at 이 시한).");
      if (args.report_default === "omit" || args.prompt.startsWith("!say ")) return waitRefused("wait_path_not_allowed", "대기는 이 대화를 이어 가는 실행이라 omit·!say 와 함께 쓸 수 없습니다.");
      const checked = checkWaitPath(args.wait_path, selfSession());
      if ("reply" in checked) return checked.reply;
      waitPath = checked.path;
    }

    let nextRunIso: string | null;
    let cronExpr: string;
    let runAt: number | null = null;
    let endAt: number | null = null;
    const origin = turnSession();
    if (origin !== null && args.keep_runs !== undefined && args.keep_runs !== null) {
      return okJson({ ok: false, error: "keep_runs_with_origin", detail: "이 스케줄은 이 대화에서 처리됩니다 — 대화를 스케줄이 잘라 낼 수 없어 keep_runs 를 줄 수 없습니다(생략하세요)." });
    }

    if (triggerType === "once") {
      // 한 번 타이머 — 시각을 정하고 cron 은 비운다. 최소 1분·최대 1년.
      const now = Date.now();
      if (args.in_minutes !== undefined) runAt = now + args.in_minutes * 60000;
      else if (args.run_at !== undefined) {
        // ★오프셋 없는 시각은 **예약 시간대**로 읽는다(2026-12-21 P2) — 종전 `Date.parse` 는 데몬 호스트 시간, 날짜만은 UTC 자정이었다.
        //  ISO 8601 만 받는다(도구 계약·`ends_at` 과 같은 규칙). `Date.parse` 폴백은 두지 않는다 — 엔진 해석은 2027-02-30 을 3/2 로 넘기고
        //  오프셋 없는 비ISO 형식을 호스트 시간으로 읽어, 어떤 폴백도 위 두 규칙을 다시 우회한다(R1).
        const parsed = parseScheduleTime(args.run_at, tz, "reject");
        if (!parsed.ok) return timeInputError("run_at", args.run_at, parsed.error);
        runAt = parsed.ms;
      } else return okJson({ ok: false, error: "missing_when", detail: "once 는 in_minutes 또는 run_at 이 필요합니다." });
      if (runAt - now < TIMER_MIN_MS) return okJson({ ok: false, error: "too_soon", detail: "타이머는 지금부터 1분 이상 뒤여야 합니다." });
      if (runAt - now > TIMER_MAX_MS) return okJson({ ok: false, error: "too_far", detail: "1년보다 먼 일은 cron 스케줄로 만드세요." });
      cronExpr = "";
      nextRunIso = new Date(runAt).toISOString();
    } else if (triggerType === "reboot") {
      // reboot 트리거는 cron 표현식 의미 0 — 빈 문자열로 박고 dryrun 건너뜀.
      // 사용자가 cron_expr 전달했더라도 무시.
      cronExpr = "";
      nextRunIso = null;
    } else {
      // cron 트리거 — 기존 V1 동작 100% 보존.
      const exprArg = args.cron_expr ?? "";
      if (exprArg.trim().length === 0) {
        return okJson({
          ok: false,
          error: "invalid_cron_expr",
          detail: "cron_expr is required when trigger_type='cron'",
        });
      }
      const validation = validateCronExpr(exprArg, tz);
      if (!validation.ok) {
        return okJson({
          ok: false,
          error: "invalid_cron_expr",
          detail: validation.error,
        });
      }
      cronExpr = exprArg;
      nextRunIso = validation.nextRun;
      if (args.ends_at !== undefined) {
        const now = Date.now();
        const end = resolveEndsAt(args.ends_at, tz, now);
        if ("reply" in end) return end.reply;
        const next = scheduleTiming({ triggerType: "cron", cronExpr, timezone: tz, enabled: true, endAt: end.ms }, now).nextRun;
        if (next === null) return noRunBeforeEnd(end.ms);
        endAt = end.ms;
        nextRunIso = isoOrNull(next);
      }
    }

    const row = addSchedule({
      label: args.label,
      cronExpr,
      timezone: tz,
      prompt: args.prompt,
      destChannel: args.dest_channel,
      destTarget: args.dest_target ?? null,
      triggerType,
      keepRuns: args.keep_runs ?? null,
      runAt,
      originThreadKey: origin,
      reportDefault: args.report_default,
      endAt,
      waitPath,
    });
    console.log(`[scheduler:${row.id}] '${row.label}' 등록 — ${triggerType}${runAt !== null ? ` ${new Date(runAt).toISOString()}` : ""} · 처리: ${origin ?? `전용 세션 scheduler:${row.id}`} · 결과 → ${row.destChannel}:${row.destTarget ?? "-"}`);
    // plugin lifecycle 에 추가 알림 — cron/reboot/once 분기는 plugin index.ts 에서.
    try {
      lifecycle.onScheduleAdded?.(row);
    } catch (e) {
      console.error("scheduler: onScheduleAdded hook threw", e);
    }
    return okJson({
      ok: true,
      id: row.id,
      report_default: row.reportDefault,
      trigger_type: triggerType,
      next_run: nextRunIso,
      runs_in: origin !== null ? "this_conversation" : "own_session",
      ends_at: isoOrNull(row.endAt),
      ended: false,
      ...(waitPath !== null ? { wait_path: waitPath, note: `기다리는 중입니다(next_run 은 시한). 사용자가 먼저 끝났다고 하거나 그만두라고 하면, 이어 가기 전에 update_schedule(id: ${row.id}, wait_done: true) 로 이 대기를 끝내세요.` } : {}),
    });
  },
);

// ★한 건만 읽기 (2026-11-17 뉴돌쇠 관측). 목록이 25,602자까지 커지자 긴 도구 결과의 머리·꼬리 제한에 가운데가 빠져,
//  저장된 한 건의 지시문을 끝내 대조하지 못했다. id 로 그 한 건만 돌려준다(원문 포함 — 모양 종전 그대로).
// ★목록은 요약 행 + 크기 제한 페이지 (2026-11-19 뉴돌쇠, docs/decisions/2026-11-19-tool-output-recovery-design.md §3-2).
//  행마다 지시문 원문을 싣던 목록이 22,735자가 되어 진입 상한(16,000자)에 가운데 행들이 빠졌고, «오늘 다른 게시 예약이 없는지»
//  확인하지 못해 게시가 보류됐다. 목록은 원문 대신 길이·한 줄 미리보기를 싣고, 응답 JSON 이 진입 상한 안에 드는 만큼만 담는다.
//  ★id 오름차순 커서(`after_id`) — id 는 AUTOINCREMENT 라 재사용되지 않는다. 읽는 내내 있고 조건에 맞는 행은 정확히 한 번 나온다.
//  한 건이 결과 상한보다 길면 공통 회수(read_past_tool_result)로 이어 읽는다.
/** 목록 행의 지시문 미리보기 길이(한 줄로 접은 뒤). */
const PROMPT_PREVIEW_CHARS = 80;
/** 목록 행의 마지막 오류 길이. */
const LAST_ERROR_CHARS = 200;
const clip = (s: string, n: number): string => (s.length <= n ? s : `${s.slice(0, n)}…`);

const nextRunOf = (r: ScheduleRow, timing: ReturnType<typeof scheduleTiming>): string | null => {
  if (r.triggerType === "once" && r.runAt !== null) return new Date(r.runAt).toISOString();
  // 꺼진 cron 은 null(종전 표시 정책) — 계산은 표시 세 자리와 같은 `scheduleTiming`(끝 이후면 null).
  if (r.enabled && r.triggerType === "cron") return isoOrNull(timing.nextRun);
  return null;
};

/** 한 건 상세 — 저장값 그대로(원문 포함). `id` 조회의 행 모양(종전 그대로 + `ends_at`·`ended` 가산). */
const fullRow = (r: ScheduleRow, timing = scheduleTiming(r, Date.now())) => ({
  id: r.id,
  label: r.label,
  trigger_type: r.triggerType,
  cron_expr: r.cronExpr,
  timezone: r.timezone,
  prompt: r.prompt,
  dest_channel: r.destChannel,
  dest_target: r.destTarget,
  enabled: r.enabled,
  last_fired_at: r.lastFiredAt,
  last_status: r.lastStatus,
  last_error: r.lastError,
  keep_runs: r.keepRuns,
  report_default: r.reportDefault,
  next_run: nextRunOf(r, timing),
  kind: isTimer(r) ? "timer" : "schedule",
  runs_in: r.originThreadKey ?? `own_session scheduler:${r.id}`,
  ends_at: isoOrNull(timing.endsAt),
  ended: timing.ended,
  // 한도로 실패한 회차를 다시 실행할 시각 — 있을 때만 싣는다.
  ...(r.rerunAt !== null ? { rerun_at: isoOrNull(r.rerunAt) } : {}),
  ...(r.waitPath !== null ? { wait_path: r.waitPath } : {}),
});

/** 목록 행 — 원문 대신 길이와 한 줄 미리보기. 원문은 `id` 상세로. */
const summaryRow = (r: ScheduleRow) => {
  const { prompt, last_error, ...rest } = fullRow(r);
  return {
    ...rest,
    last_error: last_error === null ? null : clip(last_error, LAST_ERROR_CHARS),
    prompt_chars: prompt.length,
    prompt_preview: clip(prompt.replace(/\s+/g, " ").trim(), PROMPT_PREVIEW_CHARS),
  };
};

/**
 * 목록 한 페이지 — `afterId` 보다 큰 id 부터 오름차순, 응답 JSON 이 원문·가린 뒤 모두 `budget` 자 안에 드는 만큼(최소 1행 — 한 행이 넘쳐도 진행한다).
 * `total` = 그 순간 조건에 맞는 전체 수. 더 있으면 `next_after_id`, 끝이면 `complete: true`.
 * 순수 함수 — 검사가 크기·커서를 직접 잰다.
 */
export const scheduleListPage = (
  rows: readonly ScheduleRow[],
  afterId: number,
  budget: number,
): Record<string, unknown> => {
  const sorted = [...rows].sort((a, b) => a.id - b.id);
  const rest = sorted.filter((r) => r.id > afterId);
  const items: ReturnType<typeof summaryRow>[] = [];
  const page = (more: boolean) => ({
    ok: true,
    total: sorted.length,
    after_id: afterId,
    returned: items.length,
    items,
    ...(more
      ? { next_after_id: items[items.length - 1]!.id, note: "더 있습니다 — after_id 에 next_after_id 를 넣어 이어 읽으세요. 지시문 원문은 id 로 한 건씩 봅니다." }
      : { complete: true }),
  });
  for (let i = 0; i < rest.length; i++) {
    items.push(summaryRow(rest[i]!));
    const more = i + 1 < rest.length;
    // ★가린 뒤 길이도 잰다(`fitsToolEntry`) — 진입은 가린 글로 상한을 판정하므로, 원문만 재면 오류·라벨의 토큰이 가려져 늘어난
    //  페이지가 다시 잘린다(2026-11-19 Claude 검토 1-2 · 아스트라 실행 15,779→19,139자).
    if (items.length > 1 && !fitsToolEntry(JSON.stringify(page(more)), budget)) {
      items.pop();
      return page(true);
    }
  }
  return page(false);
};

const listSchedulesTool = tool(
  "list_schedules",
  "등록된 schedule·타이머. id 를 주면 그 한 건 상세(저장된 prompt 원문 포함). id 없이 부르면 **요약 목록 한 페이지** — 행마다 prompt 원문 대신 prompt_chars·prompt_preview, id 오름차순. " +
    "응답에 total(지금 조건에 맞는 전체 수)·returned, 더 있으면 next_after_id(→ 다음 호출의 after_id), 끝이면 complete:true. " +
    "«다른 예약이 없음» 을 확인해야 할 때만 complete:true 까지 이어 읽으세요(읽는 내내 있던 예약은 정확히 한 번 나온다 · 도중에 바뀐 것은 반영 안 될 수 있다 — 페이지 사이 total 이 달라졌으면 다시 읽으세요). 특정 예약만 다루면 id 로 충분합니다. " +
    "only_enabled=true 면 활성만. id 와 only_enabled=true 를 함께 주면 둘 다 만족해야 한다(꺼진 건이면 items 가 빈 배열). 없는 id 면 ok:false, error:'not_found'. " +
    "각 row 에 trigger_type ('cron'|'reboot'|'once') + next_run (ISO 또는 null) + kind ('schedule'|'timer') + runs_in 포함. reboot row 는 next_run=null (다음 daemon.boot 까지 대기 의미). once 타이머는 울리면 목록에서 사라진다. cron 의 ends_at(종료 시각 ISO 또는 null)·ended(끝나서 꺼짐 — 지워지지 않고 남는다)도 싣는다.",
  {
    only_enabled: z.boolean().optional(),
    id: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER).optional().describe("한 건만 볼 때의 schedule id."),
    after_id: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional().describe("목록 이어 읽기 — 직전 응답의 next_after_id. 이 id 보다 큰 것부터."),
  },
  async (args) => {
    if (args.id !== undefined) {
      const row = getSchedule(args.id);
      if (row === undefined) return okJson({ ok: false, error: "not_found", detail: `no schedule id=${args.id}` });
      const rows = args.only_enabled === true && !row.enabled ? [] : [row];
      return okJson({ ok: true, items: rows.map((r) => fullRow(r)) });
    }
    return okJson(scheduleListPage(listSchedules({ onlyEnabled: args.only_enabled === true }), args.after_id ?? 0, TOOL_OUTPUT_ENTRY_CAP));
  },
);

const updateScheduleTool = (turnSession: TurnSession, selfSession: TurnSession) => tool(
  "update_schedule",
  "기존 schedule 수정 (부분 패치 — 준 필드만 바뀜). id 로 대상 지정. move_here=true: 이 스케줄을 **이 대화에서 처리**하도록 옮긴다(«스케줄을 이 대화로 옮겨 줘» — 기준은 이 수정을 부른 대화. 옮기면 keep_runs 는 지워진다). once 타이머의 시각·종류는 바꾸지 않는다(지우고 새로 건다). 바꿀 수 있는 것: label, trigger_type ('cron'|'reboot'), cron_expr, timezone, prompt, dest_channel, dest_target, enabled (true=활성/false=비활성 — 더 이상 필요하지 않은 타이머·스케줄은 delete_schedule 로 삭제하세요. 나중에 다시 사용할 예정이라 잠시 멈출 때만 enabled=false 를 사용하세요. 정상 완료된 일회성 타이머는 자동 삭제됩니다. 삭제 승인 규칙은 그대로 따릅니다), keep_runs (이력 정책, null 로 되돌리면 계속 이어감). cron_expr 이 바뀌거나 trigger_type 이 'cron' 인데 기존 cron_expr 이 비어있으면 유효성 검사 후 next_run 을 재계산해 응답. trigger_type='reboot' 로 전환하면 cron_expr 은 무시·초기화(다음 daemon.boot 발화). trigger_type='cron' 으로 전환하는데 저장된 cron_expr 이 없으면 cron_expr 을 반드시 함께 줘야 함. prompt 를 바꿀 때는 add_schedule 과 동일한 고정문구 규칙(`다음 문구로만 짧게 정확히 답하라: '<문구>'`)을 따른다. ends_at (cron 전용 종료, null = 해제 — 끝난 예약은 같은 호출에서 ends_at 을 미래로 바꾸거나 지워야 켤 수 있다. cron→reboot 전환은 ends_at:null 을 함께). 존재하지 않는 id 면 ok:false, error:'not_found'.",
  {
    id: z.number().int().min(1),
    move_here: z.boolean().optional(),
    wait_done: z.literal(true).optional().describe("이 대화가 건 대기(`wait_path`)를 끝낸다 — 사용자가 먼저 끝났다고 하거나 그만두라고 했을 때, 이어 가기 **전에**. 다른 값과 같이 주지 않는다. already_started 면 이미 시작했거나 끝난 대기다 — 이 대화에 이어 한 기록이 있으면 다시 하지 않는다."),
    label: z.string().min(1).max(120).optional(),
    trigger_type: z.enum(["cron", "reboot"]).optional(),
    cron_expr: z.string().max(120).optional(),
    timezone: z.string().min(1).max(64).optional(),
    prompt: z.string().min(1).max(4096).optional(),
    dest_channel: z.string().min(1).max(64).optional(),
    dest_target: z.string().max(256).optional(),
    enabled: z.boolean().optional(),
    ends_at: z.string().max(64).nullable().optional().describe(`${ENDS_AT_DESCRIBE} null = 종료 해제.`),
    report_default: z.enum(["deliver", "omit"]).optional().describe("보고 정책 — 생략 또는 deliver는 기존처럼 결과를 전달합니다. omit는 사용자가 선택한 확인용 실행에서만, 정상 확인 후 새 소식이 없으면 메시지·대체 안내 없이 기록만 남길 수 있게 합니다. 요청한 알람·최종 결과를 임의로 omit로 바꾸지 마세요. 중요한 변화·오류·승인/결정 요청은 report_to_user 또는 prompt_options로 전달합니다. 실행·사용량·이력·타이머 정산은 생략하지 않습니다."),
    keep_runs: z
      .number()
      .int()
      .min(0)
      .max(KEEP_RUNS_MAX)
      .nullable()
      .optional()
      .describe("이력 정책 — 생략·null = 이전 발화 대화를 계속 이어감(기본), 0 = 매번 새로 시작, N = 직전 N회만 이어감. 매일 도는 보고·점검처럼 지난 내용이 필요 없는 스케줄은 0 이 싸고 빠르다(이력이 쌓일수록 매 발화 입력이 커진다)."),
  },
  async (args) => {
    const existing = getSchedule(args.id);
    if (existing === undefined) {
      return okJson({
        ok: false,
        error: "not_found",
        detail: `no schedule id=${args.id}`,
      });
    }

    if (args.wait_done === true) {
      const self = selfSession();
      if (existing.waitPath === null) return waitRefused("not_a_wait", "대기(wait_path)가 아닙니다 — 예약·타이머를 지우려면 delete_schedule 을 쓰세요.");
      if (self === null || existing.originThreadKey !== self) return waitRefused("not_this_conversation", `이 대화가 건 대기가 아닙니다. ${NOT_THE_CONVERSATION}`);
      if (!endWait(args.id, self)) return waitRefused("already_started", "이미 시작했거나 끝난 대기입니다 — 이 대화에 이어 한 기록이 있으면 같은 일을 다시 하지 말고, 없으면 상태를 확인한 뒤 이어 가세요.");
      lifecycle.onScheduleDeleted?.(args.id);
      return okJson({ ok: true, id: args.id, wait_done: true });
    }
    // 대기는 고치지 않는다 — 지시·보고 방식·대화를 바꿔 «한 번만»·«이 대화에서» 를 피하는 길을 막는다.
    if (existing.waitPath !== null) return waitRefused("wait_fixed", "대기는 고칠 수 없습니다 — wait_done 으로 끝내고 새로 거세요.");

    if ((args.report_default ?? existing.reportDefault) === "omit" && (args.prompt ?? existing.prompt).startsWith("!say ")) {
      return okJson({ ok: false, error: "verbatim_requires_delivery", detail: "!say는 명시 전송 계약이라 omit와 함께 쓸 수 없습니다." });
    }

    // once 타이머는 시각·종류를 안 바꾼다 — 바꿀 일이면 지우고 새로 건다(울리면 지워지는 물건이라 고칠 일이 드물다).
    if (existing.triggerType === "once" && (args.trigger_type !== undefined || args.cron_expr !== undefined)) {
      return okJson({ ok: false, error: "timer_fixed", detail: "타이머의 시각·종류는 바꿀 수 없습니다 — delete_schedule 뒤 add_schedule 로 다시 거세요." });
    }
    // 최종 상태(패치 합성)의 종료 시각 — 저장값은 절대 시각이라 timezone 만 바꿔도 끝 순간은 그대로다.
    const effectiveTrigger = args.trigger_type ?? existing.triggerType;
    const effectiveTz = args.timezone ?? existing.timezone;
    const now = Date.now();
    let effectiveEndAt = existing.endAt;
    if (args.ends_at !== undefined && args.ends_at !== null) {
      const end = resolveEndsAt(args.ends_at, effectiveTz, now);
      if ("reply" in end) return end.reply;
      effectiveEndAt = end.ms;
    } else if (args.ends_at === null) effectiveEndAt = null;
    if (effectiveEndAt !== null && effectiveTrigger !== "cron") {
      return okJson({
        ok: false,
        error: "ends_at_not_allowed",
        detail: effectiveTrigger === "reboot" && existing.triggerType === "cron"
          ? "종료 시각이 있는 예약을 reboot 으로 바꾸려면 같은 호출에 ends_at: null 을 함께 주세요."
          : "ends_at 은 반복 예약(cron)에만 줄 수 있습니다.",
      });
    }
    // 켜기 판단은 한 함수 — 지난 타이머·끝난 반복 예약은 켜지 않는다(같은 호출에서 끝을 미래로 바꾸거나 지우면 켤 수 있다).
    if (args.enabled === true) {
      const block = enableBlock({ triggerType: effectiveTrigger, runAt: existing.runAt, endAt: effectiveEndAt }, now);
      if (block === "timer_past") {
        return okJson({ ok: false, error: "timer_past", detail: "시각이 이미 지난 타이머는 켤 수 없습니다 — delete_schedule 뒤 add_schedule 로 새로 거세요." });
      }
      if (block === "ended") {
        return okJson({ ok: false, error: "ended", detail: "종료 시각이 지난 예약은 켤 수 없습니다 — 같은 호출에서 ends_at 을 미래로 바꾸거나 null 로 지우세요." });
      }
    }
    if (args.dest_channel !== undefined) {
      const badChannel = rejectUnknownChannel(args.dest_channel);
      if (badChannel !== null) return badChannel;
    }
    let origin = existing.originThreadKey;
    if (args.move_here === true) {
      const here = turnSession();
      if (here === null) return okJson({ ok: false, error: "no_conversation", detail: "이 턴은 사람의 대화가 아니라 옮길 대화가 없습니다." });
      origin = here;
    }
    if (origin !== null && args.keep_runs !== undefined && args.keep_runs !== null) {
      return okJson({ ok: false, error: "keep_runs_with_origin", detail: "대화에서 처리되는 스케줄엔 keep_runs 를 줄 수 없습니다." });
    }
    // 유효한 최종 상태 기준으로 cron 검증 — 패치 후 실제 저장될 값을 미리 합성(effectiveTrigger·effectiveTz 는 위에서).

    const patch: Parameters<typeof updateSchedule>[1] = {};
    if (args.report_default !== undefined) patch.reportDefault = args.report_default;
    if (args.label !== undefined) patch.label = args.label;
    if (args.timezone !== undefined) patch.timezone = args.timezone;
    if (args.prompt !== undefined) patch.prompt = args.prompt;
    if (args.dest_channel !== undefined) patch.destChannel = args.dest_channel;
    if (args.dest_target !== undefined) patch.destTarget = args.dest_target;
    if (args.enabled !== undefined) patch.enabled = args.enabled;
    if (args.keep_runs !== undefined) patch.keepRuns = args.keep_runs;
    if (args.trigger_type !== undefined) patch.triggerType = args.trigger_type;
    if (args.move_here === true) { patch.originThreadKey = origin; patch.keepRuns = null; }
    if (args.ends_at !== undefined) patch.endAt = effectiveEndAt;

    let nextRunIso: string | null;
    if (effectiveTrigger === "once") {
      nextRunIso = existing.runAt !== null ? new Date(existing.runAt).toISOString() : null;
    } else if (effectiveTrigger === "reboot") {
      // reboot 전환 시 cron_expr 은 의미 0 — 초기화 (add_schedule 와 동형).
      // 사용자가 cron_expr 을 함께 줬더라도 무시.
      if (args.trigger_type === "reboot") {
        patch.cronExpr = "";
      }
      nextRunIso = null;
    } else {
      // 최종 cron 표현식 = 패치값 우선, 없으면 기존값.
      const effectiveExpr = args.cron_expr ?? existing.cronExpr;
      if (effectiveExpr.trim().length === 0) {
        return okJson({
          ok: false,
          error: "invalid_cron_expr",
          detail: "cron_expr is required when trigger_type='cron'",
        });
      }
      const validation = validateCronExpr(effectiveExpr, effectiveTz);
      if (!validation.ok) {
        return okJson({
          ok: false,
          error: "invalid_cron_expr",
          detail: validation.error,
        });
      }
      if (args.cron_expr !== undefined) patch.cronExpr = args.cron_expr;
      // 끝 있는 행의 다음 실행은 `scheduleTiming`(끝 이후면 null). 끄는 호출에도 계산한다(종전 표시 정책).
      const timing = scheduleTiming({ triggerType: "cron", cronExpr: effectiveExpr, timezone: effectiveTz, enabled: true, endAt: effectiveEndAt }, now);
      nextRunIso = effectiveEndAt === null ? validation.nextRun : isoOrNull(timing.nextRun);
      // «끝 전에 실행이 한 번 이상 있는가» 는 **실행 계획을 바꾸는 호출**에서만 본다 — 지시·라벨·목적지·끄기는 마지막 실행 뒤·끝난 행에도 허용(설계 §4.1).
      const plansChange = args.ends_at !== undefined || args.cron_expr !== undefined || args.timezone !== undefined || args.trigger_type !== undefined;
      if (plansChange && effectiveEndAt !== null && timing.nextRun === null) {
        return noRunBeforeEnd(effectiveEndAt);
      }
    }

    // `move_here` — 한도 자동 재개 타이머면 그 재개 상태도 같은 트랜잭션으로 이 대화로(코어가 판정 · 일반 스케줄은 행만). 이 대화에 살아 있는
    //  재개 타이머가 따로 있으면 옮기지 않는다(한 대화에 재개 타이머 하나 — 합치면 사용자가 아는 타이머 하나가 말없이 사라진다).
    let updated: ReturnType<typeof updateSchedule>;
    if (args.move_here === true && origin !== null) {
      const r = moveLimitResumeWith(args.id, origin, () => updateSchedule(args.id, patch));
      if ("conflict" in r) {
        return okJson({
          ok: false,
          error: "limit_resume_conflict",
          detail: `이 대화에는 이미 한도 자동 재개 타이머 #${r.conflict} 가 있어 옮기지 않았습니다(한 대화에 재개 타이머는 하나). 두 재개는 각자 자리에서 그대로 돕니다.`,
        });
      }
      updated = r.moved;
    } else updated = updateSchedule(args.id, patch);
    if (updated === undefined) {
      return okJson({ ok: false, error: "not_found" });
    }
    // plugin lifecycle 에 갱신 알림 — cron 재등록/해제는 index.ts 에서 판단.
    try {
      lifecycle.onScheduleUpdated?.(updated);
    } catch (e) {
      console.error("scheduler: onScheduleUpdated hook threw", e);
    }
    return okJson({
      ok: true,
      id: updated.id,
      report_default: updated.reportDefault,
      trigger_type: updated.triggerType,
      enabled: updated.enabled,
      next_run: nextRunIso,
      ends_at: isoOrNull(updated.endAt),
      ended: scheduleTiming(updated, Date.now()).ended,
    });
  },
);

const deleteScheduleTool = tool(
  "delete_schedule",
  "schedule 영구 삭제. 기존 id(단건) 또는 ids(1~100개 양의 안전 정수 배열) 중 정확히 하나를 줍니다. " +
    "중복은 첫 등장 순서로 한 번만 처리하고, 없는 ID는 멱등(deleted:false)입니다. " +
    "삭제할 대상 목록을 먼저 보여주고 묶음에 대한 사용자 승인을 받은 뒤 실행하세요(기존 명시 승인은 다시 묻지 않습니다). " +
    "복수 응답은 건별 ok/deleted/error를 보존합니다. 부분 성공은 되돌리지 않으며, 오류 항목에 deleted가 없으면 삭제·연관 정리 상태 미확정이므로 재시도 전 목록·실행 상태를 확인하세요.",
  {
    id: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER).optional().describe("단건 ID. ids와 함께 줄 수 없습니다."),
    ids: z.array(z.number().int().min(1).max(Number.MAX_SAFE_INTEGER)).min(1).max(100).optional().describe("복수 ID. 최대 100개(중복 포함), id와 함께 줄 수 없습니다."),
  },
  async (args) => {
    // SDK가 배열 전체의 값/상한을 검사한 뒤, 모호한 선택을 부작용 전에 거절한다.
    if ((args.id === undefined) === (args.ids === undefined)) {
      return okJson({ ok: false, error: "invalid_arguments", detail: "id 또는 ids 중 정확히 하나를 주세요." });
    }
    if (args.ids !== undefined) {
      const results: Array<{ id: number; ok: boolean; deleted?: boolean; error?: string }> = [];
      for (const id of new Set(args.ids)) {
        let deleted: boolean | undefined;
        try {
          const existed = getSchedule(id) !== undefined;
          // 원 store가 발화 기록도 정리한다. throw 시 삭제 여부를 false로 추정하지 않는다.
          deleted = deleteSchedule(id);
          if (existed) lifecycle.onScheduleDeleted?.(id);
          results.push({ id, ok: true, deleted });
        } catch (e) {
          results.push({ id, ok: false, ...(deleted !== undefined ? { deleted } : {}), error: e instanceof Error ? e.message : String(e) });
        }
      }
      return okJson({ ok: results.every((r) => r.ok), deleted: results.filter((r) => r.deleted === true).length, results });
    }
    // 단건 응답과 hook의 기존 log-and-return 계약은 그대로 둔다.
    const id = args.id!;
    const existed = getSchedule(id) !== undefined;
    const deleted = deleteSchedule(id);
    if (existed) {
      try {
        lifecycle.onScheduleDeleted?.(id);
      } catch (e) {
        console.error("scheduler: onScheduleDeleted hook threw", e);
      }
    }
    return okJson({ ok: true, deleted });
  },
);

// ★지금 실행 (2026-10-02 정태님: *"스케쥴을 즉시 실행은 안되나?"*). 고친 스케줄 동작을 다음 정해진 시각(내일 아침)까지
//  기다려야만 확인할 수 있었다. 별도 실행 경로를 만들지 않는다 — cron 과 같은 runScheduleFiring 이라 이력 정책·겹침
//  방지·결과 목적지가 그대로다(그래서 «내일 실제로 어떻게 도는지» 를 지금 그대로 본다).
const runScheduleTool = tool(
  "run_schedule",
  "등록된 schedule 을 **지금 한 번** 실행합니다(정해진 시각과 같은 실행 — 결과는 그 스케줄의 목적지로 갑니다, 다음 정기 실행은 그대로). " +
    "스케줄을 고친 뒤 바로 확인하거나 사용자가 «지금 돌려줘» 할 때 씁니다. 실행은 이 대화와 따로 돌고, 이미 실행 중이면 겹쳐 돌리지 않습니다.",
  { id: z.number().int().min(1) },
  async (args) => {
    const row = getSchedule(args.id);
    if (row === undefined) return okJson({ ok: false, error: "not_found" });
    if (row.waitPath !== null) return waitRefused("wait_fixed", "대기는 지금 실행할 수 없습니다 — 경로가 생기거나 시한이 되면 이어 갑니다.");
    // ★꺼진 스케줄은 실행기가 줄에서 «꺼짐» 으로 조용히 건너뛴다 — «시작했다» 고 답하면 거짓이다(재검토 10-20 R2: 실패로 꺼 둔 타이머를 «다시 돌려 줘» 하면 그랬다).
    if (!row.enabled) {
      return okJson({
        ok: false,
        error: "disabled",
        note: row.triggerType === "once"
          ? "꺼진 타이머입니다(실패했거나 사용자가 껐다) — 다시 하려면 delete_schedule 뒤 add_schedule 로 새로 거세요."
          : "꺼진 스케줄입니다 — update_schedule 로 켠 뒤 다시 부르세요.",
      });
    }
    let outcome: "started" | "busy" | "ended" | "unavailable" = "unavailable";
    try {
      outcome = lifecycle.onScheduleRunNow?.(row) ?? "unavailable";
    } catch (e) {
      console.error("scheduler: onScheduleRunNow hook threw", e);
      return okJson({ ok: false, error: e instanceof Error ? e.message : String(e) });
    }
    if (outcome === "ended") return okJson({ ok: false, error: "ended", note: "종료 시각이 지났습니다 — update_schedule 로 ends_at 을 바꾸거나 지운 뒤 다시 부르세요." });
    if (outcome === "busy") return okJson({ ok: false, error: "already_running", note: "이 스케줄이 지금 실행 중입니다 — 끝난 뒤 다시 부르세요." });
    if (outcome === "unavailable") return okJson({ ok: false, error: "runner_unavailable" });
    return okJson({
      ok: true,
      started: true,
      label: row.label,
      dest: { channel: row.destChannel, target: row.destTarget },
      note: "실행을 시작했습니다 — 결과는 이 대화가 아니라 그 스케줄의 목적지로 갑니다.",
    });
  },
);

/**
 * SDK in-process MCP server **팩토리** — 부를 때마다 새 인스턴스.
 *
 * ★모듈 상수(프로세스 싱글턴)였다가 팩토리로 바뀌었다 (2026-08-10). MCP `Protocol` 은
 *  인스턴스당 transport 를 **하나만** 허용하는데, 어댑터는 턴마다 자기 transport 에
 *  연결한다. 싱글턴이면 두 세션의 턴이 겹치는 순간 뒤 턴이
 *  `Already connected to a transport` 로 죽었다(codex) 또는 이 플러그인의 도구만
 *  조용히 사라졌다(claude — SDK 가 그 실패를 삼키고 로그만 남긴다).
 *  도구 정의는 상태 없는 서술자라 매 턴 새로 만들어도 싸다(핸들러가 store 를 부른다).
 */
export const createSchedulerMcpServer = (host?: PluginHost): McpSdkServerConfigWithInstance => {
  // ★호스트의 턴 좌표로 «만든 대화» 를 적는다(감시와 같은 기준 — 모델 인자 아님).
  const turnSession: TurnSession = () => host?.turnSession() ?? null;
  // 대기는 사용자와 직접 말하는 턴만 — 매니저 턴의 `turnSession()` 은 소유 대화로 바뀌어 나온다(`host.ts`).
  const selfSession: TurnSession = () => { const s = turnSession(); return s !== null && host?.turn?.threadKey === s ? s : null; };
  return createSdkMcpServer({
    name: "scheduler",
    version: "0.1.0",
    // 드물게 쓰는 «지금 실행» 은 접는다(이름은 목록에 남고 쓸 때 스키마를 연다 — tool-load-policy).
    tools: onDemand(
      [addScheduleTool(turnSession, selfSession), listSchedulesTool, updateScheduleTool(turnSession, selfSession), deleteScheduleTool, runScheduleTool],
      ["run_schedule"],
    ),
  });
};
