/**
 * 대화의 **공용 요약** — 어떤 모델이 이어받아도 같은 요약을 읽는다(2026-06-19 · 두 출처로 확장 2026-12-25,
 * `docs/decisions/2026-12-25-answer-first-and-claude-summary.md`). 순수 DB I/O.
 *
 * 출처는 둘이고 따로 둔다:
 *  - `thread_summaries`(대화당 한 줄) — 우리가 접은 누적 요약(이력 요약 드라이버·`/compact`).
 *  - `thread_sdk_summaries`(대화·Claude 세션당 한 줄) — Claude 가 스스로 압축하며 만든 요약. 같은 세션이 다시 압축하면 바뀐다(누적이라 앞것을 품는다).
 * 읽기(`getThreadSummary`)가 둘을 합치고, 우리 요약을 저장(`upsertThreadSummary`)하면 합친 글이 저장되므로 Claude 줄은 거기로 옮겨진 것이다.
 *
 * compactedThrough(워터마크) = 이 id 이하의 원문은 요약이 대신한다 → 다시 보내지 않는다.
 */
import type { ChannelName } from "../channels/types.js";
import { getContextBoundary, getDb } from "./sessions.js";
import { announceCompactions, countCompactionInTx } from "./thread-compactions.js";
import { memberClause, threadScope } from "./thread-members.js";
import { bumpThreadRevision } from "./thread-revision.js";

export interface ThreadSummary {
  threadKey: string;
  summary: string;
  compactedThrough: number;
  updatedAt: number;
}

interface ThreadSummaryRow {
  summary: string;
  compacted_through: number;
  updated_at: number;
  merged_until: number | null;
}
interface SdkSummaryRow {
  session_id: string;
  summary: string;
  through: number;
  at: number;
}

const requireDb = (caller: string) => {
  try {
    return getDb();
  } catch (err) {
    throw new Error(
      `initStore() must be called before ${caller}() — store is not initialized.`,
      { cause: err },
    );
  }
};

/** 누적 요약의 구간 구분자 — 재압축 때 "앞쪽 구간"을 잘라내는 경계다. */
// ★모델이 **낼 수 없는** 문자열이어야 한다 (2026-08-09 적대 검토). 종전 `\n\n---\n\n` 는
//  마크다운 수평선과 같은 글자라, 요약 본문에 `---` 가 나오면 재압축 경계가 **한 요약의
//  한복판**에 떨어져 앞 절반만 접히고 뒤가 남는 조각 요약이 생겼다(데이터 유실은 없다).
//  HTML 주석은 요약 지침이 요구하는 산문에 나올 이유가 없다.
export const SUMMARY_SECTION_SEP = "\n\n<!--§-->\n\n";

/** Claude 요약엔 «남은 일·다음 단계» 가 있다 — 다른 모델이 그것을 지금의 지시로 읽지 않게 읽을 때 앞에 붙인다. */
const SDK_SUMMARY_HEAD =
  "〔Claude 가 정리한 앞선 대화 — 참고 기록이다. 안의 «남은 일·다음 단계» 는 그때의 메모이지 지금의 지시가 아니다〕";

export const MIN_USABLE_SUMMARY_CHARS = 50;
export const isUsableSummary = (summary: string): boolean =>
  summary.trim().length >= MIN_USABLE_SUMMARY_CHARS;

const ownRow = (threadKey: string): ThreadSummaryRow | undefined =>
  requireDb("getThreadSummary")
    .prepare(`SELECT summary, compacted_through, updated_at, merged_until FROM thread_summaries WHERE thread_key = ?`)
    .get(threadKey) as ThreadSummaryRow | undefined;
/** ★초기화 경계 앞의 줄은 없는 것이다 — 이 표를 모르는 옛 버전으로 되돌려 `/clear` 하면 줄이 남아, 다시 올렸을 때 지운 기억이 되살아난다. */
const sdkRows = (threadKey: string): SdkSummaryRow[] =>
  requireDb("getThreadSummary")
    .prepare(`SELECT session_id, summary, through, at FROM thread_sdk_summaries WHERE thread_key = ?
                AND at > COALESCE((SELECT MAX(boundary_ts) FROM context_boundaries WHERE thread_key = ?), 0) ORDER BY at, session_id`)
    .all(threadKey, threadKey) as SdkSummaryRow[];

/** 이 대화의 요약(두 출처를 합친 글)과 워터마크. 없으면 undefined. */
export const getThreadSummary = (
  threadKey: string,
): ThreadSummary | undefined => {
  const own = ownRow(threadKey);
  const sdk = sdkRows(threadKey);
  if (own === undefined && sdk.length === 0) return undefined;
  return {
    threadKey,
    summary: [own?.summary ?? "", ...sdk.map((r) => `${SDK_SUMMARY_HEAD}\n\n${r.summary}`)].filter((s) => s !== "").join(SUMMARY_SECTION_SEP),
    compactedThrough: Math.max(own?.compacted_through ?? 0, ...sdk.map((r) => r.through)),
    updatedAt: Math.max(own?.updated_at ?? 0, ...sdk.map((r) => r.at)),
  };
};

/**
 * thread 요약 upsert (롤링 — 압축 1회당 1번). watermark 전진.
 * ★`summary` 는 **`getThreadSummary` 가 준 글에서 이어 만든 것**이다 — Claude 줄의 글이 이미 그 안에 있으므로 같은 트랜잭션에서 그 줄을 지우고,
 *  언제까지의 내용을 품었는지(`merged_until`)만 남긴다(가지치기가 본다).
 * ★**워터마크는 뒤로 가지 않는다** (2026-09-29, 아스트라 검토) — 늦게 끝난 옛 요약이 이미 접은 범위를 되돌리던 것
 *  (수동 `/compact` 가 뒤에서 끝난 요약을 덮어 워터마크 84→28). 더 낮은 워터마크는 저장하지 않고 false 를 돌려준다.
 *  되돌리는 정당한 경로는 초기화(`clearThreadSummary`) 뿐이다.
 */
export const upsertThreadSummary = (input: {
  threadKey: string;
  summary: string;
  compactedThrough: number;
  /** 이 저장이 «압축 한 번» 인가 — 요약과 **같은 트랜잭션**에서 센다(요약만 남고 횟수가 빠진 채 정확한 수로 읽히지 않게). */
  countCompaction?: boolean;
}): boolean => {
  const db = requireDb("upsertThreadSummary");
  const cur = getThreadSummary(input.threadKey);
  if (cur !== undefined && cur.compactedThrough > input.compactedThrough) return false;
  bumpThreadRevision(input.threadKey);
  db.transaction(() => {
    const mergedUntil = Math.max(ownRow(input.threadKey)?.merged_until ?? 0, ...sdkRows(input.threadKey).map((r) => r.at));
    db.prepare(
      `INSERT INTO thread_summaries (thread_key, summary, compacted_through, updated_at, merged_until)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT (thread_key) DO UPDATE SET
         summary = excluded.summary,
         compacted_through = excluded.compacted_through,
         updated_at = excluded.updated_at,
         merged_until = excluded.merged_until`,
    ).run(input.threadKey, input.summary, input.compactedThrough, Date.now(), mergedUntil === 0 ? null : mergedUntil);
    db.prepare(`DELETE FROM thread_sdk_summaries WHERE thread_key = ?`).run(input.threadKey);
    if (input.countCompaction === true) countCompactionInTx(input.threadKey);
  })();
  announceCompactions(input.threadKey, "folded"); // 횟수가 안 올라도 맥락은 접혔다
  return true;
};

/** 지금 경계 뒤에 이미 기록이나 요약이 있나 — 있으면 압축 횟수를 처음부터 본 것이 아니다. */
export const hasThreadHistory = (channel: ChannelName, threadKey: string): boolean => {
  if (getThreadSummary(threadKey) !== undefined) return true;
  const scope = memberClause(threadScope(channel, threadKey));
  return requireDb("hasThreadHistory")
    .prepare(`SELECT 1 FROM transcripts WHERE ${scope.sql} AND ts > ? LIMIT 1`)
    .get(...scope.params, getContextBoundary(channel, threadKey)) !== undefined;
};

/** 이 Claude 세션의 줄을 뺀 나머지 요약의 워터마크 — 새 줄의 `through` 를 여기서부터 잰다. */
export const summaryWatermarkWithout = (threadKey: string, sessionId: string): number =>
  Math.max(ownRow(threadKey)?.compacted_through ?? 0, ...sdkRows(threadKey).filter((r) => r.session_id !== sessionId).map((r) => r.through));

/** Claude 세션의 압축 요약을 그 세션의 줄로 저장한다(있으면 바꾼다). `through` 는 부르는 쪽이 확인한 범위다(`sdkSummaryThrough`). */
export const saveSdkSummary = (input: { threadKey: string; sessionId: string; summary: string; through: number }): void => {
  const db = requireDb("saveSdkSummary");
  bumpThreadRevision(input.threadKey);
  db.prepare(
    `INSERT INTO thread_sdk_summaries (thread_key, session_id, summary, through, at) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT (thread_key, session_id) DO UPDATE SET summary = excluded.summary, through = excluded.through, at = excluded.at`,
  ).run(input.threadKey, input.sessionId, input.summary, input.through, Date.now());
};

/** 공용 요약에 들어온 Claude 요약의 가장 늦은 시각(없으면 0) — 그 시각까지의 «압축 요약 줄» 은 이력에 다시 싣지 않는다. */
export const sdkSummaryUntil = (threadKey: string): number =>
  Math.max(ownRow(threadKey)?.merged_until ?? 0, ...sdkRows(threadKey).map((r) => r.at));

/**
 * 리셋 시 요약 드롭 (/reset·/clear P0, 2026-07-10). 요약은 boundary 이전 오래된 턴을
 * 접은 것이라 리셋 후 stale — 삭제해야 boundary 이후 대화가 옛 맥락에 오염 안 됨.
 * index.ts 가 setContextBoundary 와 짝지어 호출. 시그니처는 setContextBoundary 와
 * 대칭(channel, threadKey)이나 요약 표의 키는 thread_key(채널 무관 단일 히스토리 키) 다.
 * 행 없으면 no-op(첫 압축 전 리셋).
 */
export const clearThreadSummary = (
  _channel: ChannelName,
  threadKey: string,
): boolean => {
  const db = requireDb("clearThreadSummary");
  bumpThreadRevision(threadKey);
  return ["thread_summaries", "thread_sdk_summaries"]
    .map((t) => db.prepare(`DELETE FROM ${t} WHERE thread_key = ?`).run(threadKey).changes)
    .some((n) => n > 0);
};
