import fs from "node:fs";
import type { ChannelName } from "../channels/types.js";
import { getContextBoundary, getDb } from "./sessions.js";
import { includedEnd, memberClause, threadScope } from "./thread-members.js";
import { sdkSummaryUntil, summaryWatermarkWithout } from "./thread-summaries.js";

// ─── Types ──────────────────────────────────────────────────────────────────
export type MemoryType = "user" | "feedback" | "project" | "reference";

export interface Memory {
  id: number;
  type: MemoryType;
  name: string;
  description: string;
  body: string;
  createdAt: number;
  updatedAt: number;
}

interface MemoryRow {
  id: number;
  type: string;
  name: string;
  description: string;
  body: string;
  created_at: number;
  updated_at: number;
}

const rowToMemory = (row: MemoryRow): Memory => ({
  id: row.id,
  type: row.type as MemoryType,
  name: row.name,
  description: row.description,
  body: row.body,
  createdAt: row.created_at,
  updatedAt: row.updated_at,
});

// ─── 메모리 인덱스 티어링 (효율감사 P2a, 2026-07-16 — architect 계약
// `_workspace/memory-index-tiering_contract.md`, ★사용자 확정 Option A) ─────
//
// archived_at: always-on 인덱스(listMemoriesForIndex)·listMemories 기본에서만 제외.
// searchMemories/getMemory 는 무변경 — FTS 에 아카이브 행이 그대로 남아 findable
// 보증(콜드=밀렸을 뿐, 검색으로 도달 가능). 비파괴·가역(unarchiveMemory).
//
// access_count/last_accessed: getMemory·searchMemories 히트 시 증분(별도 UPDATE,
// updated_at·FTS 무영향 — 트리거 재동기 content 동일). 지금 당장 절단 개선에는
// 무효(cold-start 전량 0) — 미래 hot-first 정렬(§6 Option D)로 가는 forward 투자.
/**
 * ★**«읽었다» 와 «검색에 걸렸다» 를 가른다** (2026-09-02).
 *
 * 종전엔 `getMemory`(모델이 이름을 대고 가져옴)와 `searchMemories`(매 턴 도는 자동 검색)가
 * **같은 카운터**를 올렸다. 그 결과 실측:
 *  - 197건 중 **171건(87%)이 «최근 7일 내 사용»** 으로 찍혀 시간축의 판별력이 0이었다
 *  - 상위 1~3위가 전부 **기계가 만든 메모리**(`feedback_growth_*`, 455/450/309) —
 *    흔한 낱말을 담아 FTS 에 계속 걸리고, 걸릴 때마다 올라 눌러앉는 **자기강화 루프**였다
 *  - 반면 「사용자를 '정태님'이라고 부른다」는 **193위**
 *
 * ★그리고 더 근본적으로 **신호의 방향이 반대다.** 이 카운터가 정하는 건 «인덱스에 상주할
 *  값이 있나» 인데, **검색으로 찾혔다는 건 상주가 필요 없다는 증거**다(낱말로 도달했으니까).
 *  검색 히트를 세면 «인덱스 없이도 되는 것» 이 인덱스를 차지한다. 세면 안 되는 게 아니라
 *  **거꾸로 세고 있었다.**
 *
 * 그래서 **명시적 fetch 만** 센다 — 모델이 인덱스를 보고 이름을 대서 가져온 경우.
 * 그때가 «인덱스가 제 일을 했다» 는 유일한 증거다.
 * ★그리고 **하루 1회로 접는다**: 한 대화에서 같은 것을 열 번 열어도 «그날 썼다» 는 하나다.
 *  raw 횟수는 대화 길이를 재는 것이지 가치를 재는 게 아니다.
 *
 * ★옛 카운트는 **안 지운다** — 사용자 데이터고, 지우면 되돌릴 수 없다. 오염분은 새로 안
 *  늘어나므로 시간이 지나며 상대적으로 묽어진다. 그 사이의 왜곡은 **종류별 캡**이 막는다
 *  (자동생성이 아무리 뜨거워도 제 몫을 넘어 남의 자리를 못 뺏는다).
 */
const bumpAccess = (db: ReturnType<typeof requireDb>, ids: readonly number[]): void => {
  if (ids.length === 0) return;
  const now = Date.now();
  const dayStart = new Date(now).setHours(0, 0, 0, 0);
  const stmt = db.prepare(
    `UPDATE memories
        SET access_count = access_count + CASE WHEN coalesce(last_accessed, 0) < ? THEN 1 ELSE 0 END,
            last_accessed = ?
      WHERE id = ?`,
  );
  for (const id of ids) stmt.run(dayStart, now, id);
};

// ★검색 히트는 **아무것도 쓰지 않는다** (2026-10-08 외부 검토 F8). 종전엔 `touchSeen` 이 `last_accessed` 를 오늘로 찍었는데,
//  그 칸이 곧 위 `bumpAccess` 의 «오늘 이미 셌나» 판정이라, 자동 검색에 걸린 메모리는 그날 직접 읽어도 **세지지 않았다**
//  (재현: 직접 읽기 1 / 검색 뒤 읽기 0). 그 칸을 읽는 곳은 그 판정 하나뿐이었다 — «마지막 노출» 을 쓰는 곳은 없었다.
//  그래서 `last_accessed` 의 뜻은 **마지막으로 직접 읽은 시각** 하나다.

const requireDb = (caller: string) => {
  // getDb() throws if initStore() not called — wrap to add caller context.
  try {
    return getDb();
  } catch (err) {
    throw new Error(
      `initStore() must be called before ${caller}() — store is not initialized.`,
      { cause: err },
    );
  }
};

// ─── §4 V1: typed memories CRUD + FTS5 search ───────────────────────────────

export const addMemory = (input: {
  type: MemoryType;
  name: string;
  description: string;
  body: string;
}): Memory => {
  const db = requireDb("addMemory");
  const now = Date.now();
  // UPSERT on name; type follows input (user override or LLM reclassification).
  // created_at preserved on conflict, updated_at stamped fresh.
  db.prepare(
    `INSERT INTO memories (type, name, description, body, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT (name) DO UPDATE SET
       type = excluded.type,
       description = excluded.description,
       body = excluded.body,
       updated_at = excluded.updated_at`,
  ).run(input.type, input.name, input.description, input.body, now, now);

  const row = db
    .prepare(
      `SELECT id, type, name, description, body, created_at, updated_at
       FROM memories WHERE name = ?`,
    )
    .get(input.name) as MemoryRow;
  return rowToMemory(row);
};

export const getMemory = (name: string): Memory | undefined => {
  const db = requireDb("getMemory");
  const row = db
    .prepare(
      `SELECT id, type, name, description, body, created_at, updated_at
       FROM memories WHERE name = ?`,
    )
    .get(name) as MemoryRow | undefined;
  if (row === undefined) return undefined;
  bumpAccess(db, [row.id]);
  return rowToMemory(row);
};

/**
 * **세지 않고 본다** — 존재·내용만 확인하는 읽기 (2026-09-05).
 *
 * ★`getMemory` 는 `access_count` 를 올린다(read 시맨틱). 그런데 «이미 박았나?» 를 묻는
 *  **멱등 검사**가 그 문을 쓰면, 그 메모리를 **쓴 쪽이 자기 카운터를 올린다.** 실측:
 *  self-growth 가 자기 산출물을 12곳에서 그렇게 확인했고, 상위 성장 메모리가 769·455·450회
 *  로 올라 있었다 — 사람이 읽은 횟수가 아니라 **플러그인이 센 횟수**다. 인덱스 정렬이
 *  hot-first 라, 그 부풀림이 곧 **자기 메모리를 인덱스 상석에 올리는 힘**이 됐다(캡 25.6KB
 *  의 84% 가 찬 자리에서 사람이 쓴 규범을 밀어냈다).
 * ★그래서 「쓰기 전 확인」·「이미 있나」 류는 전부 이 문을 쓴다. 판정은 판정이어야 하고,
 *  세는 행위가 재는 대상을 바꾸면 그건 계측이 아니다(`list_memories` 가 이미 같은 이유로
 *  읽기 전용이다).
 */
export const peekMemory = (name: string): Memory | undefined =>
  getMemoryRaw(requireDb("peekMemory"), name);

export const deleteMemory = (name: string): boolean => {
  const db = requireDb("deleteMemory");
  const result = db.prepare(`DELETE FROM memories WHERE name = ?`).run(name);
  return result.changes > 0;
};

export const updateMemory = (
  name: string,
  patch: {
    description?: string;
    body?: string;
    type?: MemoryType;
  },
): Memory | undefined => {
  const db = requireDb("updateMemory");
  const existing = db
    .prepare(
      `SELECT id, type, name, description, body, created_at, updated_at
       FROM memories WHERE name = ?`,
    )
    .get(name) as MemoryRow | undefined;
  if (existing === undefined) return undefined;

  const nextType = patch.type ?? (existing.type as MemoryType);
  const nextDescription = patch.description ?? existing.description;
  const nextBody = patch.body ?? existing.body;
  const now = Date.now();

  db.prepare(
    `UPDATE memories SET type = ?, description = ?, body = ?, updated_at = ?
     WHERE name = ?`,
  ).run(nextType, nextDescription, nextBody, now, name);

  const row = db
    .prepare(
      `SELECT id, type, name, description, body, created_at, updated_at
       FROM memories WHERE name = ?`,
    )
    .get(name) as MemoryRow;
  return rowToMemory(row);
};

// ─── V3 인덱스 빌더 — 모든 memories 의 1줄 요약 (contract §2.3) ────────────
/**
 * 인덱스에서 이 메모리가 속한 **몫**. 종류(`type`)를 쓰되 **자동 생성분만 따로** 뺀다.
 *
 * ★자동 생성분을 가르는 이유: 그건 `feedback` 타입이지만 **성질이 다르다** — 기계가 쓰고
 *  기계가 읽으며, 사람이 쓴 규범과 같은 몫을 두고 경쟁하면 늘 이긴다(빈도로는). 소유자도
 *  다르다(옛 self-growth 루프가 만들고 스스로 만료시켰다 — 2026-11-03 플러그인 제거 뒤에도 그 행이 DB 에 남는다).
 * ★이름으로 가르는 게 손목록 아닌가? 아니다 — 이건 **생성 주체**의 표식이고 그 접두사는
 *  self-growth 가 코드로 붙였다([[feedback_hand_maintained_lists]] 의 «판정 기준으로
 *  바꿀 수 있나» 에 대한 답: 이게 그 판정 기준이다).
 */
const KNOWN_BUCKETS = new Set(["user", "feedback", "project", "reference"]);
const memoryBucket = (name: string, type: string): string =>
  name.startsWith("feedback_growth_") || name.startsWith("growth_")
    ? "auto"
    : KNOWN_BUCKETS.has(type)
      ? type
      : "other";

/**
 * 종류별 몫 — 총량 대비 비중으로 푼다(캡을 바꿔도 비례해서 따라간다).
 *
 * ★`user`(사람 사실)에 **넉넉히** 준다: 지금 894B 인데 10%(4KB)를 준다. 작아서 비용이
 *  없고, 잘리면 사용자가 **매 문장에서 겪는다**(호칭·말투). 남는 몫은 놀아도 된다.
 * ★`auto`(자동생성)는 **10% 로 묶는다**: 지금 5.3KB(15.8%)로 이미 넘고 상위 1~3위를
 *  차지하고 있다. 여기를 안 묶으면 나머지 조치가 다 무의미하다.
 * ★모르는 type 은 `other` 로 모아 받는다 — 새 type 이 생겨도 **0이 되지 않는다**(그러면
 *  그 종류가 통째로 사라진다).
 */
const memoryTypeBudgets = (total: number): Map<string, number> => {
  // ★합이 1.0 이다. `type` 은 DB 가 `CHECK (type IN ('user','feedback','project','reference'))`
  //  로 막고 있어 다섯 버킷(넷 + auto)이 전부다 — 처음엔 `other` 에 6% 를 뒀는데 **도달할
  //  수 없는 몫**이었다(검사가 그 타입을 못 만들어서 드러났다). 안 쓰는 자리에 예산을 두면
  //  그만큼 쓰는 자리가 줄어든다.
  //  ★그래도 `other` 자체는 남긴다(아래 0.02) — 미래에 type 이 늘면 **0이 되어 그 종류가
  //   통째로 사라지는** 게 최악이다. 몫이 작은 건 되돌릴 수 있지만 사라지는 건 조용하다.
  const share: Record<string, number> = {
    user: 0.1,
    feedback: 0.34,
    project: 0.34,
    reference: 0.1,
    auto: 0.1,
    other: 0.02,
  };
  const out = new Map<string, number>();
  for (const [k, v] of Object.entries(share)) out.set(k, Math.floor(total * v));
  return out;
};

export const listMemoriesForIndex = (
  maxBytes: number,
): { lines: string[]; total: number; truncated: number; cutNames: Set<string> } => {
  const db = requireDb("listMemoriesForIndex");
  // 인덱스 티어링(계약 §3.2): archived_at IS NULL — 아카이브분은 always-on 핫셋에서
  // 제외(FTS/searchMemories 로는 여전히 도달, §3.3 무변경).
  // ★hot-first 정렬 (2026-08-11). 종전엔 `updated_at DESC` — **최근에 고친 것**이 남고
  //  오래 안 건드린 것이 잘렸다. 그런데 남아야 할 것은 *최근에 고친 것*이 아니라
  //  **자주 쓰이는 것**이다. 실측: 82회 읽힌 리포트 시각 선호와 69회 읽힌 뉴스 선호가
  //  6월 갱신이라는 이유로 잘려 나갔고, 0회짜리 사실들이 더 최근이라 실렸다.
  //  (위 bumpAccess 주석이 예고한 "미래 hot-first 정렬" 이 여기다 — 그때는 전량 0이라
  //   미뤘고, 지금은 169건 중 163건이 읽힌 기록을 갖는다.)
  //
  //  동률·미사용분은 `updated_at DESC` 로 갈라 종전 동작을 유지한다(신규 메모리가
  //  0회라고 맨 뒤로 밀리지 않게 — 방금 적은 것은 곧 쓰인다).
  const rows = db
    .prepare(
      `SELECT type, name, description
       FROM memories
       WHERE archived_at IS NULL
       ORDER BY access_count DESC, updated_at DESC`,
    )
    .all() as Pick<MemoryRow, "type" | "name" | "description">[];

  // ★**고르기는 hot-first, 내보내기는 안정 순서** (2026-09-02).
  //  이 인덱스는 이제 **시스템 채널(프리픽스 캐시)** 에 실린다. 그런데 위 정렬은
  //  `access_count DESC` 라, `read_memory` 를 한 번 부를 때마다 카운트가 올라 **순서가
  //  바뀌고 텍스트가 바뀐다** — 캐시가 메모리를 읽는 족족 깨진다(실측: 인덱스 내용 자체가
  //  바뀌는 사건은 하루 1.7회인데, 읽기는 그보다 훨씬 잦다).
  //  ★hot-first 의 목적은 **캡에서 무엇이 살아남느냐**이지 화면 순서가 아니다
  //   (2026-08-11 주석: "82회 읽힌 것이 6월 갱신이라는 이유로 잘려 나갔다"). 그래서 자르는
  //   판정은 그대로 두고, 살아남은 것만 **이름순**으로 내보낸다 — 선택은 안 바뀌고
  //   텍스트만 안정된다. 둘 다 지킨다.
  // ★**종류마다 자기 몫이 있다** (2026-09-02). 종전엔 한 통에 넣고 hot-first 로 잘라서,
  //  한 종류가 다른 종류를 통째로 밀어냈다. 실측이 선명했다:
  //   1~3위 = 기계가 만든 `feedback_growth_*`(455/450/309) · 「정태님」 = **193위/197건**
  //   `user`(사람 사실) 10건은 인덱스의 **2.7%** 인데 순위는 20위·193위로 흩어져 있었다
  //  ★한 통에서 빈도로 줄 세우면 **기계 생성물이 사람 사실을 이긴다** — 기계는 매 턴
  //   돌며 자기가 쓴 것을 자기가 읽으니까. 순서를 바꿔 풀 문제가 아니라 **자리를 나눠야**
  //   하는 문제다([[feedback_external_things_own_their_unit]] 와 같은 결).
  //  ★몫은 **비율이 아니라 바이트**다 — 비율이면 한 종류가 폭증할 때 남의 몫도 같이 흔들린다.
  //  ★남은 몫은 **재분배하지 않는다.** 그러면 «자동생성이 남은 자리를 다 먹는» 옛 상태로
  //   돌아간다. 덜 쓰는 종류의 여유는 그 종류의 성장 여지로 남긴다.
  // ★**전부 들어가면 전부 싣는다** (2026-09-26). 몫은 캡을 **넘칠 때** 누가 밀려날지 정하는
  //  보호 장치다 — 전체가 캡 안이면 밀려날 것이 없는데도 몫이 경계를 만들어 33건(22%)이 빠졌고,
  //  그 경계의 선택이 `access_count` 로 정해져 **메모리를 읽기만 해도** 인덱스 글이 바뀌었다.
  //  시스템 채널이라 그때마다 Claude 캐시가 대화 이력째 깨졌다(실측 14일: 대화 첫 요청이 4만
  //  부근에서 끊긴 12회 = 대화 캐시 생성의 48%). 넘칠 때의 보호(기계 생성물이 사람 사실을 밀어내지
  //  않게)는 그대로다.
  const lineOf = (r: Pick<MemoryRow, "type" | "name" | "description">) => `- [${r.type}] ${r.name}: ${r.description}`;
  const allBytes = rows.reduce((n, r) => n + Buffer.byteLength(lineOf(r), "utf8") + 1, 0);
  const budget = memoryTypeBudgets(maxBytes);
  const used = new Map<string, number>();
  const picked: Pick<MemoryRow, "type" | "name" | "description">[] = allBytes <= maxBytes ? rows.slice() : [];
  let bytes = 0;
  let truncated = 0;
  for (const r of allBytes <= maxBytes ? [] : rows) {
    const line = `- [${r.type}] ${r.name}: ${r.description}`;
    const lineBytes = Buffer.byteLength(line, "utf8") + 1; // +\n
    const bucket = memoryBucket(r.name, r.type);
    const cap = budget.get(bucket) ?? 0;
    const u = used.get(bucket) ?? 0;
    // ★**몫이 비었으면 첫 항목은 무조건 들인다** (2026-09-02, 검사가 잡았다).
    //  안 그러면 «항목 하나가 자기 몫보다 큰» 종류는 **통째로 0** 이 된다 — 중요도와
    //  무관하게 영영 안 보이고, 그건 몫을 나눈 목적(한 종류가 사라지지 않게)과 정반대다.
    //  총량 상한은 아래에서 여전히 지킨다.
    if (u > 0 && u + lineBytes > cap) continue; // 이 종류의 몫이 찼다 — 다음 것을 본다
    if (bytes + lineBytes > maxBytes) break; // 총량 상한(안전망)
    picked.push(r);
    used.set(bucket, u + lineBytes);
    bytes += lineBytes;
  }
  truncated = rows.length - picked.length;
  const lines = picked
    .slice()
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((r) => `- [${r.type}] ${r.name}: ${r.description}`);
  // ★**잘린 이름**도 함께 낸다 (2026-09-02) — 캡의 «피해» 를 재려면 이게 필요하다.
  //  종전 실측은 전부 **저장 쪽**(건수·바이트·증가율)이었고 «잘려서 실제로 놓친 적이
  //  있나» 를 세는 숫자가 **하나도 없었다**. 캐시 용어로 miss cost 를 안 재고 eviction
  //  정책을 튜닝하고 있었던 것이다. 여기서 한 번 계산하는 김에 내보낸다(추가 질의 0).
  const kept = new Set(picked.map((r) => r.name));
  const cutNames = new Set(rows.filter((r) => !kept.has(r.name)).map((r) => r.name));
  return { lines, total: rows.length, truncated, cutNames };
};

// 쿼리 → 단어별 연속 3-그램 집합(FTS5 trigram tokenizer 단위). 공백/구두점으로 단어 분리
// 후 각 단어 *안에서만* 슬라이딩(공백 넘는 트라이그램=노이즈 방지). <3자 단어는 skip
// (trigram 이 못 매치). 중복 제거 + 상한(쿼리 크기 바운드).
// ★배경: 예전엔 쿼리 전체를 한 phrase 로 quote → 문장 전체가 연속으로 나와야만 매치돼
//  대화체 입력에 사실상 0건이었다(실증). 트라이그램 OR 은 부분·조사(스케줄"이" → "스케줄"
//  트라이그램)까지 회수(실증 0→다수). bm25 가 흔한 트라이그램(낮은 IDF)을 자연 down-weight.
// ★글자는 **코드 포인트**로 센다 (2026-12-19) — FTS5 trigram 이 그렇게 센다. UTF-16 단위로 자르면 보충 평면 글자
//  (일부 한자·이모지)가 반으로 갈려 그 낱말의 그램이 아무것과도 안 맞았다(재현: «𠮷野家» 0건).
const QUERY_TRIGRAM_CAP = 64;
// 질의를 낱말로 가르는 곳은 여기 하나다 — 긴 낱말(3-그램 → FTS)과 짧은 낱말(이름·설명 직접 일치)이 같은 조각에서 나온다.
//  · `#`·`+` 는 조각에 남긴다(C# ≠ C++). 긴 낱말은 종전대로 그 둘에서도 갈라 세 글자 이상인 것만 쓴다.
//  · 세 글자 이상인지는 조각을 감싼 문장부호(종결·인용·괄호 — «「UI」»·«무기。»)와 앞의 `#`(«#버그»)를 벗기고 센다.
//    친 그대로와 합성형(NFC) 둘 다로 센다 — 분해형으로 친 두 글자가 긴 낱말로 새지 않는다.
//  · 벗긴 것에 긴 낱말이 있으면 그 조각은 **친 그대로** 그램이 된다(종전과 같은 그램 — «「壱弐参」» 의 괄호도 그램에 남는다).
//    없으면 벗긴 것이 짧은 낱말이다. 글자·숫자가 없으면(기호뿐) 낱말이 아니다.
const WRAP_HEAD = /^[#\p{Terminal_Punctuation}\p{Quotation_Mark}\p{Ps}\p{Pe}\p{Pi}\p{Pf}]$/u;
const WRAP_TAIL = /^[\p{Terminal_Punctuation}\p{Quotation_Mark}\p{Ps}\p{Pe}\p{Pi}\p{Pf}]$/u;
const isLongWord = (w: string): boolean => Math.min(Array.from(w).length, Array.from(w.normalize("NFC")).length) >= 3;
const splitQuery = (q: string): { long: string[][]; short: string[] } => {
  const long: string[][] = [];
  const short: string[] = [];
  for (const raw of q.split(/[\s,.;:!?()[\]{}"'`~/\\|@$%^&*=<>·…\n\t-]+/u)) {
    const chars = Array.from(raw);
    let from = 0;
    let to = chars.length;
    while (from < to && WRAP_HEAD.test(chars[from]!)) from += 1;
    while (to > from && WRAP_TAIL.test(chars[to - 1]!)) to -= 1;
    const piece = chars.slice(from, to).join("");
    if (piece.split(/[#+]+/u).some(isLongWord)) {
      for (const w of raw.split(/[#+]+/u)) if (isLongWord(w)) long.push(Array.from(w));
    } else if (/[\p{L}\p{N}]/u.test(piece)) short.push(piece);
  }
  return { long, short };
};
const wordsToTrigrams = (words: readonly string[][]): string[] => {
  const seen = new Set<string>();
  for (const w of words) {
    for (let i = 0; i + 3 <= w.length; i++) {
      seen.add(w.slice(i, i + 3).join(""));
      if (seen.size >= QUERY_TRIGRAM_CAP) return [...seen];
    }
  }
  return [...seen];
};

// ─── 짧은 낱말 (2026-12-19) ─────────────────────────────────────────────────
// 그램이 하나도 안 나오는 낱말(«무기»·«UI»·«C#»·«剣»)은 위 경로에서 통째로 사라진다 — 단독이면 0건이고,
// 긴 낱말과 섞이면 «Editor UI» 와 «Editor AI» 가 같은 질의가 됐다. 그런 낱말만 **이름·설명**에서 직접 찾는다
// (본문은 보지 않는다 · 색인·저장 원문 그대로).
//  · 일치는 **낱말 경계**에서만 센다(앞뒤가 글자·숫자가 아닌 자리) — «UI» 가 build 에, «R» 이 모든 r 에 걸리지 않는다.
//  · 단, 대소문자가 없는 글자(Unicode Lo·Lm — 한글·한자·가나 등)로만 된 두 글자 이상 낱말은 어디에 있든 센다.
//    붙여 쓰거나 조사·접사가 붙는 표기(«사신의»·«用户偏好»)를 찾기 위해서다. 언어 목록이 아니라 글자 속성으로 가른다
//    (같은 속성의 띄어 쓰는 문자 — 아랍 문자 등 — 도 부분 일치가 된다. 알려 둔 한계다).
//  · 비교는 양쪽을 NFC·소문자로 맞춘다(저장 원문은 그대로).
const SHORT_TERM_CAP = 16;
const foldForMatch = (s: string): string => s.normalize("NFC").toLowerCase();
const WORD_CHAR_AT_START = /^[\p{L}\p{N}\p{M}]/u;
const WORD_CHAR_AT_END = /[\p{L}\p{N}\p{M}]$/u;
const shortTermMatcher = (term: string): ((text: string) => boolean) => {
  if (Array.from(term).length >= 2 && /^[\p{Lo}\p{Lm}\p{M}]+$/u.test(term)) return (text) => text.includes(term);
  const guardBefore = WORD_CHAR_AT_START.test(term);
  const guardAfter = WORD_CHAR_AT_END.test(term);
  return (text) => {
    for (let at = text.indexOf(term); at >= 0; at = text.indexOf(term, at + 1)) {
      const joinedBefore = guardBefore && WORD_CHAR_AT_END.test(text.slice(0, at));
      const joinedAfter = guardAfter && WORD_CHAR_AT_START.test(text.slice(at + term.length));
      if (!joinedBefore && !joinedAfter) return true;
    }
    return false;
  };
};

/**
 * 짧은 낱말이 걸린 행 — 행마다 «그 낱말이 몇 행에 걸렸나» 를 **드문 것부터** 늘어놓는다.
 * 비교는 앞에서부터 한다(`byRarity`): 가장 드문 낱말이 걸린 행이 먼저고, 같으면 다음 낱말이 가른다. 점수로 더하지 않는다 —
 * 더하면 흔한 낱말 여럿(«we»·«on»·«to»)이 드문 낱말 하나(«C#»)를 이긴다. 불용어 목록이 없다.
 */
const shortTermHits = (
  heads: readonly { id: number; text: string }[],
  terms: readonly string[],
): Map<number, number[]> => {
  const hit = new Map<number, number[]>();
  for (const term of terms) {
    const matches = shortTermMatcher(term);
    const rows = heads.filter((h) => matches(h.text));
    for (const h of rows) hit.set(h.id, [...(hit.get(h.id) ?? []), rows.length]);
  }
  for (const counts of hit.values()) counts.sort((x, y) => x - y);
  return hit;
};
const byRarity = (a: readonly number[], b: readonly number[]): number => {
  for (let i = 0; i < Math.max(a.length, b.length); i += 1) {
    const d = (a[i] ?? Infinity) - (b[i] ?? Infinity);
    if (d !== 0) return d;
  }
  return 0;
};

/**
 * 검색 결과 합치기 — **살아 있는 것이 아카이브에 밀리지 않는다** (2026-09-06).
 *
 * 정책이 «정리는 아카이브지 삭제가 아니다» 이므로 아카이브는 **단조 증가**한다. 그런데
 * 검색은 아카이브를 포함하고(그게 도달 경로다), 이 검색을 `retrieveContext` 가 **매 턴**
 * 부른다. 그대로 두면 언젠가 상위 칸을 옛것이 먹고 **모델이 매 턴 옛것을 본다.**
 *
 * ★«언제» 는 사용자마다 다르다 — 한 기계에서 관측한 여유는 근거가 못 된다. 그래서
 *  임계를 지켜보지 않고 **불변식**으로 막는다:
 *   ① 아카이브는 live 가 **안 쓴 칸**만 채운다(살아 있는 것이 절대 안 밀린다).
 *   ② 아카이브가 매칭되면 **최소 한 칸**은 준다(도달 경로가 죽지 않는다).
 *  ②의 «1» 은 «0 이 아니다» 라는 뜻이고, 그때 밀리는 것은 live 중 **가장 약한 매칭**이다.
 */
export const mergeSearchHits = <T>(
  live: readonly T[],
  archived: readonly T[],
  limit: number,
): T[] => {
  if (limit <= 0) return [];
  const room = Math.max(0, limit - live.length);
  if (archived.length === 0) return live.slice(0, limit);
  if (room > 0) return [...live.slice(0, limit), ...archived.slice(0, room)];
  // live 가 칸을 다 썼다 — 그래도 아카이브 한 칸은 남긴다(가장 약한 live 를 내린다).
  return [...live.slice(0, Math.max(0, limit - 1)), ...archived.slice(0, Math.min(1, limit))];
};

export const searchMemories = (
  query: string,
  limit = 10,
  opts?: {
    /**
     * 아카이브분도 찾을까. **기본 false** — `listMemories` 와 **같은 말·같은 기본값**이다.
     *
     * ★기본을 «제외» 로 둔 이유 (2026-09-06 정태님 지적): *"매 턴 검색에 아카이브한 게
     *  나올 이유가 있나."* 없다 — 실행으로 확인했다. 아카이브는 검색으로 **찾히기만 하고
     *  스스로 인덱스로 돌아오지 않는다**(되돌리는 길은 사람이 `restore` 하는 것 하나).
     *  그러니 매 턴 자동 검색(`retrieveContext`)에 섞으면 **돌아오지도 않는데 자리만 먹고**,
     *  «인덱스에서 내린다» 는 결정을 반쯤 무른다.
     * ★그래서 **찾는 쪽이 옵트인**한다 — 새 자동 호출자가 깜빡하면 «안 나온다»(눈에 보임)
     *  가 되고, «옛것이 매 턴 실린다»(안 보임) 는 안 된다. 틀리는 방향을 고른 것이다.
     */
    includeArchived?: boolean;
  },
): Memory[] => {
  const db = requireDb("searchMemories");
  const trimmed = query.trim();
  if (trimmed === "") return [];

  // FTS5 MATCH against description+body+name; bm25 ascending = best first.
  // 트라이그램 OR (위 wordsToTrigrams). 각 그램을 quote 해 FTS5 문법문자 중화.
  const words = splitQuery(trimmed);
  const grams = wordsToTrigrams(words.long);
  const shortTerms = [...new Set(words.short.map(foldForMatch))].slice(0, SHORT_TERM_CAP);
  if (grams.length === 0 && shortTerms.length === 0) return [];
  const matchExpr = grams
    .map((g) => `"${g.replace(/"/g, '""')}"`)
    .join(" OR ");
  // ★아카이브도 계속 검색된다(계약 §3.3) — always-on 에서 밀린 콜드 메모리의 도달 경로다.
  //  **그런데 그것만으로는 오래 못 간다** (2026-09-06 정태님 지적으로 보강).
  //
  //  이 함수는 `retrieveContext` 가 **매 턴** 부른다. 아카이브는 정리할수록 늘고
  //  (정책이 «지우지 않는다» 이므로 단조 증가한다) 지우지도 않으므로, 언젠가 상위 N칸을
  //  아카이브가 먹는다 = **모델이 매 턴 옛것을 본다.** 실측(2026-09-06 이 기계): 230건 중
  //  아카이브 53건이고 어휘 넷으로 재보니 매칭에 아카이브 0건 — **지금은** 여유가 있다.
  //  ★그런데 «언제 그 날이 오나» 는 사용자마다 다르다. 한 대에서 관측한 여유를 근거로
  //   두면, 다른 사용자에게는 이미 온 뒤다. 그래서 **임계를 지켜보지 않고 구조로 막는다.**
  //
  //  불변식 둘 (`mergeSearchHits` 가 정본):
  //   ① **살아 있는 것이 아카이브에 밀리지 않는다** — 아카이브는 live 가 안 쓴 칸만 채운다.
  //   ② **아카이브가 매칭되면 최소 한 칸은 준다** — 안 그러면 «검색으로 계속 찾힌다» 는
  //      아카이브의 존재 이유가 live 가 많아지는 순간 조용히 죽는다.
  //  ★상수는 «1» 하나이고 그건 «0 이 아니다» 라는 뜻이다 — 직감으로 고른 임계가 아니다.
  const pickLong = (archived: boolean, n: number): MemoryRow[] =>
    grams.length === 0
      ? []
      : (db
          .prepare(
            `SELECT m.id, m.type, m.name, m.description, m.body, m.created_at, m.updated_at
             FROM memories_fts f
             JOIN memories m ON m.id = f.rowid
             WHERE memories_fts MATCH ?
               AND m.archived_at IS ${archived ? "NOT NULL" : "NULL"}
             ORDER BY bm25(memories_fts)
             LIMIT ?`,
          )
          .all(matchExpr, n) as MemoryRow[]);
  // ★짧은 낱말이 있을 때만 타는 길 (2026-12-19). **종전 FTS 줄에서 바뀌는 것은 많아야 끝 행 하나다.**
  //  · 고르는 행 ①: 짧은 낱말이 걸린 행 가운데 이름·설명에 질의 그램(긴 낱말)을 가장 많이 가진 것 — «Editor UI» 의 UI 쪽.
  //    고르는 행 ②: 가장 드문 짧은 낱말이 걸린 것 — «scheduler notification C#» 의 C# 쪽(긴 낱말이 군말일 때의 길).
  //    둘은 서로를 대신하지 못한다: ①만 보면 군말 긴 낱말이 C# 을 가리고, ②만 보면 우연히 드문 군말(«OK»)이 UI 를 가린다.
  //    동률은 긴 낱말의 FTS 순서(한도와 무관한 전체 순서 — 본문으로 걸린 것도 센다) → 최근 고친 것 순이다.
  //  · **줄 밖에서 드는 행은 하나뿐이다**(①이 줄 밖이면 ①, 아니면 ②). 줄이 찼으면 그 행은 FTS 줄의 끝 행과 자리를 바꾼다 —
  //    짧은 낱말이 군말(«we»·«on»)이어도, 몇 개여도 종전 줄의 나머지는 전부 남는다.
  //    끝 행이 1위이거나(한도 1) 고른 행이면 들이지 않는다 — 고른 행이 다른 고른 행에 밀려 나가지 않는다.
  //  · 순서: 결과에 남은 고른 행(①, ②)이 앞이고 FTS 줄의 나머지가 뒤따른다.
  //    보관분만 다르다 — 합칠 때 보관분은 한 칸뿐일 수 있고 그 칸은 줄의 맨 앞이라, 순서가 곧 «무엇이 실리나» 다.
  //    그래서 보관분에서는 이름·설명의 질의 그램(긴 낱말)이 FTS 1위가 가진 것(이름·설명·본문)보다 적지 않은 고른 행만 앞에 서고,
  //    그 밖의 고른 행은 FTS 1위 바로 뒤다(제가 1위면 그대로 1위): 같은 긴 낱말을 가진 두 행(«Editor WX»·«Editor WY»)은
  //    짧은 낱말에 따라 갈리고, 군말(«we»)이 걸렸을 뿐 긴 낱말은 없거나 우연히 조금 겹친 행은 긴 낱말의 정답을 못 넘는다.
  //  · FTS 줄이 한도보다 짧으면 남는 칸은 짧은 낱말로 찾은 나머지 행이 ②의 순서로 채운다(짧은 낱말뿐인 질의는 전부 이 줄).
  //  · 두 경로의 점수는 단위가 달라 섞지 않는다(경위는 작업 기록 참조).
  const pickWithShortTerms = (archived: boolean, n: number): MemoryRow[] => {
    const long = pickLong(archived, n);
    const heads = (
      db
        .prepare(
          `SELECT id, name, description, updated_at FROM memories WHERE archived_at IS ${archived ? "NOT NULL" : "NULL"}`,
        )
        .all() as { id: number; name: string; description: string; updated_at: number }[]
    ).map((h) => ({ id: h.id, text: foldForMatch(`${h.name} ${h.description}`), updatedAt: h.updated_at }));
    const hit = shortTermHits(heads, shortTerms);
    if (hit.size === 0) return long;
    const folded = grams.map(foldForMatch);
    const inLine = new Set(long.map((r) => r.id));
    const ftsOrder = new Map<number, number>();
    if (grams.length > 0) {
      const ids = db
        .prepare(
`SELECT rowid AS id FROM memories_fts WHERE memories_fts MATCH ? ORDER BY bm25(memories_fts)`
        )
        .all(matchExpr) as { id: number }[];
      ids.forEach((r, i) => ftsOrder.set(r.id, i));
    }
    type Cand = { id: number; counts: number[]; overlap: number; outside: number; fts: number; updatedAt: number };
    const cands: Cand[] = heads
      .filter((h) => hit.has(h.id))
      .map((h) => ({
        id: h.id,
        counts: hit.get(h.id)!,
        overlap: folded.filter((g) => h.text.includes(g)).length,
        outside: inLine.has(h.id) ? 0 : 1,
        fts: ftsOrder.get(h.id) ?? Number.MAX_SAFE_INTEGER,
        updatedAt: h.updatedAt,
      }));
    const tie = (x: Cand, y: Cand): number => x.fts - y.fts || y.updatedAt - x.updatedAt || x.id - y.id;
    const byTerm = [...cands].sort((x, y) => byRarity(x.counts, y.counts) || tie(x, y));
    const byTopic = [...cands].sort((x, y) => y.overlap - x.overlap || byRarity(x.counts, y.counts) || tie(x, y));
    const picks = [...new Set([byTopic[0]!, byTerm[0]!])];
    const full = long.length >= n;
    const last = long[long.length - 1];
    const lastStays = last !== undefined && (long.length === 1 || picks.some((c) => c.id === last.id));
    const entering = full && lastStays ? undefined : picks.find((c) => c.outside === 1);
    const line = entering !== undefined && full ? long.slice(0, -1) : long;
    const chosen = picks.filter((c) => c === entering || c.outside === 0);
    const top = line[0];
    const topText = top === undefined ? "" : foldForMatch(`${top.name} ${top.description} ${top.body}`);
    const topOverlap = folded.filter((g) => topText.includes(g)).length;
    // 겹침 0 은 앞에 서지 못한다 — 1위의 겹침이 0 으로 세어질 때가 있다(FTS 와 이 비교의 글자 접기가 다르다: 어말 시그마 · 분해형).
    const ahead = chosen.filter((c) => !archived || c.id === top?.id || (c.overlap > 0 && c.overlap >= topOverlap));
    const behind = chosen.filter((c) => !ahead.includes(c));
    const row = db.prepare(
      `SELECT id, type, name, description, body, created_at, updated_at FROM memories WHERE id = ?`,
    );
    const fetch = (cs: readonly { id: number }[]): MemoryRow[] => cs.map((c) => row.get(c.id) as MemoryRow);
    const others = line.filter((r) => !chosen.some((c) => c.id === r.id));
    const topRow = others.filter((r) => r.id === top?.id);
    const main = [...fetch(ahead), ...topRow, ...fetch(behind), ...others.filter((r) => r.id !== top?.id)];
    const have = new Set(main.map((r) => r.id));
    return [...main, ...fetch(byTerm.filter((c) => !have.has(c.id)).slice(0, n - main.length))];
  };
  const pick = (archived: boolean, n: number): MemoryRow[] =>
    n <= 0 ? [] : shortTerms.length > 0 ? pickWithShortTerms(archived, n) : pickLong(archived, n);
  const rows =
    opts?.includeArchived === true
      ? mergeSearchHits(pick(false, limit), pick(true, limit), limit)
      : pick(false, limit);
  // ★검색 히트는 **세지도 쓰지도 않는다** — 낱말로 도달했다는 건 인덱스 상주가 필요 없다는 증거다(위 `bumpAccess` 옆 주석).
  return rows.map(rowToMemory);
};

export const listMemories = (opts?: {
  type?: MemoryType;
  limit?: number;
  orderBy?: "updated" | "created";
  /**
   * true 면 archived_at 필터를 생략(아카이브분 포함) — unarchive 후보 탐색·유지보수용.
   * 기본(false/미지정) = archived_at IS NULL 만(계약 §3.5). ★중요: `retrieveContext`
   * 의 `recent`(ALWAYS_RECENT_MEMS) 가 이 기본을 쓴다 — 필터 없으면 방금 아카이브한
   * 항목이 always-on 스니펫에 계속 떠 아카이브가 무효화된다(gotcha, 계약 §3.5).
   */
  includeArchived?: boolean;
}): Memory[] => {
  const db = requireDb("listMemories");
  const limit = opts?.limit ?? 50;
  const orderCol = opts?.orderBy === "created" ? "created_at" : "updated_at";
  const archivedCond =
    opts?.includeArchived === true ? "" : "AND archived_at IS NULL";

  if (opts?.type !== undefined) {
    const rows = db
      .prepare(
        `SELECT id, type, name, description, body, created_at, updated_at
         FROM memories WHERE type = ? ${archivedCond}
         ORDER BY ${orderCol} DESC LIMIT ?`,
      )
      .all(opts.type, limit) as MemoryRow[];
    return rows.map(rowToMemory);
  }
  const rows = db
    .prepare(
      `SELECT id, type, name, description, body, created_at, updated_at
       FROM memories
       WHERE 1=1 ${archivedCond}
       ORDER BY ${orderCol} DESC LIMIT ?`,
    )
    .all(limit) as MemoryRow[];
  return rows.map(rowToMemory);
};

// ─── 아카이브/되돌리기 (비파괴·가역 — 계약 §3.7) ─────────────────────────────
// archived_at 스탬프만 UPDATE. ★updated_at 은 건드리지 않는다 — 아카이브가 recency
// 를 흔들면 unarchive 시 부당하게 최상단 점프(계약 명문). updateMemory 재사용 금지
// (그건 항상 updated_at 범프). 없는 name → undefined(no-op).
export const archiveMemory = (name: string): Memory | undefined => {
  const db = requireDb("archiveMemory");
  // ★**이미 내려간 것은 시각을 안 덮는다** (2026-09-06). 종전엔 조건 없이 재-스탬프해서,
  //  전량을 훑는 백필이 한 번 돌자 **46건의 «언제 내려갔나» 가 전부 그날로 덮였다**(실측).
  //  아카이브의 값은 «되돌릴 수 있다» 인데, 그 판단 재료인 시각을 정리 작업이 지운다.
  //  [[project_hotpath_bound_preserve_record]] 「정리≠삭제 · 레코드 보존」.
  //  ★부수 효과 하나 더: 반환값이 «실제로 내린 것» 만 뜻하게 돼, 호출부의 개수가
  //   «훑은 수» 가 아니라 «내린 수» 가 된다(로그가 사실을 말한다).
  const info = db
    .prepare(`UPDATE memories SET archived_at = ? WHERE name = ? AND archived_at IS NULL`)
    .run(Date.now(), name);
  if (info.changes === 0) return undefined;
  return getMemoryRaw(db, name);
};

export const unarchiveMemory = (name: string): Memory | undefined => {
  const db = requireDb("unarchiveMemory");
  const info = db
    .prepare(`UPDATE memories SET archived_at = NULL WHERE name = ?`)
    .run(name);
  if (info.changes === 0) return undefined;
  return getMemoryRaw(db, name);
};

// getMemory 는 access_count 를 증분하는 "read" 시맨틱(계약 §3.8) — archiveMemory/
// unarchiveMemory 는 관리 오퍼레이션이라 read 히트로 잡히면 안 됨. 원본 row 조회만
// 하는 내부 헬퍼로 분리(bumpAccess 미호출).
const getMemoryRaw = (
  db: ReturnType<typeof requireDb>,
  name: string,
): Memory | undefined => {
  const row = db
    .prepare(
      `SELECT id, type, name, description, body, created_at, updated_at
       FROM memories WHERE name = ?`,
    )
    .get(name) as MemoryRow | undefined;
  return row === undefined ? undefined : rowToMemory(row);
};

/**
 * **내려둔 것이 쌓였나** — 아카이브 건수와 그중 «한 번도 안 열린» 수 (2026-09-05).
 *
 * ★자가성장 산출물이 매 턴 인덱스에 실리는 걸 그만두면서(제안은 «한 번 닿으면 되는 것»),
 *  대신 필요한 게 **한 번의 도달**이다. `/status` 는 궁금할 때 언제나 있는 자리라
 *  알림처럼 배경 소음이 되지 않는다(백업 줄이 같은 이유로 여기 있다).
 * ★**플러그인 이름을 코어가 모른다** — 「아카이브됐고 안 읽힌 것」은 이름 없이 셀 수 있는
 *  성질이다(§0 단방향 불변식). 사용자가 정리해 내려둔 것도 같이 세지는데, 그것도 «쌓였다»
 *  라는 같은 질문의 답이라 섞여도 거짓이 아니다.
 * ★`access_count` 가 이 판정의 근거라 **세는 행위가 카운터를 올리면 안 된다** — 그래서
 *  멱등 검사는 `peekMemory` 를 쓴다(같은 날 고친 자기부풀림).
 */
export const countArchivedMemories = (): { total: number; unread: number } => {
  const db = requireDb("countArchivedMemories");
  const row = db
    .prepare(
      `SELECT COUNT(*) AS total, SUM(CASE WHEN access_count = 0 THEN 1 ELSE 0 END) AS unread
       FROM memories WHERE archived_at IS NOT NULL`,
    )
    .get() as { total: number; unread: number | null };
  return { total: row.total, unread: row.unread ?? 0 };
};

// ─── /status revamp: 메모리 총 개수 (contract §3.1) ──────────────────────────
// listMemories 는 limit 디폴트(50) 라 총수 부정확 → 전용 COUNT(*) getter.
export const countMemories = (): number => {
  const db = requireDb("countMemories");
  const row = db.prepare(`SELECT COUNT(*) AS n FROM memories`).get() as {
    n: number;
  };
  return row.n;
};

/**
 * name 이 주어진 SQL LIKE 패턴에 매칭하는 메모리 건수 — *제네릭* 유틸(패턴은 호출자가
 * 결정). maintenance.ts(runMaintenanceScan) 가 '%growth%' 로 옛 self-growth 자동메모리
 * 콜드 누적을 관측(P1 detect 전용, 읽기전용)하는 데 쓴다. 이 store 함수 자체는 어떤
 * 플러그인 이름도 모른다(§0 단방향 — 패턴 문자열은 core 정책 registry 가 데이터로 주입).
 */
export const countMemoriesByNamePattern = (likePattern: string): number => {
  const db = requireDb("countMemoriesByNamePattern");
  const row = db
    .prepare(`SELECT COUNT(*) AS n FROM memories WHERE name LIKE ?`)
    .get(likePattern) as { n: number };
  return row.n;
};

/** 관측용 — transcripts 총 건수(콜드 보존, 무한이 정상). maintenance_status 정보 표시. */
export const countTranscripts = (): number => {
  const db = requireDb("countTranscripts");
  const row = db.prepare(`SELECT COUNT(*) AS n FROM transcripts`).get() as {
    n: number;
  };
  return row.n;
};

// ─── §9 V2: transcript search (transcripts_fts) ─────────────────────────────
// V8 통합 — messages 테이블 폐기로 messages_fts 분기 제거. transcripts_fts 전용.
// source 는 "transcripts" 단일이지만 TranscriptHit 소비처(어댑터 prompt 포맷) 호환을
// 위해 필드는 보존.

export interface TranscriptHit {
  source: "transcripts";
  channel?: string;
  threadKey?: string;
  claudeSessionId?: string;
  ts: number;
  role: string;
  content: string;
  score: number;
}

interface TranscriptsHitRow {
  claude_session_id: string;
  ts: number;
  role: string;
  content: string;
  score: number;
}

export const searchTranscripts = (
  query: string,
  opts?: {
    channel?: ChannelName;
    threadKey?: string;
    claudeSessionId?: string;
    limit?: number;
  },
): TranscriptHit[] => {
  const db = requireDb("searchTranscripts");
  const trimmed = query.trim();
  if (trimmed === "") return [];

  const limit = opts?.limit ?? 10;
  const matchExpr = `"${trimmed.replace(/"/g, '""')}"`;
  const hits: TranscriptHit[] = [];

  // transcripts_fts. Filter by claude_session_id (or via transcript_index for channel/threadKey).
  const sql: string[] = [
    `SELECT t.claude_session_id, t.ts, t.role, t.content,
            bm25(transcripts_fts) AS score
       FROM transcripts_fts f
       JOIN transcripts t ON t.id = f.rowid`,
  ];
  const where: string[] = [`transcripts_fts MATCH ?`];
  const params: unknown[] = [matchExpr];

  if (opts?.claudeSessionId !== undefined) {
    where.push(`t.claude_session_id = ?`);
    params.push(opts.claudeSessionId);
  } else if (opts?.channel !== undefined || opts?.threadKey !== undefined) {
    // Restrict to sessions registered in transcript_index matching channel/threadKey.
    sql.push(
      `JOIN transcript_index ti ON ti.claude_session_id = t.claude_session_id`,
    );
    if (opts?.channel !== undefined) {
      where.push(`ti.channel = ?`);
      params.push(opts.channel);
    }
    if (opts?.threadKey !== undefined) {
      where.push(`ti.thread_key = ?`);
      params.push(opts.threadKey);
    }
  }
  sql.push(`WHERE ${where.join(" AND ")}`);
  sql.push(`ORDER BY score LIMIT ?`);
  params.push(limit);
  const rows = db.prepare(sql.join(" ")).all(...params) as TranscriptsHitRow[];
  for (const r of rows) {
    hits.push({
      source: "transcripts",
      claudeSessionId: r.claude_session_id,
      ts: r.ts,
      role: r.role,
      content: r.content,
      score: r.score,
    });
  }

  // Cap to limit (bm25 lower = better; already ORDER BY score).
  return hits.slice(0, limit);
};

// ─── V2: jsonl tail-append catch-up indexing (contract §3) ──────────────────

interface JsonlLineMessage {
  type?: string;
  uuid?: string;
  isSidechain?: boolean;
  role?: string;
  message?: { role?: string; content?: unknown };
  content?: unknown;
  timestamp?: string;
  ts?: number;
  /** SDK 가 압축하며 남긴 요약 — `user` 줄이지만 사용자의 말이 아니다. */
  isCompactSummary?: boolean;
  /** SDK 복제로 물려받은 줄. */
  forkedFrom?: unknown;
}

const flattenContent = (content: unknown): string => {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const block of content) {
      if (typeof block === "string") {
        parts.push(block);
        continue;
      }
      if (block !== null && typeof block === "object") {
        const b = block as { type?: string; text?: string };
        if (b.type === "text" && typeof b.text === "string") {
          parts.push(b.text);
        }
      }
    }
    return parts.join("\n");
  }
  return "";
};

/**
 * 한 줄 → 행 재료. `content` 가 빈 줄(생각만 있는 메시지 등)은 행을 안 만들지만 **대화 메시지 uuid** 는 돌려준다 — 적재 기록의
 *  «마지막으로 적재한 메시지 uuid» 는 행 유무와 무관하게 파일의 마지막 대화 메시지를 가리켜야 한다(메시지 지점 가지치기, 2026-10-15).
 */
const parseJsonlLine = (
  line: string,
): { ts: number; role: string; content: string; messageUuid?: string } | undefined => {
  const trimmed = line.trim();
  if (trimmed === "") return undefined;
  let obj: JsonlLineMessage;
  try {
    obj = JSON.parse(trimmed) as JsonlLineMessage;
  } catch {
    return undefined;
  }
  // SDK jsonl lines vary: {type:'user'|'assistant', message:{role,content}}
  // or flat {role,content}. Be permissive.
  //  Claude 의 압축 요약은 역할 `compact` 로 둔다 — 다른 모델에 사용자의 말로 실리지 않게(`loadThreadHistoryWithIds`).
  const role = obj.isCompactSummary === true ? "compact" : obj.message?.role ?? obj.role ?? obj.type ?? "unknown";
  const rawContent = obj.message?.content ?? obj.content;
  const content = flattenContent(rawContent);
  // 대화 메시지 = 최상위(사이드체인 아님) user·assistant 줄.
  const messageUuid = (obj.type === "user" || obj.type === "assistant") && obj.isSidechain !== true && typeof obj.uuid === "string" ? obj.uuid : undefined;
  if (content === "") return messageUuid === undefined ? undefined : { ts: 0, role, content, messageUuid };
  const ts =
    typeof obj.ts === "number"
      ? obj.ts
      : typeof obj.timestamp === "string"
        ? Date.parse(obj.timestamp) || Date.now()
        : Date.now();
  return { ts, role, content, ...(messageUuid !== undefined ? { messageUuid } : {}) };
};

/**
 * V5 — 어댑터 무관 transcript INSERT. claude 외 어댑터 (codex-oauth·openai 등) 가
 * 매 turn 응답 직후 호출. claude 는 jsonl catch-up(indexJsonlIfNeeded) 으로 진실 소스
 * 유지 — 중복 방지 위해 claude 어댑터 호출자는 본 함수 사용 X.
 */
export const appendTranscript = (input: {
  claudeSessionId: string;
  role: string;
  content: string;
  ts?: number;
}): number | undefined => {
  if (input.content === "") return undefined;
  const db = requireDb("appendTranscript");
  // content_indexed — 조립 프리픽스가 있을 때만 채운다(없으면 NULL = 원문을 색인).
  // 원문(content)은 그대로 저장한다: 바꾸는 건 파생물인 색인뿐이다("정리 ≠ 삭제").
  const indexed = stripAssembledPrefix(input.content);
  const r = db.prepare(
    `INSERT INTO transcripts (claude_session_id, ts, role, content, content_indexed)
     VALUES (?, ?, ?, ?, ?)`,
  ).run(
    input.claudeSessionId,
    input.ts ?? Date.now(),
    input.role,
    input.content,
    indexed === input.content ? null : indexed,
  );
  // 행 id — 턴 간 도구 기억이 비서 답 행에 항목을 묶는 데 쓴다(turn_items).
  return Number(r.lastInsertRowid);
};

/**
 * **턴 간 도구 기억**(2026-09-27, docs/decisions/2026-09-27-codex-cross-turn-tool-memory.md) — 한 턴 안에 생긴
 * 도구 호출·출력·중간 발화의 **저장 모양**. 추론(암호문)·이미지는 이번 범위에서 영속화하지 않는다(설계 결정) —
 * 그래서 타입이 그 둘을 담을 자리를 두지 않는다. 생산자는 어댑터 `collectTurnItems` 하나다.
 */
export type CodexTurnItem =
  | { type: "function_call"; call_id: string; name: string; arguments: string; namespace?: string }
  /**
   * `ref` = 그 턴에 모델 입력에서 생략돼 실행 참조(`r<토큰>.<순번>`)를 받은 결과만(2026-11-19). 턴 뒤에도 같은 참조로 읽히게 남긴다.
   *  공급자 입력엔 실리지 않는다(되살리기가 뺀다).
   */
  | { type: "function_call_output"; ref?: string; call_id: string; output: string }
  | { type: "message"; role: "user" | "assistant"; text: string };

/**
 * Codex·OpenAI 한 턴의 기록을 **한 트랜잭션으로** 남긴다 — 사용자 행 · 비서 행 · 그 턴의 도구 항목 ·
 * 세션 색인. ★종전엔 넷이 따로 쓰여 중간 실패로 일부만 남을 수 있었다(아스트라 검토 2026-09-27):
 * 도구 항목만 남고 답 행이 없거나, 행은 있는데 색인이 없어 다음 턴이 못 읽는 상태.
 */
export const appendApiTurn = (input: {
  channel: ChannelName;
  threadKey: string;
  claudeSessionId: string;
  userContent: string;
  assistantContent: string;
  items?: readonly CodexTurnItem[];
  /** 그 턴에 실제로 보낸 사용자 메시지(휘발 블록 포함) — 발화 원문과 다를 때만 사용자 행에 묶는다(`CodexTurn.sent`). */
  userSent?: string;
}): void => {
  const db = requireDb("appendApiTurn");
  db.transaction(() => {
    const userId = appendTranscript({ claudeSessionId: input.claudeSessionId, role: "user", content: input.userContent });
    if (userId !== undefined && input.userSent !== undefined && input.userSent !== input.userContent) {
      const sent: CodexTurnItem = { type: "message", role: "user", text: input.userSent };
      db.prepare(`INSERT INTO turn_items (transcript_id, seq, item) VALUES (?, 0, ?)`).run(userId, JSON.stringify(sent));
    }
    // ★본문이 빈 비서 차례(선택지만 띄우고 끝난 턴, 2026-11-17)는 **도구 항목이 있을 때만** 그 그릇으로 행을 둔다 — Claude 기록의
    //  «글 없는 비서 차례 + 도구 사용» 과 같은 모양. 항목도 없으면 만들지 않는다(빈 행 강제 생성 아님). 이력 조립은 빈 글 메시지를 내지 않는다.
    const assistantId = input.assistantContent === "" && input.items !== undefined && input.items.length > 0
      ? Number(db.prepare(`INSERT INTO transcripts (claude_session_id, ts, role, content, content_indexed) VALUES (?, ?, 'assistant', '', NULL)`)
        .run(input.claudeSessionId, Date.now()).lastInsertRowid)
      : appendTranscript({ claudeSessionId: input.claudeSessionId, role: "assistant", content: input.assistantContent });
    if (assistantId !== undefined && input.items !== undefined && input.items.length > 0) {
      const ins = db.prepare(`INSERT INTO turn_items (transcript_id, seq, item) VALUES (?, ?, ?)`);
      input.items.forEach((it, i) => ins.run(assistantId, i, JSON.stringify(it)));
    }
    indexCodexTurn({ channel: input.channel, threadKey: input.threadKey, claudeSessionId: input.claudeSessionId });
  })();
};

/** 메모리가 더해지거나 고쳐지거나 지워지면 달라지는 값 — 읽기만 해서는 그대로다. */
export const memoriesStamp = (): string => {
  const r = requireDb("memoriesStamp").prepare(`SELECT COUNT(*) AS n, COALESCE(SUM(updated_at), 0) AS t FROM memories`).get() as { n: number; t: number };
  return `${r.n}:${r.t}`;
};

/** `appendApiTurn` 한 번이 남긴 사용자·비서 행의 id(저장 순서) — 그 턴이 기록의 어디에 있는지 본다. */
export const apiTurnRowIds = (claudeSessionId: string): number[] =>
  (requireDb("apiTurnRowIds")
    .prepare(`SELECT id FROM transcripts WHERE claude_session_id = ? AND role IN ('user', 'assistant') ORDER BY id`)
    .all(claudeSessionId) as { id: number }[]).map((r) => r.id);

export const indexJsonlIfNeeded = (input: {
  channel: ChannelName;
  threadKey: string;
  claudeSessionId: string;
  jsonlPath: string;
}): { lines: number } => {
  const db = requireDb("indexJsonlIfNeeded");
  const { channel, threadKey, claudeSessionId, jsonlPath } = input;

  if (!fs.existsSync(jsonlPath)) return { lines: 0 };

  const idxRow = db
    .prepare(
      `SELECT lines_indexed, bytes_indexed FROM transcript_index
       WHERE channel = ? AND thread_key = ? AND claude_session_id = ?`,
    )
    .get(channel, threadKey, claudeSessionId) as
    | { lines_indexed: number; bytes_indexed: number | null }
    | undefined;
  const offset = idxRow?.lines_indexed ?? 0;

  // ★꼬리만 읽는다 (2026-08-01 A4a). 종전엔 새 줄 몇 개를 얻으려고 **매 claude 턴마다
  //  파일 전체**를 동기로 읽었다 — 라이브 19.7MB 실측 47ms 이벤트루프 정지 + 270MB 피크
  //  RSS(꼬리만 = 0.7ms/42MB, 67배). 상시 데몬이 매 턴 그만큼 멎으면 텔레그램·SSE·
  //  스케줄러가 같이 멎는다. 세션이 길수록 선형으로 나빠지고 상한이 없었다.
  //
  //  bytes_indexed = "여기까지 읽었다"는 바이트 위치. 전체 재읽기로 되돌아가는 경우:
  //   ①레거시 행(NULL) ②파일이 그 위치보다 **작아졌을 때**(회전·절단·다른 세션 재사용).
  //  둘 다 한 번만 비싸고, 그 뒤로는 꼬리만 읽는다.
  const size = fs.statSync(jsonlPath).size;
  const from = idxRow?.bytes_indexed ?? null;
  // 파일이 기억한 위치보다 **작아졌다** = 절단·회전·세션 id 재사용. 이때 줄 오프셋도
  // 의미를 잃는다(다른 내용 스트림이다) → 통째로 다시 색인한다. 중복 행이 생길 수는
  // 있어도 **유실은 없다**(보존 > 정리 — 중복은 보이지만 유실은 안 보인다).
  const shrank = from !== null && from > size;
  const tailOnly = from !== null && !shrank;
  let raw: string;
  let baseBytes: number;
  if (tailOnly) {
    if (from === size) return { lines: 0 }; // 자란 게 없다 — 파일을 열지도 않는다.
    const fd = fs.openSync(jsonlPath, "r");
    try {
      const buf = Buffer.allocUnsafe(size - from);
      fs.readSync(fd, buf, 0, buf.length, from);
      raw = buf.toString("utf8");
    } finally {
      fs.closeSync(fd);
    }
    baseBytes = from;
  } else {
    raw = fs.readFileSync(jsonlPath, "utf8");
    baseBytes = 0;
  }

  // ★마지막 개행까지만 소비한다 — 그 뒤는 아직 쓰는 중일 수 있는 조각이다(부분 줄을
  //  파싱하면 조용히 버려지고, 바이트 위치를 그 너머로 옮기면 그 줄이 **영영 유실**된다).
  const lastNl = raw.lastIndexOf("\n");
  const consumable = lastNl >= 0 ? raw.slice(0, lastNl + 1) : "";
  const consumedBytes = baseBytes + Buffer.byteLength(consumable, "utf8");
  const newLines = consumable === "" ? [] : consumable.split(/\r?\n/).slice(0, -1);

  // 전체 읽기였다면 앞부분(이미 색인된 offset 줄)을 건너뛴다. 꼬리 읽기면 전부 새 줄이다.
  const effectiveOffset = shrank ? 0 : offset; // 절단이면 처음부터.
  const pending = tailOnly ? newLines : newLines.slice(effectiveOffset);
  const totalLines = tailOnly ? offset + newLines.length : newLines.length;
  if (pending.length === 0) {
    // 색인할 줄은 없어도 **바이트 위치는 전진**시킨다 — 안 그러면 다음 턴이 같은 구간을
    // 다시 읽는다(전체 읽기 경로에서 특히 비싸다).
    if (consumedBytes !== from) {
      db.prepare(
        `INSERT INTO transcript_index (channel, thread_key, claude_session_id, jsonl_path, indexed_at, lines_indexed, bytes_indexed)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (channel, thread_key, claude_session_id) DO UPDATE SET
           jsonl_path = excluded.jsonl_path,
           indexed_at = excluded.indexed_at,
           lines_indexed = excluded.lines_indexed,
           bytes_indexed = excluded.bytes_indexed`,
      ).run(channel, threadKey, claudeSessionId, jsonlPath, Date.now(), totalLines, consumedBytes);
    }
    return { lines: 0 };
  }

  const insert = db.prepare(
    `INSERT INTO transcripts (claude_session_id, ts, role, content, content_indexed)
     VALUES (?, ?, ?, ?, ?)`,
  );
  const upsertIndex = db.prepare(
    `INSERT INTO transcript_index (channel, thread_key, claude_session_id, jsonl_path, indexed_at, lines_indexed, bytes_indexed)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (channel, thread_key, claude_session_id) DO UPDATE SET
       jsonl_path = excluded.jsonl_path,
       indexed_at = excluded.indexed_at,
       lines_indexed = excluded.lines_indexed,
       bytes_indexed = excluded.bytes_indexed`,
  );

  let inserted = 0;
  let lastMessageUuid: string | undefined;
  const tx = db.transaction(() => {
    for (const line of pending) {
      const parsed = parseJsonlLine(line);
      if (parsed === undefined) continue;
      if (parsed.messageUuid !== undefined) lastMessageUuid = parsed.messageUuid;
      // 공백뿐인 줄도 빈 줄과 같다(2026-12-18) — 모델이 공백만 내고 끝난 턴이 뒤늦은 색인으로 빈 비서 답 행이 되지 않게.
      if (parsed.content.trim() === "") continue;
      // ★여기가 부풀던 자리다 — jsonl 의 user 메시지는 우리가 넘긴 **조립 프롬프트 전문**
      //  (헌법+메모리+스킬 인덱스)이라 한 줄 입력이 25KB 로 들어온다. 원문은 그대로 넣고,
      //  색인용만 프리픽스를 뺀다(같을 땐 NULL — 본문 이중 저장 0).
      const idx = stripAssembledPrefix(parsed.content);
      insert.run(
        claudeSessionId,
        parsed.ts,
        parsed.role,
        parsed.content,
        idx === parsed.content ? null : idx,
      );
      inserted++;
    }
    upsertIndex.run(
      channel,
      threadKey,
      claudeSessionId,
      jsonlPath,
      Date.now(),
      totalLines,
      consumedBytes,
    );
    if (lastMessageUuid !== undefined) {
      db.prepare(`UPDATE transcript_index SET last_message_uuid = ? WHERE channel = ? AND thread_key = ? AND claude_session_id = ?`)
        .run(lastMessageUuid, channel, threadKey, claudeSessionId);
    }
  });
  tx();

  return { lines: inserted };
};

// ─── §10 V5.1' — Codex input 누적 헬퍼 ──────────────────────────────────────
//
// `previous_response_id` 폐기 (Codex backend `store:false` 강제 정책) 에 따라
// 매 turn 의 prior user/assistant 메시지를 input array 에 누적해 세션 재개.
// OpenClaw `openai-transport-stream.ts` 의 `buildOpenAIResponsesParams` (L802-828)
// + `convertResponsesMessages` (L197-298) 답습 — context.messages 안 prior turn 들이
// `{role, content}` shape 으로 ResponseInput 에 누적되어 server 로 전달됨.
//
// 본 헬퍼는 transcripts 테이블에서 (claude_session_id 또는 channel+threadKey 매칭)
// prior turn 들을 회수 → 단순 `{role, content: string}` array 로 변환해 반환.
// ResponseInput shape 으로의 wrap (`{type: "message", role, content: [{type, text}]}`)
// 은 어댑터 책임 — store 는 raw role+text 만 제공해 ResponseInput shape 정책 변화로부터
// 격리. 시간순(chronological) 정렬 = OpenClaw context.messages 가 들어오는 순서와 동일.

/** §5.6 — turn 갯수 limit 가드. prior turns 20 user + 20 assistant 쌍 ≈ ChatGPT 컨텍스트 윈도. */
export const CODEX_TURN_HISTORY_LIMIT = 40;

export type CodexTurnRole = "user" | "assistant";
export interface CodexTurn {
  role: CodexTurnRole;
  content: string;
  /**
   * 비서 턴에 묶인 도구 항목(Responses 항목) — 턴 간 도구 기억(2026-09-27). 없으면 텍스트만.
   * `itemsChars` = 그 항목들의 직렬화 크기 — 이력 예산·요약 기준이 **함께** 센다.
   */
  items?: CodexTurnItem[];
  itemsChars?: number;
  /**
   * `items` 의 **저장 순번**(turn_items.seq) — 적재 직후에만 `items` 와 같은 길이·순서다(2026-09-30). 요약 접기가 도구 결과의
   * 참조(`<기록id>#<순번>`)를 만든다. 되살릴 모양으로 깎은 뒤엔 짝이 안 맞으니 깎는 쪽이 원 항목과 함께 따로 넘긴다.
   */
  itemSeqs?: number[];
  /**
   * 사용자 턴을 **보낸 그대로**(휘발 블록 포함) — Codex 가 그 턴에 실제로 보낸 사용자 메시지 원문(2026-09-28).
   * ★다음 턴 이력이 이걸로 되살려야 요청이 **직전 요청의 연장**이 되고 이력이 캐시를 탄다 — 이 백엔드는 직전 요청
   *  전체가 앞머리에 있을 때만 캐시를 준다(실측: 앞 항목이 같아도 마지막 메시지가 다르면 이력 몫 0). `content` 는 그대로
   *  발화 원문이다(요약 입력·다른 어댑터·검색이 쓴다). 없으면 종전대로 `content`.
   */
  sent?: string;
  /** 비서 턴 도중 사용자가 보낸 추가 지시 중 `items` 로 안 나가는 것(원문) — 답 앞에 사용자 메시지로 따로 싣는다(2026-12-30). */
  said?: string[];
  /** 자리가 모자라 가운데를 줄인 행 — 모델에게 알리는 수를 센다. */
  clipped?: true;
}

interface TranscriptHistoryRow {
  role: string;
  content: string;
}

/**
 * V5.1' input 누적 — claudeSessionId 로 transcripts 직접 회수.
 * llm-runtime 어댑터가 prior session(`prior.claudeSessionId`) 을 이미 들고 있을 때 사용.
 *
 * - role 이 "user" / "assistant" 인 row 만 (system/tool 등은 input 누적 대상 아님).
 * - 최신 N row LIMIT 후 reverse 해 chronological 순서로 반환 (Codex 가 input 을 시간순 처리).
 * - 빈 thread / unknown sid → [].
 */
export const loadCodexTurnHistoryBySessionId = (
  claudeSessionId: string,
  opts?: { limitTurns?: number },
): CodexTurn[] => {
  if (claudeSessionId === "") return [];
  const limit = opts?.limitTurns ?? CODEX_TURN_HISTORY_LIMIT;
  if (limit <= 0) return [];
  const db = requireDb("loadCodexTurnHistoryBySessionId");
  // role IN ('user','assistant') — system / tool / 기타는 input 누적 비대상.
  // ORDER BY ts DESC + LIMIT 후 reverse → 가장 최근 N turn 만, chronological.
  const rows = db
    .prepare(
      `SELECT role, content FROM transcripts
       WHERE claude_session_id = ?
         AND role IN ('user', 'assistant')
       ORDER BY ts DESC, id DESC
       LIMIT ?`,
    )
    .all(claudeSessionId, limit) as TranscriptHistoryRow[];
  return rows.reverse().map((r) => ({
    role: r.role === "assistant" ? ("assistant" as const) : ("user" as const),
    content: r.role === "assistant" ? r.content : stripAssembledPrefix(r.content),
  }));
};

// ─── Cross-adapter 단일 히스토리 (contract Part B v2 §B-1) ──────────────────
//
// 어댑터 무관 단일 진실 소스. transcript_index 로 (channel, threadKey) 의 모든
// session_id (claude UUID + codex sid) 를 회수 → transcripts 를 IN(…sid) 로 횡단,
// role IN ('user','assistant'), ORDER BY ts ASC 로 codex/claude turn 을 단일 타임라인
// 으로 병합. 반환 shape = loadCodexTurnHistoryBySessionId 와 동일 (CodexTurn[]) →
// 어댑터 wrap 무변경. 키잉 범위만 단일 sid → thread 전체로 확장.
//
// retrieveContext (L309-322) 의 transcript_index JOIN 패턴 재사용 (단 FTS MATCH 대신
// ts 정렬 전체). 기존 loadCodexTurnHistoryBySessionId 는 보존 (회귀/타 호출 안전).

/**
 * charCap 디폴트 — **어댑터가 이 값을 import 한다**(단일 진실 소스, 2026-07-30 정정).
 * 종전 주석은 "어댑터와 정합"이라 적혀 있었지만 어댑터는 500_000 이었다(2.5배 차이).
 * ★주의: `loadThreadHistoryWithIds`(codex 압축 입력)는 charCap 을 적용하지 않는다 —
 *  그쪽은 `planHistoryCompaction` 의 적응 예산이 크기를 통제한다.
 */
export const CODEX_TURN_HISTORY_CHAR_CAP = 200_000;

interface TranscriptHistoryTsRow {
  role: string;
  content: string;
  ts: number;
  id: number;
}

/**
 * thread 의 전체 대화 (codex turn + claude turn 전부) 를 어댑터 무관 단일 소스로 회수.
 * - transcript_index 에서 (channel, threadKey) 의 모든 claude_session_id 회수.
 * - transcripts WHERE claude_session_id IN (…), role IN ('user','assistant'),
 *   ORDER BY ts ASC, id ASC (turn 인터리브를 시간순 단일 타임라인으로 병합).
 * - limit: 최신 N turn 만 (ts DESC 로 cap 후 chronological 재정렬).
 * - charCap: 최신 turn 부터 역누적, 초과 시 oldest drop.
 * - 빈 thread / 매핑 없음 → [].
 */

/**
 * **조립 프리픽스를 걷어낸 사용자 원문.**
 *
 * ★왜 (2026-07-29 실사고): claude 어댑터는 SDK 가 남긴 jsonl 을 색인하는데, 그 jsonl 의
 *  "user 메시지" 는 우리가 `query()` 에 넘긴 **조립된 프롬프트 전문**이다 — SYSTEM.md 헌법 +
 *  메모리 인덱스 + 스킬·에이전트 인덱스까지 통째로. 그래서 사용자가 `진행해`(3자)를 쳐도
 *  히스토리엔 22,562자가 쌓인다. 같은 대화가 codex 로 돌면 262자다(원문만 INSERT) —
 *  **어댑터에 따라 81배 차이**(실측: claude 124턴 263만자 vs codex 68턴 1.8만자).
 *
 *  결과: 한 스레드 히스토리가 2,838,563자까지 부풀어 요약 압축이 매 턴 실패하고
 *  (oldest-drop 폴백) 모델이 하던 작업의 맥락을 잃었다 = "진행한다고 해놓고 안 함".
 *
 * ★읽을 때 걷어낸다(색인 때가 아니라): 이미 쌓인 레코드도 즉시 효과가 나고, 원본은
 *  그대로 보존된다("정리 ≠ 삭제" — 콜드 레코드는 안 지운다). 프리픽스는 어차피 매 턴
 *  새로 조립돼 주입되므로 히스토리에 실어 보낼 이유가 없다(순수 중복).
 *
 * 판정은 보수적으로: `<system-reminder>` 로 **시작할 때만**, **마지막** 닫는 태그 뒤를
 * 원문으로 본다. 사용자가 본문에 그 문자열을 쓴 경우를 잘라먹지 않는다.
 */
export const stripAssembledPrefix = (content: string): string => {
  if (typeof content !== "string") return "";
  if (!content.startsWith("<system-reminder>")) return content;
  const close = "</system-reminder>";
  const i = content.lastIndexOf(close);
  if (i === -1) return content;
  const rest = content.slice(i + close.length).trim();
  // 프리픽스만 있고 본문이 없으면(드묾) 원본 유지 — 빈 턴을 만들지 않는다.
  return rest === "" ? content : rest;
};

export const loadThreadHistory = (
  channel: ChannelName,
  threadKey: string,
  opts?: { limitTurns?: number; charCap?: number; afterSessionId?: string },
): CodexTurn[] => {
  const limit = opts?.limitTurns ?? CODEX_TURN_HISTORY_LIMIT;
  if (limit <= 0) return [];
  const charCap = opts?.charCap ?? CODEX_TURN_HISTORY_CHAR_CAP;
  const db = requireDb("loadThreadHistory");

  // 이 대화가 가진 기록(claude UUID + codex sentinel sid 전부 — 소속 판정은 `memberClause` 한 곳, 세션 수와 무관).
  const scope = memberClause(threadScope(channel, threadKey));

  // Context boundary(/reset·/clear) — 리셋 시각 이후 transcript 만. 미설정 → 0 →
  // ts > 0 은 모든 epoch-ms ts 에 참이라 기존 동작(전체) 보존. 단일 enforcement point.
  const boundary = getContextBoundary(channel, threadKey);

  // ★**최근 `limit` 행만 읽는다** (2026-10-15 정태님 «굳이 다 읽을 필요가 있어?»). 종전엔 대화 전체를 매 턴 읽고 끝에서 N 개만
  //  썼다 — 대화가 길어질수록 매 턴 동기 읽기가 늘었다(8만 행 ≈0.5초, 그동안 데몬 전체가 멎는다). 결과는 같다: 아래가 쓰는 건
  //  끝에서 최대 `limit` 개이고, 재개 경계가 이 창 밖(더 옛날)이면 종전에도 창 전체를 썼다. 정렬은 같은 두 축의 역순.
  const rows = (db
    .prepare(
      `SELECT role, content, ts, id, claude_session_id FROM transcripts
       WHERE ${scope.sql}
         AND role IN ('user', 'assistant', 'compact')
         AND content <> ''
         AND ts > ?
       ORDER BY ts DESC, id DESC
       LIMIT ?`,
    )
    .all(...scope.params, boundary, limit) as (TranscriptHistoryTsRow & { claude_session_id: string })[]).reverse();
  if (rows.length === 0) return [];

  // 세션 소속으로 경계를 먼저 찾는다. 창을 자른 뒤 본문으로 찾으면 오래된
  // 경계가 사라지거나 동일 문장을 다른 세션의 경계로 오인한다.
  let start = 0;
  if (opts?.afterSessionId) {
    // ★SDK 세션이 담은 끝 = `includedEnd` — 그 세션의 마지막 행, 또는 가지가 복제로 받은 끝(S). 시작은 그 **행 바로 뒤**다.
    //  «id > S» 로 자르지 않는다: Claude 행은 턴 뒤에 늦게 적재돼 id 순서가 시간 순서와 어긋날 수 있다(실측 dashboard:default 3건,
    //  하나는 32시간 늦은 적재). 위치로 자르면 종전 규칙(«그 세션 마지막 행 뒤»)과 같은 뜻이다.
    const end = includedEnd(channel, threadKey, opts.afterSessionId);
    for (let i = rows.length - 1; i >= 0; i--) {
      if (rows[i]!.claude_session_id === opts.afterSessionId || (end !== null && rows[i]!.id === end)) {
        start = i + 1;
        break;
      }
    }
  }

  // 최신 N turn 만 (tail). limit + charCap 둘 다 최신부터 역누적, 초과 시 oldest drop.
  let charSum = 0;
  const kept: CodexTurn[] = [];
  for (let i = rows.length - 1; i >= start; i--) {
    if (kept.length >= limit) break;
    const r = rows[i]!;
    // ★프리픽스를 **먼저** 걷어내고 센다 — 안 그러면 charCap 예산을 조립 보일러플레이트가
    //  잡아먹어 정작 실제 대화가 잘린다(위 stripAssembledPrefix 주석의 사고).
    const body = r.role === "assistant" ? r.content : stripAssembledPrefix(r.content);
    if (charSum + body.length > charCap) break;
    charSum += body.length;
    kept.unshift({
      role: r.role === "assistant" ? "assistant" : "user",
      content: body,
    });
  }
  return kept;
};

// ─── Claude 압축 요약의 범위 (2026-12-25) ──────────────────────────────────────
/** 세션 파일에서 그 메시지의 시각(없으면 undefined) — `forked` 는 SDK 복제로 물려받은 줄이라는 뜻이다. */
const jsonlMessageTime = (jsonlPath: string, uuid: string): { ts: number; forked: boolean } | undefined => {
  if (!fs.existsSync(jsonlPath)) return undefined;
  const raw = fs.readFileSync(jsonlPath, "utf8");
  for (let at = raw.indexOf(uuid); at !== -1; at = raw.indexOf(uuid, at + uuid.length)) {
    const from = raw.lastIndexOf("\n", at) + 1;
    const end = raw.indexOf("\n", at);
    try {
      const o = JSON.parse(raw.slice(from, end === -1 ? undefined : end)) as JsonlLineMessage;
      const ts = o.uuid === uuid && typeof o.timestamp === "string" ? Date.parse(o.timestamp) : NaN;
      if (Number.isFinite(ts)) return { ts, forked: o.forkedFrom !== undefined };
    } catch {
      /* 쓰는 중인 줄 */
    }
  }
  return undefined;
};

/**
 * **Claude 압축 요약이 대신할 수 있는 마지막 기록 id** (`docs/decisions/2026-12-25-answer-first-and-claude-summary.md` §4).
 *
 * ★한 문장: 이 id 이하에는 «Claude 가 원문으로 남긴 구간보다 앞이고, 이 세션이 **전부 받은** 행» 만 있다. 모르면 앞에서 멈춘다 — 요약과 원문이
 *  겹치는 쪽은 되지만, 어디에도 없는 구간은 만들지 않는다.
 * - 남긴 구간의 시작(`keptFrom`)을 못 찾으면 undefined(저장하지 않는다). `keptFrom` 이 없으면 전부 요약한 것이다(SDK 타입 문서).
 * - 이 세션의 행 = 자기 행 + SDK 복제로 물려받은 부모 세션들의 행(각각 복제가 담은 끝까지).
 * - 다른 모델의 연속 구간은 그 뒤에 이 세션의 행이 있고(= 이어 주기로 건넸다) 이어 주기(`loadThreadHistory`)가 통째로 싣는 것만 받은 것이다.
 */
export const sdkSummaryThrough = (o: {
  channel: ChannelName; threadKey: string; sessionId: string; jsonlPath: string; keptFrom?: string;
}): number | undefined => {
  const db = requireDb("sdkSummaryThrough");
  const kept = o.keptFrom === undefined ? { ts: Number.POSITIVE_INFINITY, forked: false } : jsonlMessageTime(o.jsonlPath, o.keptFrom);
  if (kept === undefined) return undefined;
  let keptTs = kept.ts;

  /** 이 세션이 가진 세션 id → 그 세션의 어느 행까지. */
  const mine = new Map<string, number>([[o.sessionId, Number.POSITIVE_INFINITY]]);
  for (let sid = o.sessionId; ; ) {
    const lin = db.prepare(`SELECT sdk_included_through AS s FROM thread_lineage WHERE channel = ? AND sdk_session_id = ?`).get(o.channel, sid) as { s: number | null } | undefined;
    const end = lin === undefined || lin.s === null ? undefined
      : db.prepare(`SELECT ts, claude_session_id AS sid FROM transcripts WHERE id = ?`).get(lin.s) as { ts: number; sid: string } | undefined;
    if (end === undefined || mine.has(end.sid)) break;
    mine.set(end.sid, lin!.s!);
    // ★복제본의 마지막 줄은 **복제한 시각**으로 바뀌고 그 시각은 다음 복제에도 옮겨 간다 — 물려받은 줄이면 사슬 각 단계의 끝 행보다 늦게 잡지 않는다.
    if (kept.forked) keptTs = Math.min(keptTs, end.ts);
    sid = end.sid;
  }

  const base = summaryWatermarkWithout(o.threadKey, o.sessionId);
  const scope = memberClause(threadScope(o.channel, o.threadKey));
  const rows = db.prepare(
    `SELECT id, ts, claude_session_id AS sid FROM transcripts
      WHERE ${scope.sql} AND role IN ('user', 'assistant', 'compact') AND ts > ? ORDER BY ts ASC, id ASC`,
  ).all(...scope.params, getContextBoundary(o.channel, o.threadKey)) as { id: number; ts: number; sid: string }[];
  const isMine = (r: { id: number; sid: string }): boolean => r.id <= (mine.get(r.sid) ?? -1);
  const row = db.prepare(`SELECT role, content, EXISTS(SELECT 1 FROM turn_items WHERE transcript_id = transcripts.id) AS items FROM transcripts WHERE id = ?`);
  const received = new Set<number>();
  for (let i = 0; i < rows.length; ) {
    if (isMine(rows[i]!)) {
      if (rows[i]!.ts < keptTs) received.add(rows[i]!.id);
      i += 1;
      continue;
    }
    let j = i;
    while (j < rows.length && !isMine(rows[j]!)) j += 1;
    const run = rows.slice(i, j);
    i = j;
    if (j === rows.length || rows[j]!.ts >= keptTs || run.length > CODEX_TURN_HISTORY_LIMIT || !run.some((r) => r.id > base)) continue;
    let chars = 0;
    const whole = run.every((r) => {
      const t = row.get(r.id) as { role: string; content: string; items: number };
      chars += (t.role === "assistant" ? t.content : stripAssembledPrefix(t.content)).length;
      // 이어 주기는 글만 싣는다 — 빈 답과 도구 기록·작업 중 추가 지시가 딸린 답은 전부 건넨 것이 아니다(사용자 행의 항목은 보낸 그대로의 사본이다).
      return t.content !== "" && !(t.role === "assistant" && t.items === 1);
    });
    if (whole && chars <= CODEX_TURN_HISTORY_CHAR_CAP) for (const r of run) received.add(r.id);
  }
  let through = base;
  for (const r of rows.filter((x) => x.id > base).sort((a, b) => a.id - b.id)) {
    if (!received.has(r.id)) break;
    through = r.id;
  }
  return through;
};

// ─── 6b: 롤링 요약 압축용 전체 타임라인 (transcript id 동반) ──────────────────
//
// loadThreadHistory 는 oldest-drop + CodexTurn(role/content only) 를 반환 → 압축
// watermark(어느 turn 까지 요약에 접혔나) 추적 불가. 본 함수는 *압축 결정* 전용으로
// (channel, threadKey) 의 전체 user/assistant 타임라인을 transcript id 동반으로,
// **cap 없이** ts ASC 로 반환한다 (압축이 길이를 묶으므로 무한증가 아님). 어댑터가
// 이 목록에서 [요약 대상 오래된 턴]과 [원문 유지 최근 턴]을 분리한다.
//
// loadThreadHistory 와 동일한 sid 횡단·role 필터·정렬을 공유(타임라인 identity 일치
// — watermark id 가 loadThreadHistory 가 보는 것과 같은 턴을 가리킴).

export interface CodexTurnWithId extends CodexTurn {
  /** transcript id — 압축 watermark(compacted_through) 기준. */
  id: number;
  /**
   * 요약 접기용 **깎기 전 원 항목**과 저장 순번(2026-09-30 적대 검토 P2). `items` 는 되살릴 모양으로 깎인 것이라(한 턴 9만 자 상한)
   * 도구가 많은 턴일수록 결과가 잘리거나 통째로 빠진다 — 그걸 접으면 참조가 사라진다. 접기는 참조로 줄이므로 깎을 필요가 없다.
   */
  foldItems?: { seq: number; item: CodexTurnItem }[];
}

/**
 * (channel, threadKey) 전체 user/assistant 타임라인을 id 동반·cap 없이 ts ASC 반환.
 * 압축 결정 전용 (loadThreadHistory 의 입력 재구성과 분리). 빈 thread → [].
 */
export const loadThreadHistoryWithIds = (
  channel: ChannelName,
  threadKey: string,
  /**
   * 도구 항목을 붙일 범위 — 이 transcript id **초과**인 비서 턴만(= 요약 워터마크 뒤). 미지정이면 붙이지 않는다.
   * ★요약된 턴의 항목은 **지우지 않고 안 읽는다**(정리 ≠ 삭제 — 다시 만들 수 없는 원기록이다). 그래서 핫 경로는
   *  미요약 구간만큼만 읽고, 기록은 남는다.
   */
  opts?: { itemsAfter?: number; after?: number },
): CodexTurnWithId[] => {
  const db = requireDb("loadThreadHistoryWithIds");
  const ts = threadScope(channel, threadKey);
  const scope = memberClause(ts);
  const scopeT = memberClause(ts, "t");

  // Context boundary(/reset·/clear) — loadThreadHistory 와 동일 필터로 타임라인
  // identity 유지(watermark id 가 같은 턴 집합을 가리킴). 미설정 → 0 → 전체 보존.
  const boundary = getContextBoundary(channel, threadKey);

  // Claude 의 압축 요약 줄은 **그 요약이 공용 요약으로 저장됐으면** 뺀다(같은 글이 두 번, 그것도 사용자의 말로 실린다). 저장되지 않은
  //  것(파생 스레드·범위를 못 정한 압축)은 종전처럼 사용자 글로 싣는다 — 빼면 그 앞 내용을 아는 글이 사라진다.
  const rows = db
    .prepare(
      `SELECT role, content, ts, id FROM transcripts
       WHERE ${scope.sql}
         AND (role IN ('user', 'assistant') OR (role = 'compact' AND ts > ?))
         AND ts > ?
         AND id > ?
       ORDER BY ts ASC, id ASC`,
    )
    // ★`after`(요약 워터마크) 뒤만 — 요약에 이미 접힌 앞부분은 읽지 않는다(2026-10-15). 호출부는 원래도 `id > 워터마크` 만 썼다.
    .all(...scope.params, sdkSummaryUntil(threadKey), boundary, opts?.after ?? 0) as TranscriptHistoryTsRow[];
  // 비서 턴에 묶인 도구 항목 — 같은 세션·경계 조건 + 워터마크 뒤만 한 번에 읽는다.
  const itemRows = opts?.itemsAfter === undefined ? [] : db
    .prepare(
      `SELECT ti.transcript_id AS tid, ti.seq AS seq, ti.item AS item FROM turn_items ti
         JOIN transcripts t ON t.id = ti.transcript_id
        WHERE ${scopeT.sql} AND t.ts > ? AND ti.transcript_id > ?
        ORDER BY ti.transcript_id ASC, ti.seq ASC`,
    )
    .all(...scopeT.params, boundary, opts.itemsAfter) as { tid: number; seq: number; item: string }[];
  const itemsById = new Map<number, { items: CodexTurnItem[]; seqs: number[]; chars: number }>();
  for (const r of itemRows) {
    let parsed: CodexTurnItem;
    try { parsed = JSON.parse(r.item) as CodexTurnItem; } catch { continue; }
    const e = itemsById.get(r.tid) ?? { items: [], seqs: [], chars: 0 };
    e.items.push(parsed);
    e.seqs.push(r.seq);
    e.chars += r.item.length;
    itemsById.set(r.tid, e);
  }
  return rows.map((r) => {
    const it = itemsById.get(r.id);
    if (r.role !== "assistant") {
      // 사용자 행에 묶인 항목 = 보낸 그대로의 사용자 메시지 하나(`appendApiTurn` 의 userSent).
      const sent = it?.items[0];
      return {
        id: r.id,
        role: "user" as const,
        // user 턴만 — assistant 응답엔 프리픽스가 없다(위 stripAssembledPrefix 주석).
        content: stripAssembledPrefix(r.content),
        ...(sent?.type === "message" && sent.role === "user" ? { sent: sent.text } : {}),
      };
    }
    return {
      id: r.id,
      role: "assistant" as const,
      content: r.content,
      ...(it !== undefined ? { items: it.items, itemSeqs: it.seqs, itemsChars: it.chars } : {}),
    };
  });
};

/**
 * codex 직접 INSERT 경로 (llm-runtime persist) 가 transcripts INSERT 후 호출 —
 * transcript_index 에 (channel, threadKey, codex sid) upsert 해 thread→sid 매핑 완성.
 * codex 는 jsonl 이 없으므로 jsonl_path 는 sentinel "(codex)" 사용 (NOT NULL 충족).
 * indexJsonlIfNeeded 의 line-offset catch-up 분기와 무충돌 — sentinel 은 fs.existsSync
 * 대상 아니고 jsonl 재인덱싱 호출 경로에 들어가지 않음.
 * lines_indexed 는 codex 에 무의미 (jsonl 라인 카운트 아님) → 0 고정.
 */
export const CODEX_TRANSCRIPT_INDEX_SENTINEL = "(codex)";

export const indexCodexTurn = (input: {
  channel: ChannelName;
  threadKey: string;
  claudeSessionId: string;
}): void => {
  if (input.claudeSessionId === "") return;
  const db = requireDb("indexCodexTurn");
  db.prepare(
    `INSERT INTO transcript_index (channel, thread_key, claude_session_id, jsonl_path, indexed_at, lines_indexed)
     VALUES (?, ?, ?, ?, ?, 0)
     ON CONFLICT (channel, thread_key, claude_session_id) DO UPDATE SET
       indexed_at = excluded.indexed_at`,
  ).run(
    input.channel,
    input.threadKey,
    input.claudeSessionId,
    CODEX_TRANSCRIPT_INDEX_SENTINEL,
    Date.now(),
  );
};
