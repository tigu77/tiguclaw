/**
 * **대화·작업의 압축 횟수** (2026-12-30, `docs/decisions/2026-12-30-context-gauge-and-compaction-count.md` §4).
 *
 * 줄 하나가 «이 초기화 경계 뒤를 처음부터 봤는가» 를 말한다 — `boundary_ts` 가 지금 경계와 같고 `unsure` 가 아니면 `count` 가 정확하다.
 *  줄이 없거나 경계가 다르면 **모름**이다(0회가 아니다) — 이 표가 생기기 전부터 이어 온 대화, 이 표를 모르는 버전에서 초기화한 대화.
 * ★저장이 끝난 **뒤에** 알린다(`onCompactionsChanged`) — 요약 저장이 실패하면 아무 일도 없던 것이다.
 */
import { getDb } from "./sessions.js";

export interface CompactionCount {
  count: number;
  /** false = 이보다 많을 수 있다(0 이면 모름). */
  exact: boolean;
}

/** `folded` = 맥락이 접혔거나 초기화됐다(지난 점유율은 낡았다) · `count` = 횟수 표시만 바뀌었다. */
export type CompactionChange = "folded" | "count";
const listeners = new Set<(threadKey: string, change: CompactionChange) => void>();
export const onCompactionsChanged = (fn: (threadKey: string, change: CompactionChange) => void): void => {
  listeners.add(fn);
};
export const announceCompactions = (threadKey: string, change: CompactionChange): void => {
  for (const fn of listeners) {
    try { fn(threadKey, change); } catch { /* 듣는 쪽 실패가 저장을 무르지 않는다 */ }
  }
};

/** 지금 초기화 경계 — 요약 표처럼 채널 없는 키라 최댓값을 쓴다(`thread-summaries.ts sdkRows` 와 같은 식). */
export const currentBoundary = (threadKey: string): number =>
  (getDb().prepare(`SELECT COALESCE(MAX(boundary_ts), 0) AS b FROM context_boundaries WHERE thread_key = ?`).get(threadKey) as { b: number }).b;

interface Row { boundary_ts: number; count: number; unsure: number }
const rowOf = (threadKey: string): Row | undefined =>
  getDb().prepare(`SELECT boundary_ts, count, unsure FROM thread_compactions WHERE thread_key = ?`).get(threadKey) as Row | undefined;

const put = (threadKey: string, r: Row): void => {
  getDb()
    .prepare(
      `INSERT INTO thread_compactions (thread_key, boundary_ts, count, unsure, updated_at) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT (thread_key) DO UPDATE SET boundary_ts = excluded.boundary_ts, count = excluded.count,
         unsure = excluded.unsure, updated_at = excluded.updated_at`,
    )
    .run(threadKey, r.boundary_ts, r.count, r.unsure, Date.now());
};

export const readCompactions = (threadKey: string): CompactionCount => {
  const r = rowOf(threadKey);
  return r !== undefined && r.boundary_ts === currentBoundary(threadKey) ? { count: r.count, exact: r.unsure === 0 } : { count: 0, exact: false };
};

/**
 * 이 경계를 보는 줄을 보장한다. 처음 보는 좌표에 `seenHistory`(경계 뒤에 이미 기록이 있다)면 앞을 못 봤으므로 `unsure`.
 *  기록 조회는 줄을 새로 만들 때만 한다.
 */
const ensureRow = (threadKey: string, seenHistory: () => boolean): Row => {
  const boundary = currentBoundary(threadKey);
  const r = rowOf(threadKey);
  if (r !== undefined && r.boundary_ts === boundary) return r;
  const fresh = { boundary_ts: boundary, count: 0, unsure: seenHistory() ? 1 : 0 };
  put(threadKey, fresh);
  return fresh;
};

/** 이 좌표를 보기 시작한다(첫 요청 때). 이미 보고 있으면 아무것도 안 한다. 모름이 확인된 0회가 되면 알린다. */
export const watchCompactions = (threadKey: string, seenHistory: () => boolean): void => {
  const before = readCompactions(threadKey).exact;
  if ((ensureRow(threadKey, seenHistory).unsure === 0) !== before) announceCompactions(threadKey, "count");
};

/** 한 번 센다 — **부르는 쪽 트랜잭션 안에서**(요약 저장과 함께). 알림은 커밋 뒤 부르는 쪽이 낸다. */
export const countCompactionInTx = (threadKey: string): void => {
  const r = ensureRow(threadKey, () => true); // 줄 없이 접혔다 = 앞을 못 봤다
  put(threadKey, { ...r, count: r.count + 1 });
};

/** 우리 저장이 아닌 압축(Claude SDK) 한 번 — 세고 알린다. */
export const recordSdkCompaction = (threadKey: string): void => {
  getDb().transaction(() => countCompactionInTx(threadKey))();
  announceCompactions(threadKey, "folded");
};

/** 못 본 압축이 있을 수 있다(플러그인 실행기의 내부 압축 · 결과를 모르고 끝난 Claude 압축). */
export const markCompactionsUnsure = (threadKey: string): void => {
  const r = ensureRow(threadKey, () => true);
  if (r.unsure === 1) return;
  put(threadKey, { ...r, unsure: 1 });
  announceCompactions(threadKey, "count");
};

/** 초기화 — 새 경계를 처음부터 본다. 경계 저장과 같은 트랜잭션에서 부른다. */
export const resetCompactionsInTx = (threadKey: string): void => {
  put(threadKey, { boundary_ts: currentBoundary(threadKey), count: 0, unsure: 0 });
};

/**
 * 가지에 물려준다 — 가지 기록 트랜잭션 안에서, 경계를 복사한 **뒤**. 메시지 지점에서 가르면(`atPoint`) 부모 횟수에 그 뒤의 압축이
 *  섞여 있어 «확인된 0회» 만 잇고 나머지는 모름으로 둔다.
 */
export const inheritCompactionsInTx = (parentKey: string, childKey: string, atPoint: boolean): void => {
  const p = readCompactions(parentKey);
  const keep = !atPoint || (p.exact && p.count === 0);
  put(childKey, { boundary_ts: currentBoundary(childKey), count: keep ? p.count : 0, unsure: keep && p.exact ? 0 : 1 });
};
