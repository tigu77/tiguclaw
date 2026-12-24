/**
 * 한도 자동 이어가기 상태 — 사람의 대화(세션)당 한 행 (2026-10-23, 설계 docs/decisions/2026-10-22-limit-auto-resume-design.md §3.4).
 *
 * 판단은 여기 없다(`core/limit-resume.ts`). 여기는 읽고 쓰는 것만 — 전부 동기(better-sqlite3)라 같은 프로세스 안에서 두 실패가 끼어들 수 없다.
 * ★목록이 둘이다 — `items`(대기: 아직 어느 재개 턴도 안 맡은 것) · `claimedItems`(지금 도는 재개 턴이 넘겨받은 것). 한 칸이면 재개 턴이 도는 사이
 *  다른 실패가 그 목록을 덮어, 못 끝낸 일이 다음 깨움에서 빠졌다(GPT 검토 R1).
 */
import { getDb } from "./sessions.js";

/** 한도로 멈춘 것 하나 — 깨우는 글의 재료(코드가 고르는 것은 «무엇이 멈췄나» 까지다). */
export interface LimitStopItem {
  kind: "turn" | "job";
  /** 멈춘 시각(ms). */
  at: number;
  /** `turn` — 그 턴 입력 앞부분. */
  text?: string;
  /** 도구가 일부 실행된 뒤 멈췄으면 그 사유. */
  partial?: string;
  /** `job` — 라벨·jobId·프로파일. */
  label?: string;
  jobId?: string;
  modelTier?: string;
  /**
   * 이 항목만 따지면 깨웠을 시각(그 실패의 해제 시각 + 여유, ms) — 2026-12-21 #67. 없으면 옛 형식이다.
   */
  readyAt?: number;
  /**
   * 이 항목을 실제로 깨울 시각(ms) — 같은 묶음끼리 같다. `readyAt` 보다 이르지 않다. 없으면 옛 형식 = 그 행의 시각(종전: 한 번에 깨움).
   */
  wakeAt?: number;
  /**
   * 사용자 연기 하한(ms) — 사용자가 재개 행을 이 시각으로 미뤘을 때 그 시각 이하였던 대기 항목에 적는다(2026-12-21 #67 R14). 다시 배치해도 이 시각보다 일찍 깨우지 않는다.
   *  새로 넣는 항목은 갖고 오지 않는다. (실행기 정산 기준은 항목이 아니라 상태 칸 `turnRunAt` 이다 — R16.)
   */
  holdUntil?: number;
}

export interface LimitResumeRow {
  threadKey: string;
  scheduleId: number | null;
  /** 대기 — 다음 재개 턴이 맡을 것. */
  items: LimitStopItem[];
  /** 지금 도는 재개 턴이 맡은 것(`claimed` 일 때만 의미). */
  claimedItems: LimitStopItem[];
  claimed: boolean;
  /**
   * 마지막으로 넘겨받은 재개 턴의 실행기 정산 기준 = 넘겨받는 순간의 행 시각(ms · #67 R16). 다시 걸 때 행 시각이 이것과 같으면 실행기가 «안 바뀜» 으로 정산해
   *  (성공이면 지움) 남은 묶음까지 잃는다. ★기준은 실행기의 한 차례가 정하고 «다음 넘겨받기까지» 살아야 해서 항목이 아니라 상태 한 칸에 둔다 — 항목에 두면
   *  그 차례가 맡은 목록이 풀린 뒤(재개 턴 자신의 재한도·내려놓기) 들어오는 항목이 기준을 몰랐다(R15 재검토 GPT B1·Claude B1). 내려놓기는 지우지 않는다(정산이 그 뒤에 온다).
   *  없으면(옛 행) 기준 모름.
   */
  turnRunAt?: number;
  updatedAt: number;
}

interface DbRow {
  thread_key: string;
  schedule_id: number | null;
  items: string;
  claimed_items: string;
  claimed: number;
  turn_run_at: number | null;
  updated_at: number;
}

const parseItems = (raw: string): LimitStopItem[] => {
  try {
    const v = JSON.parse(raw) as unknown;
    return Array.isArray(v) ? (v.filter((x) => x !== null && typeof x === "object") as LimitStopItem[]) : [];
  } catch {
    return [];
  }
};

const toRow = (r: DbRow): LimitResumeRow => ({
  threadKey: r.thread_key,
  scheduleId: r.schedule_id,
  items: parseItems(r.items),
  claimedItems: parseItems(r.claimed_items),
  claimed: r.claimed !== 0,
  ...(r.turn_run_at !== null ? { turnRunAt: r.turn_run_at } : {}),
  updatedAt: r.updated_at,
});

// `arms` 칸(옛 자동 재개 횟수 — 설계 §3.7 상한)은 #67 R24(2026-12-22 정태님 «3회 제한은 없애고»)부터 읽지 않는다. NOT NULL 이라 새 행에 0만 쓰고
//  기존 행 값은 그대로 둔다(이주·열 삭제 없음 — 옛 판이 같은 DB 를 읽어도 깨지지 않는다).
const COLS = "thread_key, schedule_id, items, claimed_items, claimed, turn_run_at, updated_at";

export const getLimitResume = (threadKey: string): LimitResumeRow | undefined => {
  const r = getDb().prepare(`SELECT ${COLS} FROM limit_resumes WHERE thread_key = ?`).get(threadKey) as DbRow | undefined;
  return r === undefined ? undefined : toRow(r);
};

/**
 * 그 타이머 행을 가리키는 상태 — 재개 턴이 «어느 대화에서 도는가» 와 무관하게(2026-12-21 #67: `move_here` 로 옮긴 타이머가 남은 묶음을 잃었다).
 * 한 타이머 행은 많아야 한 상태가 가리킨다 — 상태가 새 행을 걸면 `schedule_id` 가 바뀐다.
 */
export const getLimitResumeBySchedule = (scheduleId: number): LimitResumeRow | undefined => {
  const r = getDb().prepare(`SELECT ${COLS} FROM limit_resumes WHERE schedule_id = ?`).get(scheduleId) as DbRow | undefined;
  return r === undefined ? undefined : toRow(r);
};

/** 부팅 정리용 — 타이머를 가리키는 상태 전부(대화당 한 행이라 작다). */
export const listLimitResumes = (): LimitResumeRow[] =>
  (getDb().prepare(`SELECT ${COLS} FROM limit_resumes WHERE schedule_id IS NOT NULL`).all() as DbRow[]).map(toRow);

/**
 * 상태 한 행을 쓴다. `turnRunAt` — **주지 않으면(undefined) 저장된 값을 그대로 둔다**(새 행이면 NULL) · 숫자면 그 값 · null 이면 지운다.
 *  ★보존이 기본인 이유: 정산 기준은 넘겨받기만 정하고, 그 사이 상태를 쓰는 다른 모든 자리(넣기·새로 걸기·취소·부팅)는 기준을 모른다 — 그들이 실수로 지우면
 *  다음 재배치가 기준과 같은 시각으로 행을 써 남은 묶음을 잃는다(#67 R16).
 */
export const putLimitResume = (
  row: Omit<LimitResumeRow, "updatedAt" | "turnRunAt"> & { turnRunAt?: number | null },
  now: number = Date.now(),
): void => {
  getDb()
    .prepare(
      `INSERT INTO limit_resumes (${COLS}, arms) VALUES (@threadKey, @scheduleId, @items, @claimedItems, @claimed, @turnRunAt, @now, 0)
       ON CONFLICT(thread_key) DO UPDATE SET schedule_id = excluded.schedule_id, items = excluded.items, claimed_items = excluded.claimed_items,
         claimed = excluded.claimed, updated_at = excluded.updated_at,
         turn_run_at = CASE WHEN @setRun = 1 THEN excluded.turn_run_at ELSE limit_resumes.turn_run_at END`,
    )
    .run({
      threadKey: row.threadKey, scheduleId: row.scheduleId, items: JSON.stringify(row.items), claimedItems: JSON.stringify(row.claimedItems),
      claimed: row.claimed ? 1 : 0, turnRunAt: row.turnRunAt ?? null, now, setRun: row.turnRunAt !== undefined ? 1 : 0,
    });
};

/**
 * 재개 턴이 끝났다 — 그 턴이 **맡은 세대만** 내려놓는다(대기 목록·예약은 그대로). 한도로 실패해 이미 대기로 돌려줬으면(`claimed=0`) 아무것도 안 한다.
 * ★안 내려놓으면 끝난 항목이 «맡은 것» 으로 남는다(R2 당시엔 재시작 때 대기로 되돌아왔다 · R20부터 부팅은 맡은 것을 되돌리지 않는다 — 실행 여부 불명).
 * ★넘겨받기와 같은 열쇠(타이머 행)로 찾는다 — 옮긴 타이머의 재개 턴도 자기가 맡은 것을 내려놓는다(2026-12-21 #67).
 * ★정산 기준(`turn_run_at`)은 지우지 않는다 — 실행기 정산은 내려놓기 **뒤**에 오고, 그 사이 다른 실패의 재배치도 기준을 피해야 한다(#67 R16).
 */
export const releaseLimitResumeRow = (scheduleId: number): number =>
  getDb()
    .prepare(`UPDATE limit_resumes SET claimed = 0, claimed_items = '[]', updated_at = ? WHERE schedule_id = ? AND claimed != 0`)
    .run(Date.now(), scheduleId).changes;
