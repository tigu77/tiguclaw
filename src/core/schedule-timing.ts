/**
 * 예약의 «언제» 를 한 곳에서 판정한다 (2026-12-21, 설계 docs/decisions/2026-12-20-schedule-review-next-release.md §4).
 *
 *  - `isPastEnd(row, t)` — 반복 예약(cron)의 종료 시각이 `t` 이하인가(켜짐 여부 무관). 실행 입구·켜기 판단·표시가 모두 이 술어를 부른다.
 *  - `scheduleTiming(row, now)` — 다음 실행·종료 시각·«끝나서 꺼짐». 목록·패널·인벤토리·`/schedule list`·등록/수정 응답이 같은 값을 쓴다.
 *    ★`enabled` 는 보지 않는다 — 꺼진 행에 다음 실행을 보일지는 호출부의 기존 표시 정책이다.
 *  - `parseScheduleTime(input, tz, dateOnly)` — 도구 입력 시각 → 절대 시각. 오프셋 없는 입력은 **예약 시간대의 벽시계**(DST 공백·중복은 거절).
 *
 * ★끝 판정에 `croner` 의 `stopAt` 을 쓰지 않는다 — 초 단위 비교로 ms 경계가 어긋나고, DST 중복 시각에서 끝 전의 정상 실행을 버린다(설계 §4.5).
 *  여기선 우리 쪽 절대 시각 비교 한 줄(`endAt <= t`)이 정본이다.
 * 코어 자리인 이유: http-bridge·슬래시 명령·스케줄러가 모두 import 한다(http-bridge 는 scheduler 플러그인을 import 하지 않는다).
 */
import { Cron } from "croner";

type TimingRow = {
  triggerType: "cron" | "reboot" | "once";
  cronExpr: string;
  timezone: string;
  enabled: boolean;
  /** 없음(undefined)은 끝 없음과 같다. */
  endAt?: number | null;
};

/** 종료 시각이 지난 반복 예약인가 — 배타 경계: `endAt` 부터 받아들이는 실행은 없다. */
export const isPastEnd = (row: { triggerType: string; endAt?: number | null }, t: number): boolean =>
  row.triggerType === "cron" && typeof row.endAt === "number" && row.endAt <= t;

/**
 * 켤 수 있나 — 켜는 길 셋(`update_schedule enabled=true`·`/schedule enable`·외부용 `startSchedule`)이 모두 이 함수 하나를 부른다.
 *  `row` = 그 호출이 끝난 뒤의 행(수정은 패치를 합성한 값 — 같은 호출에서 `ends_at` 을 미래로 바꾸거나 지우면 켤 수 있다).
 *  지난 타이머·끝난 반복 예약·이미 시작한 대기(두 번 이어가지 않는다)는 켜지 않는다. ★내부 다시 걸기(`scheduler.toggle` → `armRow` — 실행 중 바뀐 타이머·한도 재개)에는 넣지 않는다.
 */
export const enableBlock = (row: { triggerType: string; runAt: number | null; endAt?: number | null; waitPath?: string | null; lastFiredAt?: number | null }, now: number): "timer_past" | "ended" | "wait_started" | null => {
  if (typeof row.waitPath === "string" && typeof row.lastFiredAt === "number") return "wait_started";
  if (row.triggerType === "once" && (row.runAt ?? 0) <= now) return "timer_past";
  if (isPastEnd(row, now)) return "ended";
  return null;
};

/** 후보 탐색 상한 — 초 단위 식의 1시간(3,600 슬롯)을 덮는다(설계 §4.4). */
const MAX_PROBES = 4000;

/**
 * 다음 실행·종료 시각·«끝나서 꺼짐». 다음 실행은 cron 만 계산한다(타이머·reboot 은 null — 호출부가 종전대로 다룬다).
 *  - `now < t`(끝이 있으면 `< endAt`)를 만족하는 첫 후보. `croner` 가 DST 반복 구간에서 지난 시각을 돌려줄 수 있어 `now` 이하 후보는 건너뛴다(끝 없는 cron 도 — 2026-12-26: 그대로 두면 지난 시각이 «다음 정기 실행» 이 되어 한도 뒤 다시 실행을 버렸다).
 *  - 식·시간대가 잘못됐으면 null(미정을 추정하지 않는다 — 던지지 않는다).
 */
export const scheduleTiming = (row: TimingRow, now: number): { nextRun: number | null; endsAt: number | null; ended: boolean } => {
  const endsAt = row.triggerType === "cron" && typeof row.endAt === "number" ? row.endAt : null;
  const ended = !row.enabled && isPastEnd(row, now);
  if (row.triggerType !== "cron") return { nextRun: null, endsAt, ended };
  let cron: Cron;
  try {
    cron = new Cron(row.cronExpr, { timezone: row.timezone, paused: true });
  } catch {
    return { nextRun: null, endsAt, ended };
  }
  try {
    if (endsAt !== null && endsAt <= now) return { nextRun: null, endsAt, ended };
    let cursor = now;
    let prev = -Infinity;
    for (let i = 0; i < MAX_PROBES; i++) {
      const t = cron.nextRun(new Date(cursor))?.getTime();
      if (t === undefined) return { nextRun: null, endsAt, ended };
      if (t <= prev) {
        console.log(`[schedule-timing] 다음 실행 후보가 앞으로 가지 않음(${new Date(t).toISOString()}) — 다음 실행 미정으로 둔다`);
        return { nextRun: null, endsAt, ended };
      }
      prev = t;
      if (t <= now) { cursor = t; continue; }
      return { nextRun: endsAt === null || t < endsAt ? t : null, endsAt, ended };
    }
    console.log(`[schedule-timing] 다음 실행 후보를 ${MAX_PROBES}회 넘게 건너뜀 — 다음 실행 미정으로 둔다`);
    return { nextRun: null, endsAt, ended };
  } catch {
    // croner 는 잘못된 시간대를 생성자가 아니라 `nextRun` 에서 던진다 — 그 행만 미정(목록 전체를 실패시키지 않는다, 종전 세 자리와 같다).
    return { nextRun: null, endsAt, ended };
  } finally {
    cron.stop();
  }
};

/** 시간대 `tz` 에서 순간 `t` 의 벽시계 칸(ms 단위 UTC 환산). 잘못된 시간대면 던진다(Intl RangeError). */
const wallOf = (t: number, tz: string): number => {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: tz, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit",
  }).formatToParts(new Date(t));
  const n = (type: string): number => Number(parts.find((p) => p.type === type)?.value);
  return Date.UTC(n("year"), n("month") - 1, n("day"), n("hour"), n("minute"), n("second")) + (((t % 1000) + 1000) % 1000);
};

/** 벽시계(UTC 환산 ms)를 시간대 `tz` 의 순간으로 — 없으면 "gap", 둘이면 "ambiguous". */
const instantOfWall = (wall: number, tz: string): number | "gap" | "ambiguous" => {
  const found = new Set<number>();
  for (const probe of [wall - 86_400_000, wall, wall + 86_400_000]) {
    const offset = wallOf(probe, tz) - probe;
    const t = wall - offset;
    if (wallOf(t, tz) === wall) found.add(t);
  }
  if (found.size === 0) return "gap";
  if (found.size > 1) return "ambiguous";
  return [...found][0]!;
};

// 구분자 `T`·`Z` 는 대소문자를 가리지 않는다(RFC 3339 — 소문자도 ISO 로 읽어야 «ISO 아님» 으로 새는 길이 없다).
const ISO_RE = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d+))?)?(Z|[+-]\d{2}:?\d{2})?)?$/i;

/**
 * 도구 입력 시각 → 절대 시각(ms).
 *  - 오프셋 있는 ISO 시각 → 그 순간.
 *  - 오프셋 없는 날짜·시각 → 예약 시간대 `tz` 의 벽시계(DST 공백·중복이면 거절 — 오프셋을 달라고 답한다).
 *  - 날짜만 → `dateOnly`: `"endOfDay"` = 그날 포함(그 시간대의 다음 날 00:00) · `"reject"` = 거절.
 *  잘못된 달력 날짜·시각·시간대는 거절. ISO 모양이 아니어도 거절(`invalid`) — 호출부는 다른 해석으로 폴백하지 않는다(엔진 해석은 달력을 넘기고 호스트 시간으로 읽는다).
 */
export const parseScheduleTime = (
  input: string,
  tz: string,
  dateOnly: "endOfDay" | "reject",
): { ok: true; ms: number } | { ok: false; error: "invalid" | "date_only" | "gap" | "ambiguous" | "invalid_timezone" } => {
  const m = ISO_RE.exec(input.trim());
  if (m === null) return { ok: false, error: "invalid" };
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const hasTime = m[4] !== undefined;
  const [h, mi, s] = [Number(m[4] ?? 0), Number(m[5] ?? 0), Number(m[6] ?? 0)];
  const ms = m[7] === undefined ? 0 : Number(m[7].slice(0, 3).padEnd(3, "0"));
  const wall = Date.UTC(y, mo - 1, d, h, mi, s, ms);
  const back = new Date(wall);
  // 달력 검사 — Date.UTC 는 2026-02-30 을 3월로 넘긴다.
  if (back.getUTCFullYear() !== y || back.getUTCMonth() !== mo - 1 || back.getUTCDate() !== d || back.getUTCHours() !== h || back.getUTCMinutes() !== mi || back.getUTCSeconds() !== s) {
    return { ok: false, error: "invalid" };
  }
  const offset = m[8];
  if (offset !== undefined) {
    if (offset.toUpperCase() === "Z") return { ok: true, ms: wall };
    const om = /^([+-])(\d{2}):?(\d{2})$/.exec(offset)!;
    const oh = Number(om[2]);
    const omi = Number(om[3]);
    if (oh > 23 || omi > 59) return { ok: false, error: "invalid" };
    return { ok: true, ms: wall - (om[1] === "-" ? -1 : 1) * (oh * 60 + omi) * 60_000 };
  }
  // 시간대는 벽시계로 읽을 때만 쓴다(오프셋 있는 입력은 시간대와 무관 — 종전 그대로).
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
  } catch {
    return { ok: false, error: "invalid_timezone" };
  }
  if (!hasTime) {
    if (dateOnly === "reject") return { ok: false, error: "date_only" };
    const next = instantOfWall(Date.UTC(y, mo - 1, d + 1), tz);
    return typeof next === "number" ? { ok: true, ms: next } : { ok: false, error: next };
  }
  const t = instantOfWall(wall, tz);
  return typeof t === "number" ? { ok: true, ms: t } : { ok: false, error: t };
};
