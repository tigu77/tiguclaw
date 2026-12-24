/**
 * 반복 예약의 Cron 식 → **언어 중립** 반복 주기 구조(2026-12-22 — 스케줄 목록 표시 개선, «로직은 하나, 언어는 데이터로»).
 *
 *  - `scheduleRepeat(expr)` 가 해석의 유일한 자리다 — 반환은 패턴 키(`key`, 카탈로그 키) + 숫자 변수(`n`·`minute`·`hour`·`weekday`·`day`).
 *    언어별 분기·문장 조립은 없다. 대시보드 패널(`/timers` 의 `repeat`)·인벤토리(`/inventory` 스케줄 항목의 `repeat`)와 `/schedule list` 가 이 구조를 받는다.
 *  - 문장은 카탈로그 키의 `{변수}` 치환으로만 — `{time}`·`{weekday}` 는 그 언어의 표준 포맷(`Intl.DateTimeFormat`)이 만든다(요일 표를 직접 두지 않는다).
 *    치환 값은 서버 쪽 `repeatParams`, 화면 쪽 `util.js` 의 같은 이름 함수(패널·인벤토리 공용) — 런타임이 달라 두 벌이고, 같은 결과는 회귀(`schedule-repeat-display`)가 실행으로 고정한다.
 *  - ★흔하고 뜻이 하나로 정해지는 형태만 옮긴다. 나머지(초 필드·이름·`L`·목록·범위·특정 달·일+요일 동시 지정 등)는 `null` — 호출부가 Cron 원문을 그대로 보인다
 *    (틀린 쉬운 말보다 원문이 낫다). 다음 실행·종료 계산(`schedule-timing.ts`)과 무관한 **표시 전용**이다.
 *  - 시·분은 그 예약 시간대의 벽시계 값이다 — 호출부가 시간대를 함께 보인다.
 */
export type ScheduleRepeat = { key: string; n?: number; minute?: number; hour?: number; weekday?: number; day?: number };

/** 한두 자리 숫자 하나가 [lo, hi] 안이면 그 값, 아니면 null. */
const num = (s: string, lo: number, hi: number): number | null => {
  if (!/^\d{1,2}$/.test(s)) return null;
  const n = Number(s);
  return n >= lo && n <= hi ? n : null;
};
/** `*\/N` 의 N 이 [1, hi] 이고 `whole` 을 나누어떨어지게 하면 N — 안 나누어떨어지면 매 시/일 경계에서 간격이 어긋나 «N마다» 가 틀린 말이 된다. */
const step = (s: string, hi: number, whole: number): number | null => {
  const m = /^\*\/(\d{1,2})$/.exec(s);
  if (!m) return null;
  const n = Number(m[1]);
  return n >= 1 && n <= hi && whole % n === 0 ? n : null;
};

export const scheduleRepeat = (cronExpr: string): ScheduleRepeat | null => {
  const f = cronExpr.trim().split(/\s+/);
  if (f.length !== 5) return null;
  const [mi, ho, dom, mon, dow] = f as [string, string, string, string, string];
  if (mon !== "*") return null;
  const anyDay = dom === "*" && dow === "*";
  if (ho === "*" && anyDay) {
    const n = step(mi, 59, 60);
    if (mi === "*" || n === 1) return { key: "schedule.repeat.everyMinute" }; // `*/1`·`*/01`
    if (n !== null) return { key: "schedule.repeat.everyMinutes", n };
    const minute = num(mi, 0, 59);
    return minute !== null ? { key: "schedule.repeat.hourly", minute } : null;
  }
  const minute = num(mi, 0, 59);
  if (minute === null) return null;
  if (anyDay) {
    const n = ho === "*/1" ? 1 : step(ho, 23, 24);
    if (n === 1) return { key: "schedule.repeat.hourly", minute };
    if (n !== null) return { key: "schedule.repeat.everyHours", n, minute };
  }
  const hour = num(ho, 0, 23);
  if (hour === null) return null;
  if (anyDay) return { key: "schedule.repeat.daily", hour, minute };
  if (dom === "*") {
    if (dow === "1-5") return { key: "schedule.repeat.weekdays", hour, minute };
    const weekday = num(dow, 0, 6); // 0 = 일요일(croner 와 같다). `7` 은 원문.
    return weekday !== null ? { key: "schedule.repeat.weekly", weekday, hour, minute } : null;
  }
  if (dow === "*") {
    // 29~31일은 없는 달을 건너뛴다 — «매월 N일» 이 틀린 말이 되므로 원문.
    const day = num(dom, 1, 28);
    return day !== null ? { key: "schedule.repeat.monthly", day, hour, minute } : null;
  }
  return null;
};

/**
 * 구조 → 카탈로그 치환 값. 시각·요일은 `locale` 의 표준 포맷(벽시계 값이라 UTC 기준으로 포맷해 이동이 없다).
 *  ★대시보드 `util.js` 의 `repeatParams` 와 같은 규칙이다 — 한쪽을 고치면 다른 쪽도(회귀가 두 결과를 대조한다).
 */
export const repeatParams = (r: ScheduleRepeat, locale: string): Record<string, string | number> => {
  const p: Record<string, string | number> = {};
  if (r.n !== undefined) p.n = r.n;
  if (r.day !== undefined) p.day = r.day;
  if (r.hour !== undefined && r.minute !== undefined)
    p.time = new Intl.DateTimeFormat(locale, { hour: "numeric", minute: "2-digit", timeZone: "UTC" }).format(Date.UTC(2000, 0, 1, r.hour, r.minute));
  else if (r.minute !== undefined) p.minute = String(r.minute).padStart(2, "0");
  // 2000-01-02 = 일요일 → +weekday 가 그 요일.
  if (r.weekday !== undefined) p.weekday = new Intl.DateTimeFormat(locale, { weekday: "long", timeZone: "UTC" }).format(Date.UTC(2000, 0, 2 + r.weekday));
  return p;
};
