import { getDb } from "./sessions.js";
import { SCHEDULE_RUN_LOG, deleteTriggerRuns, recordTriggerRun, triggerRunTimes } from "./trigger-runs.js";

/**
 * `cron`·`reboot` = 끝없는 반복(인벤토리에 남는 **스케줄**). `once` = 한 번 울리는 **타이머**(2026-10-20) — `runAt` 에 울리고 지워진다,
 *  건 대화의 백그라운드 패널에만 보인다. 간격 반복은 없다(반복 확인은 비서가 한 번 타이머를 다시 건다 — 설계 2026-10-20-schedule-timers-design §0).
 */
export type TriggerType = "cron" | "reboot" | "once";

/** 타이머(끝이 있는 것)인가 — 보이는 곳·지우는 시점을 이 한 줄로 가른다. */
export const isTimer = (r: { triggerType: TriggerType }): boolean => r.triggerType === "once";

export interface ScheduleRow {
  id: number;
  label: string;
  cronExpr: string;
  timezone: string;
  prompt: string;
  destChannel: string;
  destTarget: string | null;
  enabled: boolean;
  createdAt: number;
  updatedAt: number;
  lastFiredAt: number | null;
  lastStatus: "ok" | "error" | null;
  lastError: string | null;
  triggerType: TriggerType;
  /** 이력 정책 — null = 계속(기본), 0 = 매번 새로 시작, N = 직전 N회만 유지. */
  keepRuns: number | null;
  /** `once` 가 울릴 시각(ms). 다른 종류는 null. */
  runAt: number | null;
  /** 처리되는 대화 — 만든 사람의 대화(서버가 적음). null = 전용 세션 `scheduler:<id>`(이 칸 전의 스케줄·사람 없는 자리에서 만든 것). */
  originThreadKey: string | null;
  /** 명시 선택 확인용 실행만 omit. 기존·미인식 값은 deliver. */
  reportDefault: "deliver" | "omit";
  /** 반복 예약(cron)의 종료 시각(ms, 배타 경계 — 이 시각부터 받아들이는 실행은 없다). null = 끝 없음(기존 행 전부). 판정은 `isPastEnd`(core/schedule-timing). */
  endAt: number | null;
  /**
   * 한도로 실패한 **전용 세션** 회차를 다시 실행할 시각(ms). null = 없음(2026-12-26, 설계 docs/decisions/2026-12-26-schedule-limit-rerun-design.md).
   *  실행기가 실패와 함께 적고, 그 스케줄의 다음 실행이 시작되면 비운다. 시각·종류·처리 자리가 바뀌거나 꺼지면 `updateSchedule` 이 비운다(한 번 타이머의 시간대·처리 자리는 예외).
   */
  rerunAt: number | null;
  /**
   * 사용자가 할 일의 대기 — 이 경로가 생기면 시한(`runAt`) 전에 울린다(`once` 만). null = 보통 타이머·예약(2026-12-26, 설계 2026-12-26-user-step-wait-design).
   *  상태는 기존 칸으로 갈린다: 기다림 = 켜짐 · 시작함(결과 모름) = `waitStarted` · 끝남 = 꺼짐 + `lastStatus`. 한 번 시작하면 다시 돌지 않는다.
   */
  waitPath: string | null;
}

/** 대기가 이어가기를 시작했고 결과를 아직 모른다 — 도는 중이거나, 도는 중에 데몬이 죽었다. */
export const waitStarted = (r: ScheduleRow): boolean => r.waitPath !== null && !r.enabled && r.lastFiredAt !== null && r.lastStatus === null;

interface DbScheduleRow {
  id: number;
  label: string;
  cron_expr: string;
  timezone: string;
  prompt: string;
  dest_channel: string;
  dest_target: string | null;
  enabled: number;
  created_at: number;
  updated_at: number;
  last_fired_at: number | null;
  last_status: string | null;
  last_error: string | null;
  trigger_type: string;
  keep_runs: number | null;
  run_at: number | null;
  origin_thread_key: string | null;
  report_default: string;
  end_at: number | null;
  rerun_at: number | null;
  wait_path: string | null;
}

const SELECT_COLS = `id, label, cron_expr, timezone, prompt,
       dest_channel, dest_target, enabled,
       created_at, updated_at,
       last_fired_at, last_status, last_error,
       trigger_type, keep_runs, run_at, origin_thread_key, report_default, end_at, rerun_at, wait_path`;

const toRow = (r: DbScheduleRow): ScheduleRow => ({
  reportDefault: r.report_default === "omit" ? "omit" : "deliver",
  id: r.id,
  label: r.label,
  cronExpr: r.cron_expr,
  timezone: r.timezone,
  prompt: r.prompt,
  destChannel: r.dest_channel,
  destTarget: r.dest_target,
  enabled: r.enabled !== 0,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
  lastFiredAt: r.last_fired_at,
  lastStatus:
    r.last_status === "ok" || r.last_status === "error" ? r.last_status : null,
  lastError: r.last_error,
  triggerType: r.trigger_type === "reboot" ? "reboot" : r.trigger_type === "once" ? "once" : "cron",
  keepRuns: typeof r.keep_runs === "number" && r.keep_runs >= 0 ? r.keep_runs : null,
  runAt: typeof r.run_at === "number" ? r.run_at : null,
  originThreadKey: typeof r.origin_thread_key === "string" && r.origin_thread_key !== "" ? r.origin_thread_key : null,
  endAt: typeof r.end_at === "number" ? r.end_at : null,
  rerunAt: typeof r.rerun_at === "number" ? r.rerun_at : null,
  waitPath: r.wait_path ?? null,
});

export const addSchedule = (input: {
  label: string;
  cronExpr: string;
  timezone?: string;
  prompt: string;
  destChannel: string;
  destTarget?: string | null;
  triggerType?: TriggerType;
  keepRuns?: number | null;
  runAt?: number | null;
  originThreadKey?: string | null;
  reportDefault?: "deliver" | "omit";
  endAt?: number | null;
  waitPath?: string | null;
}): ScheduleRow => {
  const handle = getDb();
  const now = Date.now();
  const timezone = input.timezone ?? "Asia/Seoul";
  const destTarget = input.destTarget ?? null;
  const triggerType = input.triggerType ?? "cron";
  const result = handle
    .prepare(
      `INSERT INTO schedules
       (label, cron_expr, timezone, prompt, dest_channel, dest_target,
        enabled, created_at, updated_at,
        last_fired_at, last_status, last_error, trigger_type, keep_runs, run_at, origin_thread_key, report_default, end_at, wait_path)
       VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, NULL, NULL, NULL, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      input.label,
      input.cronExpr,
      timezone,
      input.prompt,
      input.destChannel,
      destTarget,
      now,
      now,
      triggerType,
      input.keepRuns ?? null,
      input.runAt ?? null,
      input.originThreadKey ?? null,
      input.reportDefault === "omit" ? "omit" : "deliver",
      input.endAt ?? null,
      input.waitPath ?? null,
    );
  const id = Number(result.lastInsertRowid);
  const created = getSchedule(id);
  if (created === undefined) {
    throw new Error(`addSchedule: failed to read back inserted row id=${id}`);
  }
  return created;
};

export const listSchedules = (opts?: {
  onlyEnabled?: boolean;
  triggerType?: TriggerType;
}): ScheduleRow[] => {
  const handle = getDb();
  const wheres: string[] = [];
  const params: (string | number)[] = [];
  if (opts?.onlyEnabled === true) {
    wheres.push("enabled = 1");
  }
  if (opts?.triggerType !== undefined) {
    wheres.push("trigger_type = ?");
    params.push(opts.triggerType);
  }
  const whereSql = wheres.length > 0 ? ` WHERE ${wheres.join(" AND ")}` : "";
  const sql = `SELECT ${SELECT_COLS} FROM schedules${whereSql} ORDER BY id ASC`;
  const rows = handle.prepare(sql).all(...params) as DbScheduleRow[];
  return rows.map(toRow);
};

export const getSchedule = (id: number): ScheduleRow | undefined => {
  const handle = getDb();
  const row = handle
    .prepare(`SELECT ${SELECT_COLS} FROM schedules WHERE id = ?`)
    .get(id) as DbScheduleRow | undefined;
  if (row === undefined) return undefined;
  return toRow(row);
};

export const updateSchedule = (
  id: number,
  patch: Partial<{
    enabled: boolean;
    cronExpr: string;
    timezone: string;
    prompt: string;
    destChannel: string;
    destTarget: string | null;
    label: string;
    triggerType: TriggerType;
    keepRuns: number | null;
    runAt: number | null;
    originThreadKey: string | null;
    reportDefault: "deliver" | "omit";
    endAt: number | null;
    rerunAt: number | null;
  }>,
): ScheduleRow | undefined => {
  const existing = getSchedule(id);
  if (existing === undefined) return undefined;

  const sets: string[] = [];
  const vals: (string | number | null)[] = [];
  if (patch.label !== undefined) {
    sets.push("label = ?");
    vals.push(patch.label);
  }
  if (patch.cronExpr !== undefined) {
    sets.push("cron_expr = ?");
    vals.push(patch.cronExpr);
  }
  if (patch.timezone !== undefined) {
    sets.push("timezone = ?");
    vals.push(patch.timezone);
  }
  if (patch.prompt !== undefined) {
    sets.push("prompt = ?");
    vals.push(patch.prompt);
  }
  if (patch.destChannel !== undefined) {
    sets.push("dest_channel = ?");
    vals.push(patch.destChannel);
  }
  if (patch.destTarget !== undefined) {
    sets.push("dest_target = ?");
    vals.push(patch.destTarget);
  }
  if (patch.enabled !== undefined) {
    sets.push("enabled = ?");
    vals.push(patch.enabled ? 1 : 0);
  }
  if (patch.triggerType !== undefined) {
    sets.push("trigger_type = ?");
    vals.push(patch.triggerType);
  }
  if (patch.keepRuns !== undefined) {
    sets.push("keep_runs = ?");
    vals.push(patch.keepRuns);
  }
  if (patch.runAt !== undefined) {
    sets.push("run_at = ?");
    vals.push(patch.runAt);
  }
  if (patch.originThreadKey !== undefined) {
    sets.push("origin_thread_key = ?");
    vals.push(patch.originThreadKey);
  }
  if (patch.reportDefault !== undefined) {
    sets.push("report_default = ?");
    vals.push(patch.reportDefault === "omit" ? "omit" : "deliver");
  }
  if (patch.endAt !== undefined) {
    sets.push("end_at = ?");
    vals.push(patch.endAt);
  }
  // 다시 실행 취소는 여기 한 곳 — 도구·슬래시·대시보드가 모두 이 함수를 지난다. 값이 **실제로 달라졌을 때만**(같은 값을 다시 준 수정은 취소가 아니다).
  //  한 번 타이머의 시간대·처리 자리는 취소가 아니다 — 울릴 시각이 절대 시각이고, 그 한 번이 곧 타이머라 옮긴 자리에서 그대로 울린다.
  const cancelsRerun =
    patch.enabled === false ||
    (isTimer(existing) ? (["triggerType", "runAt"] as const) : (["cronExpr", "timezone", "triggerType", "originThreadKey"] as const)).some((k) => patch[k] !== undefined && patch[k] !== existing[k]);
  if (patch.rerunAt !== undefined || (cancelsRerun && existing.rerunAt !== null)) {
    sets.push("rerun_at = ?");
    vals.push(patch.rerunAt ?? null);
  }
  if (sets.length === 0) return existing;

  sets.push("updated_at = ?");
  vals.push(Date.now());
  vals.push(id);

  const handle = getDb();
  handle
    .prepare(`UPDATE schedules SET ${sets.join(", ")} WHERE id = ?`)
    .run(...vals);
  return getSchedule(id);
};

/**
 * 실행 결과를 적는다. `rerunAt` = 다시 실행할 시각(숫자 — 한 번 타이머는 울릴 시각도 같이 옮긴다)·비우기(null)·**그대로 둠**(없음 —
 *  5분 뒤 전달 재전송의 기록이 그사이 걸린 다시 실행을 지우지 않게). `disable` = 같이 끈다(한 번 타이머의 회차가 끝났다).
 *  모두 결과와 한 문장으로 쓴다: 사이에 죽거나 DB 가 실패해 한쪽만 남지 않는다.
 */
export const recordFiring = (
  id: number,
  result: { ok: boolean; error?: string; rerunAt?: number | null; disable?: true },
): void => {
  const handle = getDb();
  const now = Date.now();
  const at = result.rerunAt;
  const extra = (result.disable === true ? ", enabled = 0" : "") + (at === undefined ? "" : at === null ? ", rerun_at = NULL" : ", rerun_at = ?, run_at = CASE WHEN trigger_type = 'once' THEN ? ELSE run_at END");
  const extraVals = typeof at === "number" ? [at, at] : [];
  if (result.ok) {
    handle
      .prepare(
        `UPDATE schedules
         SET last_fired_at = ?, last_status = 'ok', last_error = NULL${extra}
         WHERE id = ?`,
      )
      .run(now, ...extraVals, id);
  } else {
    handle
      .prepare(
        `UPDATE schedules
         SET last_fired_at = ?, last_status = 'error', last_error = ?${extra}
         WHERE id = ?`,
      )
      .run(now, result.error ?? "unknown", ...extraVals, id);
  }
};

/**
 * 대기의 이어가기를 **시작했다고 적는다** — 모델을 부르기 직전 한 번. 한 문장으로 끄고 시작 시각을 남겨, 도중에 죽어도 다시 돌지 않는다.
 *  ★못 적으면 던진다 — 조용히 돌아가면 두 번 이어갈 수 있다. `updated_at` 은 두지 않는다(사용자가 고친 것이 아니다).
 */
export const startWait = (id: number): void => {
  const { changes } = getDb()
    .prepare(`UPDATE schedules SET enabled = 0, last_fired_at = ? WHERE id = ? AND wait_path IS NOT NULL AND enabled = 1 AND last_fired_at IS NULL`)
    .run(Date.now(), id);
  if (changes !== 1) throw new Error(`대기 #${id} 의 시작을 적지 못했습니다 — 이어가지 않습니다`);
};

/** 사용자가 직접 끝을 알린 대기를 끝낸다 — 그 대화가 건, 아직 시작하지 않은 대기 한 건만. 못 끝냈으면 false. */
export const endWait = (id: number, originThreadKey: string): boolean =>
  getDb().prepare(`DELETE FROM schedules WHERE id = ? AND origin_thread_key = ? AND wait_path IS NOT NULL AND last_fired_at IS NULL`).run(id, originThreadKey).changes === 1;

export const deleteSchedule = (id: number): boolean => {
  const handle = getDb();
  const result = handle.prepare(`DELETE FROM schedules WHERE id = ?`).run(id);
  deleteTriggerRuns(SCHEDULE_RUN_LOG, id); // 그 스케줄의 발화 기록도 같이 간다
  return result.changes > 0;
};


/**
 * 종료 시각이 지난 반복 예약을 **끈다**(지우지 않는다 — 발화 기록·`last_*` 보존, 설계 §4.2-3 · D1). 바뀐 id 를 돌려준다.
 *  조건이 한 문장 안에 있어(better-sqlite3 동기) 끝을 늘리거나 지운 행·종류를 바꾼 행은 바뀌지 않는다. id 단위라 남의 예약은 건드릴 수 없다.
 *  `rerun_at` 은 그대로 둔다 — 스케줄러가 «종료 시각이 지나 다시 실행하지 않음» 을 알린 뒤 비운다.
 *  `busyIds` = 실행 중 ∪ 전달 재전송 대기 — 이미 받아들인 실행·마지막 결과 복구를 사용자 «끄기» 처럼 취소하지 않게 뺀다.
 */
export const expireSchedules = (now: number, busyIds: readonly number[]): number[] => {
  const busy = busyIds.filter((id) => Number.isSafeInteger(id));
  const notBusy = busy.length > 0 ? ` AND id NOT IN (${busy.map(() => "?").join(", ")})` : "";
  const rows = getDb()
    .prepare(
      `UPDATE schedules SET enabled = 0, updated_at = ?
       WHERE enabled = 1 AND trigger_type = 'cron' AND end_at IS NOT NULL AND end_at <= ?${notBusy}
       RETURNING id`,
    )
    .all(now, now, ...busy) as Array<{ id: number }>;
  return rows.map((r) => r.id);
};

export { KEEP_RUNS_MAX } from "./trigger-runs.js";

/** 스케줄러가 살아 있던 마지막 시각 — 없으면 null(처음 켠 설치·업데이트 직후: 보충하지 않는다). */
export const schedulerLastAlive = (): number | null =>
  (getDb().prepare(`SELECT ts FROM scheduler_alive WHERE id = 1`).get() as { ts: number } | undefined)?.ts ?? null;

/** 살아 있음을 적는다 — 스케줄러가 주기적으로·멈출 때 부른다. */
export const markSchedulerAlive = (ts: number): void => {
  getDb().prepare(`INSERT INTO scheduler_alive (id, ts) VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET ts = excluded.ts`).run(ts);
};

/** 발화 기록 한 줄 — 판정·바운드는 `trigger-runs.ts` 한 곳(감시와 같은 규칙). `ts` = 발화 시작 시각. */
export const recordScheduleRun = (scheduleId: number, ts: number): void => recordTriggerRun(SCHEDULE_RUN_LOG, scheduleId, ts);

/** 발화 시각 최신순(최대 `limit` 개). */
export const scheduleRunTimes = (scheduleId: number, limit: number): number[] => triggerRunTimes(SCHEDULE_RUN_LOG, scheduleId, limit);
