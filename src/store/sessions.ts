import fs from "node:fs";
import { extractTelegramChatId, DEFAULT_SESSION_ID } from "../core/threadkey.js";
import path from "node:path";
import Database from "better-sqlite3";
import type { ChannelName } from "../channels/types.js";
import { getPaths } from "../core/paths.js";
import { announceCompactions, resetCompactionsInTx } from "./thread-compactions.js";
import { bumpThreadRevision } from "./thread-revision.js";

/**
 * ★세션-정체성 저장 채널 (canonical) — 채널/세션 분리 Phase 1
 * (ADR `docs/decisions/2026-07-15-channel-session-decoupling.md` §D1/§D4, 급소).
 *
 * 세션-정체성 테이블(`threads`·`transcript_index`·`context_boundaries`·
 * `session_model_override`)은 현재 **(channel, threadKey) 복합키**다. 세션이 채널
 * 무관(#4)이 되려면 이 저장 채널이 **인입 채널이 아니라 세션의 함수(=상수)** 여야 한다.
 *
 * ★값 = 기존 `dashboard:default` 세션 행들이 만들어진 채널값(`"http-bridge"`). 셀렉터
 * 없는 채널(telegram·cli·http default) 인입이 `DEFAULT_SESSION_ID`(=`dashboard:default`)
 * 로 수렴할 때, 세션-정체성을 이 **canonical 채널**로 read/write 해야 기존 대시보드 기본
 * 세션의 resume(claude_session_id)/transcripts 를 **마이그레이션 0 으로 계승**한다.
 * 인입 채널(telegram)로 저장하면 기존 `("http-bridge","dashboard:default")` 행과 **다른
 * 행**이 되어 파편화·resume 미계승 → 이 상수가 그걸 막는다.
 *
 * ★§0 단방향 불변식: 이 canonical 규칙은 **store 레이어가 소유**한다(core 는 채널명을
 * 특수 참조하지 않는다). core(route/adapter)는 이 상수를 opaque 하게 import 해 "세션-정체성
 * 저장 채널" 로만 쓰고, 채널 정체성으로 분기하지 않는다. 이 문자열은 core 가 "http-bridge"
 * 채널을 아는 게 아니라 *마이그레이션 0* 을 위해 승계하는 레거시 물리 키다. Phase 2 에서
 * PK 가 sessionId 단독으로 축소되면 이 값은 순수 내부 관습이 된다.
 *
 * ★표시/감사는 분리: 실제 인입 채널·주소는 `setSessionChannelMeta`(last_channel/target)와
 * chat_log/activity 의 **실채널**로 유지된다(대시보드가 "텔레그램 경유" 를 알게). 즉
 * 세션-정체성=canonical, 표시/감사=실채널의 2분리(급소).
 */
export const SESSION_STORAGE_CHANNEL: ChannelName = "http-bridge";

export interface ThreadSession {
  channel: ChannelName;
  threadKey: string;
  claudeSessionId: string;
  model: string | null;
  systemPromptHash: string | null;
  // /status revamp — 이 thread 마지막 turn 의 토큰 사용량 (표시용, 미측정 turn → null 보존).
  lastInputTokens: number | null;
  lastOutputTokens: number | null;
  // 채널/세션 분리(ADR 2026-07-15 §D3) — 이 세션의 마지막 인입 채널+주소(비동기 outbound
  // 기본 목적지). 미캡처(기존 row·셀렉터 없는 인입 웨이브2 전) → null.
  lastChannel: ChannelName | null;
  lastChannelTarget: string | null;
  lastUsedAt: number;
  createdAt: number;
}

interface ThreadRow {
  channel: string;
  channel_thread_id: string;
  claude_session_id: string;
  model: string | null;
  system_prompt_hash: string | null;
  last_input_tokens: number | null;
  last_output_tokens: number | null;
  last_channel: string | null;
  last_channel_target: string | null;
  last_used_at: number;
  created_at: number;
}

interface ColumnInfoRow {
  name: string;
}

let db: Database.Database | null = null;

const requireDb = (caller: string): Database.Database => {
  if (db === null) {
    throw new Error(
      `initStore() must be called before ${caller}() — store is not initialized.`,
    );
  }
  return db;
};

export const getDb = (): Database.Database => requireDb("getDb");

/**
 * V9.2 — DB·brain 의 data 디렉터리 단일 결정 지점.
 *
 * 진실 소스: ADR `docs/decisions/2026-05-24-v9-runtime-home.md`
 *  ("V9.2 DB: sessions.ts → getPaths().data, DATA_DIR 호환분기+migrate").
 *
 * 규칙:
 *  - `DATA_DIR` env 가 **명시적으로** 설정돼 있으면 그 값을 절대경로화해 우선 사용
 *    (기존 사용자의 명시 override 존중 — 절대 깨지 않음).
 *  - 미설정이면 V9.1 `getPaths().data` (= `<TIGUCLAW_HOME>/data`) 사용.
 *
 * 동일 로직을 doctor.ts 가 재사용하도록 export (진단이 실제 경로를 가리키게).
 */
export const resolveDataDir = (): string => {
  const env = process.env.DATA_DIR?.trim();
  if (env !== undefined && env !== "") return path.resolve(env);
  return getPaths().data;
};

// 구 기본 위치 (V9.2 이전). DATA_DIR 미설정으로 새 기본을 쓰게 됐을 때만 migrate 대상.
const LEGACY_DATA_DIR = path.resolve("./data");

/**
 * 구 기본(`./data`) → 새 기본(`getPaths().data`) 1회 마이그레이션 (멱등·안전).
 *
 * 발동 조건 (모두 충족):
 *  - DATA_DIR 미설정 (명시 override 시엔 migrate 안 함).
 *  - 구·새 경로가 서로 다름.
 *  - 구 위치에 `tiguclaw.db` 존재.
 *  - 새 위치에 `tiguclaw.db` **부재** (이미 있으면 절대 덮어쓰지 않고 skip + 로그).
 *
 * better-sqlite3 WAL 동반 파일(`-wal`/`-shm`)과 `brain/` 디렉터리를 함께 옮긴다.
 * 데이터 유실 방지를 위해 copy → 검증 → 원본 제거 순서로 수행하며,
 * 실패 시 throw 하지 않고 console.error 후 빈 새 위치로 진행(데몬 생존 우선).
 */
const migrateLegacyData = (newDir: string): void => {
  // 명시 override 면 migrate 대상 아님.
  const explicit = process.env.DATA_DIR?.trim();
  if (explicit !== undefined && explicit !== "") return;
  // 동일 경로면 no-op.
  if (path.resolve(newDir) === LEGACY_DATA_DIR) return;

  const legacyDb = path.join(LEGACY_DATA_DIR, "tiguclaw.db");
  const newDb = path.join(newDir, "tiguclaw.db");
  if (!fs.existsSync(legacyDb)) return; // 옮길 게 없음.
  if (fs.existsSync(newDb)) {
    console.error(
      `[store] migrate skip: new DB already exists at ${newDb} — leaving legacy ${legacyDb} untouched.`,
    );
    return;
  }

  try {
    fs.mkdirSync(newDir, { recursive: true });
    // 1) DB 본체 + WAL/SHM 동반 파일 copy (copyFile=원자적 per-file).
    const dbCompanions = ["tiguclaw.db", "tiguclaw.db-wal", "tiguclaw.db-shm"];
    for (const name of dbCompanions) {
      const src = path.join(LEGACY_DATA_DIR, name);
      if (fs.existsSync(src)) {
        fs.copyFileSync(src, path.join(newDir, name));
      }
    }
    // 2) brain/ 디렉터리 copy (재귀).
    const legacyBrain = path.join(LEGACY_DATA_DIR, "brain");
    if (fs.existsSync(legacyBrain)) {
      fs.cpSync(legacyBrain, path.join(newDir, "brain"), { recursive: true });
    }
    // 3) 검증 — 새 위치에 DB 본체가 안착했는지 확인 후 원본 제거.
    if (!fs.existsSync(newDb)) {
      throw new Error(`copy verification failed — ${newDb} missing after copy`);
    }
    for (const name of dbCompanions) {
      fs.rmSync(path.join(LEGACY_DATA_DIR, name), { force: true });
    }
    fs.rmSync(legacyBrain, { recursive: true, force: true });
    console.error(
      `[store] migrated data from ${LEGACY_DATA_DIR} → ${newDir} (V9.2).`,
    );
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error(
      `[store] migrate failed (${msg}) — continuing with empty new data dir ${newDir}.`,
    );
  }
};

/**
 * 네이티브 모듈(better-sqlite3) 적재 실패를 **사람이 읽고 조치할 수 있는 문장**으로 바꾼다.
 *
 * 사고 (2026-08-11, 윈도우 신규 설치): 데몬이 부팅마다 죽었는데 남은 건 bindings 탐색 경로
 *  13줄과 스택뿐이었다. 원인은 명확했지만(네이티브 바인딩 부재) **사용자가 무엇을 해야
 *  하는지는 어디에도 없었다** — 로그를 개발자에게 보내야만 앞으로 나갈 수 있었다.
 *  ★"로그가 1차 진단면" 은 원인이 적히는 것까지가 아니라 **다음 행동이 적히는 것**까지다.
 *
 * ★왜 여기냐: 이 의존성을 실제로 여는 **유일한 자리**다. 부팅 상위에서 통으로 감싸면
 *  무관한 실패까지 같은 안내를 달게 된다(진단이 아니라 소음이 된다).
 */
export const describeNativeLoadFailure = (
  message: string,
  platform: string = process.platform,
): string | null => {
  const isBindings =
    /Could not locate the bindings file/i.test(message) ||
    /ERR_DLOPEN_FAILED/i.test(message) ||
    /was compiled against a different Node\.js version/i.test(message);
  if (!isBindings) return null;
  // ★조치는 **이미 있는 도구 하나**를 가리킨다 — 손 절차를 늘어놓지 않는다.
  //  `tiguclaw update` 는 (돌고 있으면) stop → npm ci → build → start 를 하고 실패 시
  //  롤백한다(bin/daemon.mjs 단계 5~7). 이 부류 복구가 정확히 그 순서다.
  //  ★2026-08-11 에 나는 여기에 `npm rebuild` 손 절차를 적었다가 사용자에게 지적받았다 —
  //   같은 날 사용자에게도 `npm ci` 를 손으로 시켜 **돌던 설치를 깨뜨렸다**(데몬이
  //   better_sqlite3.node 를 잠가 EPERM). 도구가 이미 아는 순서를 사람이 다시 적으면
  //   그 사본이 먼저 낡는다.
  return (
    "Cannot load the SQLite native module (better-sqlite3) — the install did not finish, or it " +
    `was not built for this Node version (${process.version}).\n` +
    "  Fix: run `tiguclaw update` in a terminal (stops the daemon → reinstalls dependencies → rebuilds → starts it, rolls back on failure)\n" +
    "  ★Don't run `npm ci` yourself — while the daemon is running, file locks keep the native module " +
    "from installing, and a working install ends up broken.\n" +
    "  If that still fails, you need build tools — Windows: Visual Studio Build Tools (C++), " +
    "Linux: build-essential + python3."
  );
};

/**
 * DB 열기 실패를 밖으로 내보낼 형태로 만든다. ★판정을 **순수 함수로** 뽑은 이유: try/catch
 *  안에 두면 검사가 "안내가 실제로 붙는가" 를 못 돌린다 — 실제로 변이 테스트에서 안내를
 *  통째로 빼도 검사가 초록이었다(순수 함수만 보고 쓰는 자리를 안 봤다).
 */
export const explainDbOpenFailure = (e: unknown): Error => {
  const msg = e instanceof Error ? e.message : String(e);
  const hint = describeNativeLoadFailure(msg);
  if (hint === null) return e instanceof Error ? e : new Error(msg);
  // 원문을 버리지 않는다 — 안내를 **앞에** 붙여 사람이 먼저 읽게 한다.
  const wrapped = new Error(`${hint}\n\nOriginal error: ${msg}`);
  // ★`stack` 을 **원본으로 덮지 않는다** (2026-08-19, 윈도우 사용자 머신 로그로 실증).
  //  종전엔 `wrapped.stack = e.stack` 이었다. 그런데 크래시 핸들러(`logFatal(..., err)`)는
  //  Error 객체를 통째로 넘기고 콘솔은 그럴 때 `message` 가 아니라 **`stack` 을 찍는다** —
  //  그 문자열은 `Error: Could not locate the bindings file…` 로 시작하므로 **안내가 통째로
  //  가려졌다.** 사용자 로그엔 탐색 경로 13줄만 남았고, 정확히 그걸 없애려고 만든 안내가
  //  한 줄도 안 보였다(이 파일이 고치려던 바로 그 증상이 그대로 재현됐다).
  //  ★원본 스택은 **뒤에 붙인다** — 진단 정보는 유지하되 사람이 먼저 읽을 것을 앞에 둔다.
  const originStack = e instanceof Error ? e.stack : undefined;
  wrapped.stack =
    originStack === undefined
      ? wrapped.stack
      : `${wrapped.message}\n--- original stack ---\n${originStack}`;
  return wrapped;
};

const openDatabaseOrExplain = (file: string): Database.Database => {
  try {
    return new Database(file);
  } catch (e) {
    throw explainDbOpenFailure(e);
  }
};

/**
 * **연 것을 닫는다** — 여는 쪽이 `initStore` 이므로 짝은 여기다 (2026-09-19, 아스트라 4차 §2).
 *
 * ★★**왜 필요했나**: 회귀 러너가 `initStore()` 로 DB 를 열고 **닫는 경로가 없어서**, 끝나고
 *  임시 홈을 지울 때 Windows 가 «파일이 사용 중» 으로 거절했다(POSIX 는 열린 파일도 지워져서
 *  맥에선 안 보였다 — **플랫폼 하나에서만 보이는 결함**의 전형이다).
 * ★재시도로 덮을 문제가 아니다: **우리가 쥐고 있는 핸들**이라 기다려도 안 놓는다.
 * ★데몬은 이걸 안 부른다(프로세스와 수명이 같다). 부르는 쪽은 **자기 홈을 지우는 쪽**이다.
 */
export const closeStore = (): void => {
  if (db === null) return;
  try {
    // WAL 을 본 파일에 합치고 닫는다 — `-wal`·`-shm` 이 남아 삭제를 또 막지 않게.
    db.pragma("wal_checkpoint(TRUNCATE)");
  } catch {
    /* 체크포인트 실패가 닫기를 막으면 안 된다 */
  }
  db.close();
  db = null;
};

export const initStore = (): void => {
  if (db !== null) return;

  const resolvedDir = resolveDataDir();
  migrateLegacyData(resolvedDir);
  fs.mkdirSync(resolvedDir, { recursive: true });
  fs.mkdirSync(path.join(resolvedDir, "brain"), { recursive: true });

  const file = path.join(resolvedDir, "tiguclaw.db");
  const handle = openDatabaseOrExplain(file);
  handle.pragma("journal_mode = WAL");

  handle.exec(`
    CREATE TABLE IF NOT EXISTS threads (
      channel             TEXT NOT NULL,
      channel_thread_id   TEXT NOT NULL,
      claude_session_id   TEXT NOT NULL,
      model               TEXT,
      last_used_at        INTEGER NOT NULL,
      created_at          INTEGER NOT NULL,
      PRIMARY KEY (channel, channel_thread_id)
    );
  `);

  // ─── V8 영역 통합: messages 테이블·FTS·트리거 폐기 (멱등 DROP) ──────────
  // region B(stateless) turn 만 들던 테이블. region A 는 transcripts 로 연속성
  // 보장 → messages 폐기 시 데이터 손실 의미 없음. 기존 배포 DB 대비 idempotent
  // DROP. 순서 = 트리거 → fts(가상 테이블) → base. DROP TRIGGER/TABLE IF EXISTS 는
  // 대상 부재 시 no-op 이라 신규 DB·여러 번 부팅 모두 안전.
  dropLegacyMessages(handle);

  // Idempotent migration: threads.system_prompt_hash (SQLite has no
  // ALTER TABLE ADD COLUMN IF NOT EXISTS, so probe pragma first).
  const cols = handle
    .prepare(`PRAGMA table_info(threads)`)
    .all() as ColumnInfoRow[];
  const hasHashCol = cols.some((c) => c.name === "system_prompt_hash");
  if (!hasHashCol) {
    handle.exec(`ALTER TABLE threads ADD COLUMN system_prompt_hash TEXT`);
  }

  // ─── /status revamp: threads usage 컬럼 (idempotent ALTER) ───────────────
  // system_prompt_hash 패턴 동형 — PRAGMA probe 후 미존재 시 ADD COLUMN.
  // nullable INTEGER (미측정 turn → NULL, saveSession 가 NULL clobber 방지).
  // 신규 DB: threads CREATE 직후 cols probe 에 없음 → ADD. 반복 부팅: 이미 존재 → skip.
  const hasInputTokensCol = cols.some((c) => c.name === "last_input_tokens");
  if (!hasInputTokensCol) {
    handle.exec(`ALTER TABLE threads ADD COLUMN last_input_tokens INTEGER`);
  }
  const hasOutputTokensCol = cols.some((c) => c.name === "last_output_tokens");
  if (!hasOutputTokensCol) {
    handle.exec(`ALTER TABLE threads ADD COLUMN last_output_tokens INTEGER`);
  }

  // ─── 채널/세션 분리: threads.last_channel / last_channel_target (ADR 2026-07-15 §D3) ──
  // 세션은 채널 무관이지만, 비동기 outbound(매니저 완료·능동발신)의 **기본 목적지**는
  // 세션의 *마지막 인입 채널+주소* 다. 채널 주소를 세션 id 에서 파싱하지 않고(=폐지 대상)
  // 인입 턴 저장 시 **캡처**해 여기 경량 메타로 둔다(§D3). generic 데이터(채널명·주소) —
  // 코어는 이 값으로 채널 정체성을 분기하지 않는다(§0 단방향). 둘 다 nullable → 미기록
  // (기존 row·미캡처 인입)이면 호출부가 getMostRecentTelegramChatId 등으로 폴백(회귀 0).
  // system_prompt_hash/last_*_tokens 패턴 동형(idempotent probe+ADD). 실제 setter 호출은
  // region/daemon 웨이브2가 채운다 — store 는 스키마 + setSessionChannelMeta 만 제공.
  // 신규 DB: threads CREATE 직후 cols probe 에 없음 → ADD. 반복 부팅: 이미 존재 → skip.
  const hasLastChannelCol = cols.some((c) => c.name === "last_channel");
  if (!hasLastChannelCol) {
    handle.exec(`ALTER TABLE threads ADD COLUMN last_channel TEXT`);
  }
  const hasLastChannelTargetCol = cols.some(
    (c) => c.name === "last_channel_target",
  );
  if (!hasLastChannelTargetCol) {
    handle.exec(`ALTER TABLE threads ADD COLUMN last_channel_target TEXT`);
  }

  // ─── 세션 커스텀 이름: threads.name (idempotent ALTER, 채널/세션 탭 계약 §1) ──
  // nullable TEXT. 미지정(기존 row·미명명) = NULL = 대시보드 파생 폴백(프리뷰/채널/세션N).
  // threadKey(channel_thread_id) 로만 키잉되는 채널무관 세션 1:1 속성 — system_prompt_hash/
  // last_channel 과 동형 패턴. 신규 DB: CREATE 직후 probe 에 없음 → ADD. 반복 부팅: skip.
  const hasNameCol = cols.some((c) => c.name === "name");
  if (!hasNameCol) {
    handle.exec(`ALTER TABLE threads ADD COLUMN name TEXT`);
  }

  // ─── Memory V1: typed memories + FTS5 (contract §2) ─────────────────────
  handle.exec(`
    CREATE TABLE IF NOT EXISTS memories (
      id            INTEGER PRIMARY KEY AUTOINCREMENT,
      type          TEXT NOT NULL CHECK(type IN ('user','feedback','project','reference')),
      name          TEXT NOT NULL UNIQUE,
      description   TEXT NOT NULL,
      body          TEXT NOT NULL,
      created_at    INTEGER NOT NULL,
      updated_at    INTEGER NOT NULL,
      access_count  INTEGER NOT NULL DEFAULT 0,
      last_accessed INTEGER,
      archived_at   INTEGER
    );
    CREATE VIRTUAL TABLE IF NOT EXISTS memories_fts USING fts5(
      name, description, body,
      content='memories', content_rowid='id',
      tokenize='trigram'
    );
    CREATE TRIGGER IF NOT EXISTS memories_ai AFTER INSERT ON memories BEGIN
      INSERT INTO memories_fts(rowid, name, description, body)
      VALUES (new.id, new.name, new.description, new.body);
    END;
    CREATE TRIGGER IF NOT EXISTS memories_ad AFTER DELETE ON memories BEGIN
      INSERT INTO memories_fts(memories_fts, rowid, name, description, body)
      VALUES ('delete', old.id, old.name, old.description, old.body);
    END;
    -- ★UPDATE OF 로 좁힌다 (2026-07-28). 종전엔 컬럼 제한 없는 AFTER UPDATE 라 **모든**
    -- UPDATE 에 반응했고, 조회 때마다 도는 bumpAccess(access_count/last_accessed 갱신)가
    -- 매번 FTS 삭제+재삽입을 일으켰다 → memories_fts_data 가 원본의 11배(실측 1.76MB
    -- vs 156KB). 색인 대상 3컬럼이 바뀔 때만 재색인하면 된다. 기존 DB 는 아래 마이그레이션.
    CREATE TRIGGER IF NOT EXISTS memories_au
      AFTER UPDATE OF name, description, body ON memories BEGIN
      INSERT INTO memories_fts(memories_fts, rowid, name, description, body)
      VALUES ('delete', old.id, old.name, old.description, old.body);
      INSERT INTO memories_fts(rowid, name, description, body)
      VALUES (new.id, new.name, new.description, new.body);
    END;
  `);

  // ─── memories_au 범위 축소 마이그레이션 (2026-07-28) ─────────────────────
  // `CREATE TRIGGER IF NOT EXISTS` 는 이미 있는 트리거를 갱신하지 않으므로, 구 정의
  // (UPDATE OF 없음)를 감지해 교체한다. 교체 후 rebuild 로 그동안 쌓인 중복 색인을
  // 회수한다(external content FTS5 라 원본에서 무손실 재구성 — 데이터 삭제 아님).
  // 멱등: 이미 좁혀져 있으면 probe 만 하고 끝(부팅 비용 무시).
  const memAuSql = handle
    .prepare(
      `SELECT sql FROM sqlite_master WHERE type='trigger' AND name='memories_au'`,
    )
    .get() as { sql?: string } | undefined;
  if (
    memAuSql?.sql !== undefined &&
    !/UPDATE\s+OF/i.test(memAuSql.sql)
  ) {
    handle.exec(`
      DROP TRIGGER IF EXISTS memories_au;
      CREATE TRIGGER memories_au
        AFTER UPDATE OF name, description, body ON memories BEGIN
        INSERT INTO memories_fts(memories_fts, rowid, name, description, body)
        VALUES ('delete', old.id, old.name, old.description, old.body);
        INSERT INTO memories_fts(rowid, name, description, body)
        VALUES (new.id, new.name, new.description, new.body);
      END;
      INSERT INTO memories_fts(memories_fts) VALUES('rebuild');
    `);
    console.log(
      "store: memories_au 트리거 범위 축소(UPDATE OF name/description/body) + FTS 재구축",
    );
  }

  // ─── Memory 인덱스 티어링 P0: access_count/last_accessed/archived_at
  // idempotent ALTER 가드 (효율감사 P2a 계약 §0.1/§3.1, 2026-07-16) ──────────
  // 라이브 dev DB 는 이미 out-of-band ALTER 로 세 컬럼 보유(신규 CREATE 문 무영향
  // — IF NOT EXISTS). 신규 DB(설치·타 인스턴스·테스트)는 위 CREATE TABLE 에 이미
  // 세 컬럼이 있어 여기서도 no-op. 이 가드는 **과거에 이미 배포된, CREATE 문에
  // 컬럼이 없던 버전으로 만들어진 DB**(라이브 dev DB 포함— 그쪽은 실제로 out-of-band
  // 였을 수도, 혹은 아직 컬럼이 전혀 없을 수도 있음 — 확실히 하기 위해 항상 probe)를
  // 위한 안전망. system_prompt_hash 패턴 동형(PRAGMA table_info probe 후 부재 시 ADD).
  const memCols = handle
    .prepare(`PRAGMA table_info(memories)`)
    .all() as ColumnInfoRow[];
  if (!memCols.some((c) => c.name === "access_count")) {
    handle.exec(
      `ALTER TABLE memories ADD COLUMN access_count INTEGER NOT NULL DEFAULT 0`,
    );
  }
  if (!memCols.some((c) => c.name === "last_accessed")) {
    handle.exec(`ALTER TABLE memories ADD COLUMN last_accessed INTEGER`);
  }
  if (!memCols.some((c) => c.name === "archived_at")) {
    handle.exec(`ALTER TABLE memories ADD COLUMN archived_at INTEGER`);
  }
  // 핫 쿼리 커버 인덱스(계약 §3.1 선택 권고) — listMemoriesForIndex 의
  // WHERE archived_at IS NULL ORDER BY updated_at DESC 를 커버. 132행엔 성능상
  // 불필요하나 정합상 저비용 추가(CREATE INDEX IF NOT EXISTS 멱등).
  handle.exec(
    `CREATE INDEX IF NOT EXISTS idx_memories_live ON memories(archived_at, updated_at)`,
  );

  // ─── V8: messages_fts 도 dropLegacyMessages 에서 함께 폐기됨 (위 참조). ──

  // ─── Memory V2b: transcripts (jsonl ingest) + FTS5 ──────────────────────
  handle.exec(`
    CREATE TABLE IF NOT EXISTS transcripts (
      id                INTEGER PRIMARY KEY AUTOINCREMENT,
      claude_session_id TEXT NOT NULL,
      ts                INTEGER NOT NULL,
      role              TEXT NOT NULL,
      content           TEXT NOT NULL,
      -- 색인용 텍스트 — 조립 프리픽스가 **있을 때만** 채운다(없으면 NULL = 원문 사용).
      -- 아래 transcripts_fts_src 뷰 주석 참조. 원문(content)은 절대 안 건드린다.
      content_indexed   TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_transcripts_sid_ts
      ON transcripts(claude_session_id, ts);

    -- ★턴 간 도구 기억 (2026-09-27, docs/decisions/2026-09-27-codex-cross-turn-tool-memory.md).
    --  한 턴 안에 생긴 도구 호출·출력·중간 메시지(Responses 항목 JSON)를 그 턴의 **비서 답 행**에
    --  묶는다. 다음 턴 이력이 «사용자 → 도구 항목 → 비서 답» 으로 되살린다. 요약에 접힌 턴의 항목도
    --  **지우지 않는다**(다시 만들 수 없는 원기록) — 적재가 요약 워터마크 뒤만 읽어 핫 경로가 바운드된다.
    --  ★사용자 행에는 그 턴에 **보낸 그대로의** 사용자 메시지 하나가 묶인다(2026-09-28) — 다음 턴 이력이 그것으로
    --   되살려야 요청이 직전 요청의 연장이 되어 캐시를 탄다. 발화 원문과 같으면 안 묶는다.
    CREATE TABLE IF NOT EXISTS turn_items (
      transcript_id INTEGER NOT NULL,
      seq           INTEGER NOT NULL,
      item          TEXT NOT NULL,
      PRIMARY KEY (transcript_id, seq)
    );

    -- ★FTS 는 **조립 프리픽스를 뺀 텍스트**를 색인한다 (2026-08-10).
    --  claude 어댑터는 SDK jsonl 을 색인하는데 그 "user 메시지" 는 우리가 넘긴 조립 프롬프트
    --  전문(헌법+메모리+스킬 인덱스)이라, 사용자가 한 줄을 쳐도 25KB 가 저장된다. 원문은
    --  **그대로 보존한다**("정리 ≠ 삭제") — 대신 파생물인 **색인**만 정상화한다.
    --  실측: FTS 101.3MB → 47.0MB(−54MB), 검색 "게이트웨이" 154건 → 16건(138건이 헌법 오탐).
    --
    --  content_indexed 는 프리픽스가 **있을 때만** 채운다(없으면 NULL → 아래 뷰의
    --  COALESCE 가 원문을 쓴다). 그래서 본문이 두 벌 저장되는 일이 없다.
    --  ★뷰가 필요한 이유: FTS 의 rebuild 는 content= 소스를 **다시 읽는다**. 트리거에서만
    --   걸러내면 rebuild 한 번에 조용히 되돌아간다(이 파일 아래쪽이 실제로 rebuild 를 부른다).
    CREATE VIEW IF NOT EXISTS transcripts_fts_src AS
      SELECT id, COALESCE(content_indexed, content) AS content_indexed, role FROM transcripts;
    CREATE VIRTUAL TABLE IF NOT EXISTS transcripts_fts USING fts5(
      content_indexed, role,
      content='transcripts_fts_src', content_rowid='id',
      tokenize='trigram'
    );
    CREATE TRIGGER IF NOT EXISTS transcripts_ai AFTER INSERT ON transcripts BEGIN
      INSERT INTO transcripts_fts(rowid, content_indexed, role)
      VALUES (new.id, COALESCE(new.content_indexed, new.content), new.role);
    END;
    CREATE TRIGGER IF NOT EXISTS transcripts_ad AFTER DELETE ON transcripts BEGIN
      INSERT INTO transcripts_fts(transcripts_fts, rowid, content_indexed, role)
      VALUES ('delete', old.id, COALESCE(old.content_indexed, old.content), old.role);
    END;
    CREATE TRIGGER IF NOT EXISTS transcripts_au AFTER UPDATE ON transcripts BEGIN
      INSERT INTO transcripts_fts(transcripts_fts, rowid, content_indexed, role)
      VALUES ('delete', old.id, COALESCE(old.content_indexed, old.content), old.role);
      INSERT INTO transcripts_fts(rowid, content_indexed, role)
      VALUES (new.id, COALESCE(new.content_indexed, new.content), new.role);
    END;

    CREATE TABLE IF NOT EXISTS transcript_index (
      channel             TEXT NOT NULL,
      thread_key          TEXT NOT NULL,
      claude_session_id   TEXT NOT NULL,
      jsonl_path          TEXT NOT NULL,
      indexed_at          INTEGER NOT NULL,
      lines_indexed       INTEGER NOT NULL,
      PRIMARY KEY (channel, thread_key, claude_session_id)
    );
  `);

  // ─── transcript_index: 바이트 오프셋 (idempotent ALTER, 2026-08-01 A4a) ────
  // 종전엔 줄 수(lines_indexed)만 기억해서, 새 줄 몇 개를 얻으려고 **매 claude 턴마다
  // jsonl 전체를 동기로 읽었다**. 라이브 19.7MB 파일 실측 47ms 이벤트루프 정지 +
  // 270MB 피크 RSS(꼬리만 읽으면 0.7ms/42MB — 67배). 세션이 길수록 선형 증가, 상한 없음.
  // 바이트 위치를 같이 기억하면 그 지점부터만 읽으면 된다. NULL = 레거시 행(첫 1회
  // 전체 읽기로 채운다). 파일이 줄면(회전·절단) 역시 전체 재읽기로 안전 복귀.
  const txCols = handle
    .prepare(`PRAGMA table_info(transcript_index)`)
    .all() as ColumnInfoRow[];
  if (!txCols.some((c) => c.name === "bytes_indexed")) {
    handle.exec(`ALTER TABLE transcript_index ADD COLUMN bytes_indexed INTEGER`);
  }
  // 마지막으로 적재한 **대화 메시지**(최상위 user·assistant) uuid (2026-10-15 메시지 지점 가지치기) — 턴 저장이 «이번 답까지
  //  적재됐다» 를 파일을 다시 읽지 않고 확인한다(완료 턴 표식 발급 조건). 옛 행은 NULL = 확인 불가 = 표식 없음.
  if (!txCols.some((c) => c.name === "last_message_uuid")) {
    handle.exec(`ALTER TABLE transcript_index ADD COLUMN last_message_uuid TEXT`);
  }

  // ─── Memory V2.5: trigram tokenizer migration (contract §3.3) ───────────
  // FTS5 가상 테이블의 tokenizer 는 ALTER 불가 → DROP/RECREATE.
  // idempotency: sqlite_master.sql 에 tokenize='trigram' 포함 시 스킵.
  // 기반 테이블(memories/messages/transcripts) 과 트리거는 무수정.
  migrateFtsToTrigram(handle);

  // ─── Dashboard V2: bridge_tokens (contract §1.Q1) ───────────────────────
  // per-plugin token + role + expiry + revocation. token_hash 만 저장.
  handle.exec(`
    CREATE TABLE IF NOT EXISTS bridge_tokens (
      id            INTEGER PRIMARY KEY AUTOINCREMENT,
      token_hash    TEXT NOT NULL UNIQUE,
      label         TEXT NOT NULL,
      role          TEXT NOT NULL CHECK(role IN ('read','write','admin')),
      created_at    INTEGER NOT NULL,
      expires_at    INTEGER,
      revoked_at    INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_bridge_tokens_active
      ON bridge_tokens(revoked_at, expires_at);
  `);

  // ─── Scheduler v1: schedules (contract §2) ──────────────────────────────
  handle.exec(`
    CREATE TABLE IF NOT EXISTS schedules (
      id              INTEGER PRIMARY KEY AUTOINCREMENT,
      label           TEXT NOT NULL,
      cron_expr       TEXT NOT NULL,
      timezone        TEXT NOT NULL DEFAULT 'Asia/Seoul',
      prompt          TEXT NOT NULL,
      dest_channel    TEXT NOT NULL,
      dest_target     TEXT,
      enabled         INTEGER NOT NULL DEFAULT 1,
      created_at      INTEGER NOT NULL,
      updated_at      INTEGER NOT NULL,
      last_fired_at   INTEGER,
      last_status     TEXT,
      last_error      TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_schedules_enabled ON schedules(enabled);
  `);

  // ─── Scheduler v1.1: schedules.trigger_type (reboot trigger) ────────────
  // Idempotent ALTER TABLE ADD COLUMN — system_prompt_hash 패턴 동형.
  // 기존 row 는 DEFAULT 'cron' 으로 채워져 v1 회귀 0.
  const schedCols = handle
    .prepare(`PRAGMA table_info(schedules)`)
    .all() as ColumnInfoRow[];
  const hasTriggerType = schedCols.some((c) => c.name === "trigger_type");
  if (!hasTriggerType) {
    handle.exec(
      `ALTER TABLE schedules ADD COLUMN trigger_type TEXT NOT NULL
         DEFAULT 'cron' CHECK(trigger_type IN ('cron','reboot','once'))`,
    );
  }

  // ─── schedule_runs (2026-09-28) — 스케줄 발화 기록 ───────────────────────────
  //  «직전 N회» 경계를 **발화 시각**으로 구한다. 종전엔 대화 기록에서 «프롬프트 앞 40자로 시작하는 사용자 턴» 을 찾아,
  //  프롬프트를 고치면 이전 발화를 못 찾아 정책이 안 먹혔다(Windows 리뷰 인계 1번). 대화가 남은 발화만 적는다(runner).
  //  스케줄마다 최근 `KEEP_RUNS_MAX` 개만 남긴다(경계 계산엔 N번째까지만 필요) — 핫 경로 바운드.
  handle.exec(`
    CREATE TABLE IF NOT EXISTS schedule_runs (
      schedule_id INTEGER NOT NULL,
      ts          INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_schedule_runs_sid_ts ON schedule_runs(schedule_id, ts);
  `);

  // ─── schedules.keep_runs (2026-09-26) — 스케줄 이력 정책 ────────────────────
  //  NULL = 계속(현행 — 기존·신규 모두 기본), 0 = 매번 새로 시작, N = 직전 N회만 유지.
  //  매일 도는 스케줄이 이력을 계속 이어 첫 요청이 18만→29만 토큰으로 불던 것.
  if (!schedCols.some((c) => c.name === "keep_runs")) {
    handle.exec(`ALTER TABLE schedules ADD COLUMN keep_runs INTEGER`);
  }
  // ─── schedules.run_at · origin_thread_key (2026-10-20) — 한 번 타이머(`once`)·만든 대화에서 처리. NULL = 종전(기존 스케줄 전부 — 자동 전환 없음).
  if (!schedCols.some((c) => c.name === "run_at")) handle.exec(`ALTER TABLE schedules ADD COLUMN run_at INTEGER`);
  if (!schedCols.some((c) => c.name === "origin_thread_key")) handle.exec(`ALTER TABLE schedules ADD COLUMN origin_thread_key TEXT`);
  // ─── scheduler_alive (2026-10-20) — 스케줄러가 «살아 있던 마지막 시각». 놓친 실행 보충이 **데몬이 꺼져 있던 구간**만 보게(적대 검토 #5·#6:
  //  마지막 기록 이후로 재면 `/stop` 한 실행·꺼 뒀다 켠 스케줄까지 재시작마다 다시 돌았다). 한 줄짜리 표.
  handle.exec(`CREATE TABLE IF NOT EXISTS scheduler_alive (id INTEGER PRIMARY KEY CHECK (id = 1), ts INTEGER NOT NULL)`);
  // ★옛 제약이 `once` 를 막는다 — SQLite 는 CHECK 를 고칠 수 없어 **표를 다시 만든다**(한 번, 트랜잭션 안). 행·id 그대로 옮기고
  //  AUTOINCREMENT 순번도 옮긴다: 순번이 내려가면 지운 스케줄의 id 가 다시 쓰여 새 스케줄이 옛 전용 세션(`scheduler:<id>`)의 이력을 물려받는다.
  const schedSql = (handle.prepare(`SELECT sql FROM sqlite_master WHERE type='table' AND name='schedules'`).get() as { sql: string } | undefined)?.sql ?? "";
  if (schedSql.includes("IN ('cron','reboot')")) {
    const cols = "id, label, cron_expr, timezone, prompt, dest_channel, dest_target, enabled, created_at, updated_at, last_fired_at, last_status, last_error, trigger_type, keep_runs, run_at, origin_thread_key";
    handle.transaction(() => {
      const seq = (handle.prepare(`SELECT seq FROM sqlite_sequence WHERE name='schedules'`).get() as { seq: number } | undefined)?.seq;
      handle.exec(`
        CREATE TABLE schedules_v2 (
          id INTEGER PRIMARY KEY AUTOINCREMENT, label TEXT NOT NULL, cron_expr TEXT NOT NULL, timezone TEXT NOT NULL DEFAULT 'Asia/Seoul',
          prompt TEXT NOT NULL, dest_channel TEXT NOT NULL, dest_target TEXT, enabled INTEGER NOT NULL DEFAULT 1,
          created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, last_fired_at INTEGER, last_status TEXT, last_error TEXT,
          trigger_type TEXT NOT NULL DEFAULT 'cron' CHECK(trigger_type IN ('cron','reboot','once')),
          keep_runs INTEGER, run_at INTEGER, origin_thread_key TEXT
        );
        INSERT INTO schedules_v2 (${cols}) SELECT ${cols} FROM schedules;
        DROP TABLE schedules;
        ALTER TABLE schedules_v2 RENAME TO schedules;
        CREATE INDEX IF NOT EXISTS idx_schedules_enabled ON schedules(enabled);
      `);
      if (seq !== undefined) {
        handle.prepare(`UPDATE sqlite_sequence SET seq = MAX(seq, ?) WHERE name='schedules'`).run(seq);
        handle.prepare(`INSERT INTO sqlite_sequence (name, seq) SELECT 'schedules', ? WHERE NOT EXISTS (SELECT 1 FROM sqlite_sequence WHERE name='schedules')`).run(seq);
      }
    })();
  }

  // ─── file-watch trigger v1: watches (contract §3) ───────────────────────
  handle.exec(`
    CREATE TABLE IF NOT EXISTS watches (
      id              INTEGER PRIMARY KEY AUTOINCREMENT,
      label           TEXT NOT NULL,
      path            TEXT NOT NULL,
      pattern         TEXT,
      recursive       INTEGER NOT NULL DEFAULT 1,
      debounce_ms     INTEGER NOT NULL DEFAULT 500,
      event_filter    TEXT NOT NULL DEFAULT 'all',
      prompt          TEXT NOT NULL,
      dest_channel    TEXT NOT NULL,
      dest_target     TEXT,
      enabled         INTEGER NOT NULL DEFAULT 1,
      created_at      INTEGER NOT NULL,
      updated_at      INTEGER NOT NULL,
      last_fired_at   INTEGER,
      last_path       TEXT,
      last_event      TEXT,
      last_status     TEXT,
      last_error      TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_watches_enabled ON watches(enabled);
  `);

  // 기존 행은 deliver. 기존 once 테이블 재작성 이후에 더해 필드를 잃지 않는다.
  if (!(handle.prepare(`PRAGMA table_info(schedules)`).all() as Array<{ name: string }>).some((c) => c.name === "report_default")) {
    handle.exec(`ALTER TABLE schedules ADD COLUMN report_default TEXT NOT NULL DEFAULT 'deliver'`);
  }
  // ─── schedules.end_at (2026-12-21) — 반복 예약의 종료 시각(ms, 배타). NULL = 끝 없음(기존 행 전부 — 소급 변경 없음).
  //  ★표 재생성(위 once 제약) **뒤**에 둔다 — 앞에 두면 옛 제약 DB 에서 재생성이 열 목록에 없는 새 열을 버린다.
  if (!(handle.prepare(`PRAGMA table_info(schedules)`).all() as Array<{ name: string }>).some((c) => c.name === "end_at")) {
    handle.exec(`ALTER TABLE schedules ADD COLUMN end_at INTEGER`);
  }
  // ─── schedules.rerun_at (2026-12-26) — 한도로 실패한 전용 세션 회차를 다시 실행할 시각(ms). NULL = 없음. 표 재생성 **뒤**(위 end_at 과 같은 이유).
  if (!(handle.prepare(`PRAGMA table_info(schedules)`).all() as Array<{ name: string }>).some((c) => c.name === "rerun_at")) {
    handle.exec(`ALTER TABLE schedules ADD COLUMN rerun_at INTEGER`);
  }
  // ─── schedules.wait_path (2026-12-26) — 한 번 타이머가 기다리는 경로. NULL = 보통 타이머·예약(기존 행 전부). 표 재생성 **뒤**(위와 같은 이유).
  if (!(handle.prepare(`PRAGMA table_info(schedules)`).all() as Array<{ name: string }>).some((c) => c.name === "wait_path")) {
    handle.exec(`ALTER TABLE schedules ADD COLUMN wait_path TEXT`);
  }

  // ─── watches.keep_runs + watch_runs (2026-10-19) — 감시 이력 정책 ───────────────
  //  스케줄 `keep_runs`·`schedule_runs` 와 같은 뜻·같은 판정(`applyRunHistory`·`trigger-runs.ts`). NULL = 계속(기본 — 기존 감시 동작 불변).
  //  회사 PC 10-19: 감시 스레드가 자기 옛 답(«5발 유지»)을 이력으로 이어받아 사용자 정정 뒤에도 같은 답을 냈다(추정 기제).
  {
    const watchCols = handle.prepare(`PRAGMA table_info(watches)`).all() as Array<{ name: string }>;
    if (!watchCols.some((c) => c.name === "keep_runs")) handle.exec(`ALTER TABLE watches ADD COLUMN keep_runs INTEGER`);
    // ─── watches.origin_thread_key (2026-10-20) — 감시를 만든 대화에서 처리. NULL = 전용 세션(기존 감시 전부 — 자동 전환 없음).
    if (!watchCols.some((c) => c.name === "origin_thread_key")) handle.exec(`ALTER TABLE watches ADD COLUMN origin_thread_key TEXT`);
    if (!watchCols.some((c) => c.name === "report_default")) handle.exec(`ALTER TABLE watches ADD COLUMN report_default TEXT NOT NULL DEFAULT 'deliver'`);
  }
  handle.exec(`
    CREATE TABLE IF NOT EXISTS watch_runs (
      watch_id INTEGER NOT NULL,
      ts       INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_watch_runs_wid_ts ON watch_runs(watch_id, ts);
  `);

  // ─── 백그라운드 매니저 잡 영속 (메타만 — 재시작 정직 통지용, 2026-06-19) ─────────
  // 런타임 진실 소스는 core/worker-jobs.ts 의 in-memory Map(핫패스 무변경). 이 테이블은
  // *재시작 생존*만 담당 — 부팅 시 status='running' 잔류 = 그 잡을 돌던 프로세스가 죽었음
  // → 중단으로 보고. result/error 본문은 비영속(option b: 메타 영속 + 정직 통지, 풀 재개 아님).
  handle.exec(`
    CREATE TABLE IF NOT EXISTS worker_jobs (
      job_id          TEXT PRIMARY KEY,
      label           TEXT NOT NULL,
      thread_key      TEXT NOT NULL,
      channel         TEXT NOT NULL,
      channel_user_id TEXT NOT NULL,
      status          TEXT NOT NULL,
      started_at      INTEGER NOT NULL,
      finished_at     INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_worker_jobs_status ON worker_jobs(status);
  `);

  // ─── 매니저 통지 dest threading: worker_jobs.notify_channel/notify_target ────
  // Idempotent ALTER TABLE ADD COLUMN — schedules.trigger_type 패턴 동형.
  // generic 통지 좌표(채널 무관 데이터) 영속 — 스케줄 발화 매니저가 재시작 후에도
  // 올바른 telegram chatId 등으로 완료/실패 통지 도달하게. NULL 허용 = 미지정(=기존
  // 텔레그램 직접 발화 매니저)이면 core 폴백(job.channel/threadKey)으로 회귀 0.
  // 신규 DB: CREATE 직후 probe 에 없음 → ADD. 반복 부팅: 이미 존재 → skip.
  const wjCols = handle
    .prepare(`PRAGMA table_info(worker_jobs)`)
    .all() as ColumnInfoRow[];
  if (!wjCols.some((c) => c.name === "notify_channel")) {
    handle.exec(`ALTER TABLE worker_jobs ADD COLUMN notify_channel TEXT`);
  }
  if (!wjCols.some((c) => c.name === "notify_target")) {
    handle.exec(`ALTER TABLE worker_jobs ADD COLUMN notify_target TEXT`);
  }

  // ─── 서브·매니저 통합: worker_jobs.kind/agent_name (2026-07-03, ADR subagent-worker-unify) ──
  // 잡 관측 체계를 매니저+서브에이전트 공용으로 통합. kind='worker'(detached, run_in_background)
  // | 'agent'(awaited 서브에이전트). agent_name = 서브에이전트 정의 이름(대시보드 라벨). NULL
  // 허용 + DEFAULT 'worker' → 기존 매니저 레코드 100% 호환(재시작 복구 시 kind 없으면 worker).
  // notify_channel 패턴 동형(idempotent probe+ADD). awaited 는 별 컬럼 아닌 kind==='agent' 파생.
  if (!wjCols.some((c) => c.name === "kind")) {
    handle.exec(
      `ALTER TABLE worker_jobs ADD COLUMN kind TEXT NOT NULL DEFAULT 'worker'`,
    );
  }
  if (!wjCols.some((c) => c.name === "agent_name")) {
    handle.exec(`ALTER TABLE worker_jobs ADD COLUMN agent_name TEXT`);
  }
  // ─── 실행 축 분리: worker_jobs.detached (2026-08-19, ADR background-subagents Q0) ──
  // ★위 줄의 "awaited 는 별 컬럼 아닌 kind==='agent' 파생" 은 `spawn_agent(wait:false)` 가
  //  생기면서 **거짓이 됐다**. `kind` 는 두 가지를 겸하고 있었다 —
  //    실행 의미(기다리나) + 표시 의미(에이전트냐 매니저냐)
  //  백그라운드 서브는 그 조합에 자리가 없다(agent 인데 detached). 겸직을 풀어 표시는
  //  `kind`, 실행은 이 컬럼이 진다.
  //  ★파생이 아니라 **컬럼**인 이유: parentJobId 는 threadKey 규약에 이미 적혀 있어서
  //   파생이 맞았지만, "기다렸나" 는 어디에도 안 적힌 사실이다. 없는 것을 짜내려고
  //   다른 필드(channelUserId 등)에 의미를 얹으면 그게 우연한 인코딩이 된다.
  //  DEFAULT 0 = 기존 레코드는 전부 awaited/매니저 취급 → 재시작 복구 회귀 0.
  if (!wjCols.some((c) => c.name === "detached")) {
    handle.exec(
      `ALTER TABLE worker_jobs ADD COLUMN detached INTEGER NOT NULL DEFAULT 0`,
    );
  }
  // ─── 완료 보고 복구: 원결과·원오류·통지 전달 상태 (2026-10-31, 설계 docs/decisions/2026-10-31-completion-report-recovery-design.md §4-2) ──
  // ★«메타만» 이던 이 표가 원결과·원오류를 갖는다 — 재시작 뒤에도 정식 조회(`read_worker_result`·대시보드)로 읽히게. 같은 행이라
  //  보관 상한(최신 1,000 종료 행)이 그대로 수명을 정한다. 전달 상태(notice_*)의 정본은 이 표 하나다(메모리 미러 없음).
  //  `*_chars` = 원문 **전체** 길이(JS length = UTF-16 코드 단위) — 읽은 값이 더 짧으면 저장 상한으로 앞부분만 보존한 것이다.
  //  ★구버전 행(새 열 NULL)은 «기록 없음» 으로 읽는다(자동 회수 안 함 · 본문 없음을 사유와 함께 말한다).
  for (const [name, decl] of [
    ["result_text", "TEXT"],
    ["result_chars", "INTEGER"],
    ["error_text", "TEXT"],
    ["error_chars", "INTEGER"],
    ["error_name", "TEXT"],
    ["notice_state", "TEXT"],
    ["notice_session", "TEXT"],
    ["notice_attempts", "INTEGER NOT NULL DEFAULT 0"],
    ["notice_at", "INTEGER"],
  ] as const) {
    if (!wjCols.some((c) => c.name === name)) handle.exec(`ALTER TABLE worker_jobs ADD COLUMN ${name} ${decl}`);
  }
  // 사람 메시지마다 한 번 도는 회수 조회용 — 미전달 행만 담는 부분 색인(평시 0행).
  handle.exec(
    `CREATE INDEX IF NOT EXISTS idx_worker_jobs_notice ON worker_jobs(notice_session) WHERE notice_state = 'undelivered'`,
  );

  // ─── 프로젝트 레지스트리 인덱스 (2026-07-06, ADR projects-feature) ──────────────
  // 등록된 프로젝트 경로 조회 캐시. ★진실은 각 폴더 <path>/PROJECT.md — 이 테이블은
  // 대시보드/조회용 인덱스일 뿐(self-growth SELF_GROWTH.md+SQLite 하이브리드 동형).
  // 코어는 프로젝트를 데이터 스키마로만 앎(파일 진실 참조 0, 단방향). CREATE IF NOT EXISTS 멱등.
  handle.exec(`
    CREATE TABLE IF NOT EXISTS projects (
      path          TEXT PRIMARY KEY,
      name          TEXT NOT NULL,
      status        TEXT NOT NULL,
      description   TEXT,
      registered_at INTEGER NOT NULL,
      updated_at    INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_projects_updated ON projects(updated_at);
  `);

  // ─── 관측 이벤트 영속 (감사·메트릭 — 2026-06-19) ──────────────────────────────
  // EventBus 는 비영속 ring buffer(hot cache)뿐 — 재시작 시 이력 소실. 이 테이블은
  // *의미있는* 이벤트(에러·발화·lifecycle·memory.write 등; 고volume 스트리밍/본문 제외)를
  // 영속해 감사(누가/언제/무슨 일)와 메트릭 기반을 만든다. core/event-persist.ts 의
  // 단일 subscriber 가 기록(publish() 무수정 — 데이터로 확장). 보존 한도로 무한증가 방지.
  handle.exec(`
    CREATE TABLE IF NOT EXISTS events (
      id      INTEGER PRIMARY KEY AUTOINCREMENT,
      ts      INTEGER NOT NULL,
      type    TEXT NOT NULL,
      payload TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_events_type_ts ON events(type, ts);
  `);

  // ─── /model V1: per-session model override (Claude Code 슈퍼셋 — 2026-05-28) ──
  // 사용자가 채널에서 `/model <provider:model>` 로 메인 turn 모델을 세션별로 override.
  // `threads` 와 *분리된* 테이블 → `/reset` 가 영향 0 (threads 만 DELETE). 사용자 명시
  // `/model reset` 만 override 해제. 키 = (channel, thread_key) — Claude Code 의
  // 세션 단위 모델 선택 답습. 결정노트 2026-05-27-region-unification §gap "메인 모델
  // 동적 전환" 의 사용자-driven 갈래.
  handle.exec(`
    CREATE TABLE IF NOT EXISTS session_model_override (
      channel     TEXT NOT NULL,
      thread_key  TEXT NOT NULL,
      model_spec  TEXT NOT NULL,
      updated_at  INTEGER NOT NULL,
      PRIMARY KEY (channel, thread_key)
    );
  `);

  // ─── 세션 모델 *프로파일* 선택 (대시보드 드롭다운, 2026-07-19, ADR
  //     _workspace/model-dropdown_architect_contract.md §1) ────────────────────
  // session_model_override(raw specs)의 *mirror* 별 테이블. 저장값 = **프로파일 이름**만
  // (constraint 3: raw model id 미노출). 코어(router)가 resolveProfileChain 으로 이름을
  // 해석(constraint 1). override 와 분리된 별 테이블이라 서로 clobber 0 이고, 세션
  // clear/reset(deleteSession)의 override DELETE 에 **의도적으로 포함하지 않는다** —
  // 프로파일 선택은 대화 리셋을 가로질러 sticky(durable UI 선호, 계약 §2).
  handle.exec(`
    CREATE TABLE IF NOT EXISTS session_model_profile (
      channel      TEXT NOT NULL,
      thread_key   TEXT NOT NULL,
      profile_name TEXT NOT NULL,
      updated_at   INTEGER NOT NULL,
      PRIMARY KEY (channel, thread_key)
    );

    -- ─── 세션에 연결한 프로젝트 (2026-10-08, docs/decisions/2026-10-08-session-project-links.md) ──
    -- 키는 세션 id 하나 — 채널 무관(대시보드에서 연결하면 텔레그램에서 이어가도 같다). 여러 개.
    -- 대화 리셋(/clear)과 무관하게 남는다(프로파일과 같은 성격의 세션 설정).
    CREATE TABLE IF NOT EXISTS session_projects (
      thread_key   TEXT NOT NULL,
      project_path TEXT NOT NULL,
      linked_at    INTEGER NOT NULL,
      PRIMARY KEY (thread_key, project_path)
    );

    -- ─── 채널→세션 바인딩 (2026-07-28, ADR channel-session-decoupling §D5 확장점 (b)) ──
    -- 세션 셀렉터가 없는 채널(텔레그램·CLI)이 "이 대화방은 이 세션" 을 **영속**으로 기억한다.
    -- 대시보드 탭은 브라우저 localStorage 라 그 브라우저에서만 유지되는데, 이쪽은 서버라
    -- 재시작·기기교체와 무관하게 유지된다. 키 = (채널, 채널주소) — 같은 사람이라도 DM 과
    -- 그룹은 다른 대화방이므로 각각 따로 묶인다(사용자 확정 2026-07-28).
    -- 행이 없으면 = 바인딩 없음 = 기본 세션(기존 동작 그대로, 회귀 0).
    CREATE TABLE IF NOT EXISTS channel_session_binding (
      channel         TEXT NOT NULL,
      channel_address TEXT NOT NULL,
      session_id      TEXT NOT NULL,
      updated_at      INTEGER NOT NULL,
      PRIMARY KEY (channel, channel_address)
    );

    -- ─── 발신 메시지 → 발원 세션 (2026-08-10) ───────────────────────────────
    -- "답장하면 그 답이 나온 세션으로 보낸다" 를 위한 매핑. egress 로 한 텔레그램
    -- 대화에 **여러 세션의 답이 섞여** 오게 되면서 필요해졌다 — 답장이 그걸 가르는
    -- 자연스러운 UI 인데, 종전엔 message_id 를 그냥 버려서(sendOutgoing 이 void)
    -- "이 메시지가 어느 세션 것인지" 를 알 방법이 아예 없었다.
    -- 행이 없으면 = 매핑 없음 = 현재 세션(기존 동작 그대로, 회귀 0).
    CREATE TABLE IF NOT EXISTS outbound_message_session (
      channel         TEXT NOT NULL,
      channel_address TEXT NOT NULL,
      message_id      TEXT NOT NULL,
      session_id      TEXT NOT NULL,
      ts              INTEGER NOT NULL,
      PRIMARY KEY (channel, channel_address, message_id)
    );
    CREATE INDEX IF NOT EXISTS idx_outbound_msg_ts ON outbound_message_session (ts);

    -- ─── 채널 메시지 → 대화 기록 행 (2026-10-19) ─────────────────────────────
    -- 답글 대상 원문을 **정확히** 짚는 재료(텔레그램 reply_to_message.message_id → chat_log.id). 위 표는 «어느 세션»,
    -- 이 표는 «어느 행» 이다 — 반환값이 다르므로 섞지 않는다. 대화 기록을 쓰는 자리(event-persist)가 행 id 를 받아 남긴다.
    CREATE TABLE IF NOT EXISTS chat_message_refs (
      channel         TEXT NOT NULL,
      channel_address TEXT NOT NULL,
      message_id      TEXT NOT NULL,
      chat_id         INTEGER NOT NULL,
      ts              INTEGER NOT NULL,
      PRIMARY KEY (channel, channel_address, message_id)
    );
    CREATE INDEX IF NOT EXISTS idx_chat_message_refs_ts ON chat_message_refs (ts);
  `);

  // ─── 스킬 사용 텔레메트리 (2026-06-24) ────────────────
  // events(ring 10k prune)는 *장기* 스킬 카운트 부적합(오래된 호출 잘림) → 전용 누적
  // 테이블. 코어 `invoke_skill` 이 성공 호출마다 멱등 upsert(count+1, last_used 갱신 — 2026-10-15~). 기존
  // CREATE TABLE IF NOT EXISTS 들과 동형 멱등(신규 테이블이라 IF NOT EXISTS 로 충분 —
  // ALTER 로직 0). 역할 분리: 시점 상관=events / 장기 누적 카운트=skill_usage.
  handle.exec(`
    CREATE TABLE IF NOT EXISTS skill_usage (
      skill_name   TEXT PRIMARY KEY,
      invoke_count INTEGER NOT NULL DEFAULT 0,
      last_used_at INTEGER NOT NULL
    );
  `);

  // ─── 스킬 결과 축 (2026-06-24) ──────────────────────────
  // invoke_count 위에 *성공/실패* 누적 열 — 옛 자가성장 플러그인(2026-11-03 제거)이 쓰던 것. 쓰는 쪽이 없어 값이 멈춘 채
  // 남는다(열 삭제는 마이그레이션이라 하지 않는다). 멱등 ALTER ADD COLUMN(schedules.trigger_type /
  // worker_jobs.notify_* 패턴 동형) — PRAGMA table_info probe 후 부재 시만 추가. DEFAULT 0 으로 기존 row 회귀 0.
  const skillUsageCols = handle
    .prepare(`PRAGMA table_info(skill_usage)`)
    .all() as ColumnInfoRow[];
  if (!skillUsageCols.some((c) => c.name === "success_count")) {
    handle.exec(
      `ALTER TABLE skill_usage ADD COLUMN success_count INTEGER NOT NULL DEFAULT 0`,
    );
  }
  if (!skillUsageCols.some((c) => c.name === "fail_count")) {
    handle.exec(
      `ALTER TABLE skill_usage ADD COLUMN fail_count INTEGER NOT NULL DEFAULT 0`,
    );
  }

  // ─── 6b: codex 대화 히스토리 롤링 요약 압축 (architect contract §6b, 2026-06-19) ──
  // codex(ChatGPT 비공식 백엔드)는 resume API 가 없어 매 턴 전체 히스토리를 input[]
  // 으로 재전송한다. loadThreadHistory 의 oldest-drop(상한 초과 시 버림)이 긴 대화의
  // 초반 맥락을 통째 소실 → 버리는 대신 오래된 턴을 요약 1덩어리로 압축해 보존한다.
  // claude 는 SDK resume+자동 compaction 이라 무관 → 이 테이블은 codex 한정(LLM-agnostic
  // #2: codex 결함을 codex 안에서 닫음). thread_key = 어댑터 무관 단일 히스토리 키
  // (transcript_index.thread_key 와 동일 의미). compacted_through = 요약에 접힌 마지막
  // transcript id (loadThreadHistory 의 ts ASC, id ASC 타임라인 기준 watermark).
  handle.exec(`
    CREATE TABLE IF NOT EXISTS thread_summaries (
      thread_key        TEXT PRIMARY KEY,
      summary           TEXT NOT NULL,
      compacted_through INTEGER NOT NULL,
      updated_at        INTEGER NOT NULL,
      merged_until      INTEGER
    );
  `);
  // Claude 가 압축하며 만든 요약(2026-12-25) — 대화·SDK 세션마다 한 줄. 우리가 접은 요약과 섞지 않고 읽을 때 합친다(`thread-summaries.ts`).
  //  through = 이 요약이 대신할 수 있는 마지막 transcript id · at = 저장 시각(글이 언제까지의 내용을 품었나). `merged_until` = 우리 요약에
  //  합쳐진 줄들의 가장 늦은 at.
  handle.exec(`
    CREATE TABLE IF NOT EXISTS thread_sdk_summaries (
      thread_key TEXT NOT NULL,
      session_id TEXT NOT NULL,
      summary    TEXT NOT NULL,
      through    INTEGER NOT NULL,
      at         INTEGER NOT NULL,
      PRIMARY KEY (thread_key, session_id)
    );
  `);
  if (!(handle.prepare(`PRAGMA table_info(thread_summaries)`).all() as ColumnInfoRow[]).some((c) => c.name === "merged_until")) {
    handle.exec(`ALTER TABLE thread_summaries ADD COLUMN merged_until INTEGER`);
  }

  // 대화별 글자당 토큰(2026-09-30) — 이력 예산을 모델 창(토큰)에 맞추는 재료. 마지막 요청의 «보낸 글자 / 실제 입력 토큰» 한 행.
  //  재시작 뒤 첫 요청이 보수값으로 예산을 줄여 멀쩡한 이력을 접지 않게 영속한다(`store/token-density.ts`).
  handle.exec(`
    CREATE TABLE IF NOT EXISTS thread_token_density (
      thread_key  TEXT PRIMARY KEY,
      chars       INTEGER NOT NULL,
      tokens      INTEGER NOT NULL,
      updated_at  INTEGER NOT NULL
    );
  `);

  // ─── Context boundary watermark (/reset·/clear P0, 2026-07-10) ──────────────
  // 리셋 = 삭제 아니라 경계선. threadKey 별 boundary_ts(epoch ms) 이후 transcript 만
  // loadThreadHistory·loadThreadHistoryWithIds 가 반환 → codex/openai 가 과거 턴을
  // 재주입하던 P0 버그를 단일 enforcement point 로 차단(3어댑터 parity, claude
  // foreign-delta 도 이 함수 경유라 자동 상속). transcripts 는 물리 보존(FTS 검색·
  // 대시보드 chat_log 이력 유지). ★전용 테이블인 이유: claude 리셋의 deleteSession 이
  // `threads` 행을 지우므로 boundary 를 거기 두면 함께 소실 → boundary 는 리셋을
  // *가로질러* 살아남아야 필터가 유효. 신규 테이블이 threads 컬럼 수정보다 블래스트
  // 반경 최소. CREATE IF NOT EXISTS 멱등 — 기존 tiguclaw.db 에 안전 적용.
  handle.exec(`
    CREATE TABLE IF NOT EXISTS context_boundaries (
      channel     TEXT NOT NULL,
      thread_key  TEXT NOT NULL,
      boundary_ts INTEGER NOT NULL,
      created_at  INTEGER NOT NULL,
      PRIMARY KEY (channel, thread_key)
    );
  `);

  // 대화·작업의 압축 횟수(2026-12-30) — 뜻과 규칙은 `thread-compactions.ts` 머리말. 줄이 없으면 «모름» 이다.
  handle.exec(`
    CREATE TABLE IF NOT EXISTS thread_compactions (
      thread_key  TEXT PRIMARY KEY,
      boundary_ts INTEGER NOT NULL,
      count       INTEGER NOT NULL,
      unsure      INTEGER NOT NULL,
      updated_at  INTEGER NOT NULL
    );
  `);

  // ─── 대화 가지 (2026-10-15, docs/decisions/2026-10-14-conversation-fork-design.md §2) ──
  // 가지당 한 행 — 만든 뒤 **바뀌지 않는다**(부모의 이후 /clear·새 기록·삭제가 기존 가지의 소속을 못 바꾸게).
  //  through_transcript_id T = 물려받는 부모 기록의 상한(transcripts.id) · through_chat_id Tc = 화면 기록 상한(chat_log.id)
  //  sdk_session_id = Claude SDK 복제본 sid(없으면 NULL) · sdk_included_through S = 그 복제본이 담은 마지막 행 id.
  handle.exec(`
    CREATE TABLE IF NOT EXISTS thread_lineage (
      channel               TEXT NOT NULL,
      thread_key            TEXT NOT NULL,
      parent_key            TEXT NOT NULL,
      through_transcript_id INTEGER NOT NULL,
      through_chat_id       INTEGER NOT NULL,
      sdk_session_id        TEXT,
      sdk_included_through  INTEGER,
      created_at            INTEGER NOT NULL,
      PRIMARY KEY (channel, thread_key)
    );
  `);
  // 갈라진 **시각** (2026-10-15 메시지 지점 가지치기) — 도구 스텝(시각만 있는 기록)을 이 시각까지 물려받는다. 끝에서 가르면 만든 시각과
  //  같고, 메시지에서 가르면 그 답의 시각이다. 옛 행 NULL = `created_at`.
  {
    const linCols = handle.prepare(`PRAGMA table_info(thread_lineage)`).all() as ColumnInfoRow[];
    if (!linCols.some((c) => c.name === "through_ts")) handle.exec(`ALTER TABLE thread_lineage ADD COLUMN through_ts INTEGER`);
  }

  // ─── 대시보드 대화 이력 영속 (기능 B, 2026-06-25) ──────────────────────────────
  // 대시보드 채팅이 EventBus 인메모리 ring(최근 50)으로만 그려져 재시작 시 소실. transcripts
  // 는 raw 모델 I/O(사용자 턴에 system-reminder 스캐폴딩 섞임)라 그대로 못 씀 → 깨끗한
  // `channel.message.in/out` 텍스트만 담는 전용 작은 테이블. 메시지당 insert 1줄(비용 무시).
  // role = 'user'|'assistant'. 기존 CREATE IF NOT EXISTS 들과 동형 멱등(신규 테이블이라
  // IF NOT EXISTS 로 충분 — ALTER 로직 0). 프루닝 없음(YAGNI — text 행은 작고 transcripts
  // 도 무한증가 중. 필요해지면 추가). idx_ts=최근 N 조회, idx_thread_ts=향후 per-thread 조회.
  handle.exec(`
    CREATE TABLE IF NOT EXISTS chat_log (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      ts          INTEGER NOT NULL,
      thread_key  TEXT NOT NULL,
      channel     TEXT NOT NULL,
      role        TEXT NOT NULL,
      text        TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_chat_log_ts ON chat_log(ts);
    CREATE INDEX IF NOT EXISTS idx_chat_log_thread_ts ON chat_log(thread_key, ts);
  `);

  // ─── chat_log: 대화 가시 이벤트 (idempotent ALTER, 2026-08-01) ──────────────
  // 종전엔 chat_log 가 **메시지만** 담았다. 그래서 선택지·통지처럼 채팅에 버블로 보이는
  // 것들이 DB 에 없어, 탭 이동(=/chat-history 로 복원)에서만 사라졌다. 복원 소스를 하나로
  // 모으려면 그것들도 여기 남아야 한다. kind=NULL 은 종전과 같은 일반 메시지.
  // data = 원본 payload JSON — 프런트가 **라이브와 같은 렌더러**로 그린다(문구를 서버가
  // 다시 짓지 않는다 — 같은 문장이 두 곳에서 조립되면 반드시 갈린다).
  const chatCols = handle.prepare(`PRAGMA table_info(chat_log)`).all() as ColumnInfoRow[];
  if (!chatCols.some((c) => c.name === "kind")) {
    handle.exec(`ALTER TABLE chat_log ADD COLUMN kind TEXT`);
  }
  if (!chatCols.some((c) => c.name === "data")) {
    handle.exec(`ALTER TABLE chat_log ADD COLUMN data TEXT`);
  }

  // 첨부 참조 메타(JSON, nullable) — 기존 DB 마이그레이션. 첨부 이미지/파일이 새로고침·과거
  // 이력에도 남게(base64 아닌 rel 경로 참조만). SQLite 는 ADD COLUMN IF NOT EXISTS 미지원 →
  // pragma 로 존재 확인 후 추가(threads 마이그레이션과 동형).
  const chatLogCols = handle
    .prepare(`SELECT name FROM pragma_table_info('chat_log')`)
    .all() as { name: string }[];
  if (!chatLogCols.some((c) => c.name === "attachments")) {
    handle.exec(`ALTER TABLE chat_log ADD COLUMN attachments TEXT`);
  }
  // ─── 어댑터 쿨다운 영속 (2026-07-28) ────────────────────────────────────────
  // 프로세스 메모리에만 있던 쿨다운이 재시작마다 사라져, 매 부팅 직후 죽은 백엔드를 다시
  // 두드렸다(실측 07-27: 부팅 22회 ↔ 429 22건). 절대 만료시각 1행으로 영속한다.
  handle.exec(`
    CREATE TABLE IF NOT EXISTS cooldowns (
      key      TEXT PRIMARY KEY,
      until_ts INTEGER NOT NULL
    );
  `);
  // ─── 세션 보관 (2026-07-29) ────────────────────────────────────────────────
  // 사용자가 세션을 "제거" 하면 **숨기되 기록은 남긴다**(사용자 확정). 삭제는 되돌릴 수
  // 없고 "콜드 레코드는 안 지운다" 원칙과 충돌한다 — 화면에서 사라지는 결과는 동일하다.
  // memories.archived_at 선례와 동형(멱등 ALTER).
  {
    const cols = handle
      .prepare(`PRAGMA table_info(threads)`)
      .all() as ColumnInfoRow[];
    if (!cols.some((c) => c.name === "archived_at")) {
      handle.exec(`ALTER TABLE threads ADD COLUMN archived_at INTEGER`);
    }
  }

  // ─── 쿨다운 주기 탐침 (2026-07-28) ─────────────────────────────────────────
  // 백엔드가 알려주는 해제 시각은 **힌트지 사실이 아니다** — codex 는 그 날짜보다 일찍
  // 풀리는 경우가 관측됐다(사용자 실측). 그래서 긴 쿨다운은 몇 시간에 한 번 실제로
  // 찔러본다. 마지막 탐침 시각을 영속해 재시작이 탐침 폭주로 이어지지 않게 한다.
  // 멱등 ALTER(기존 DB 는 컬럼만 추가, 신규는 위 CREATE 후 여기서 추가 — 같은 결과).
  {
    const cols = handle
      .prepare(`PRAGMA table_info(cooldowns)`)
      .all() as ColumnInfoRow[];
    if (!cols.some((c) => c.name === "last_probe_ts")) {
      handle.exec(`ALTER TABLE cooldowns ADD COLUMN last_probe_ts INTEGER`);
    }
  }

  // 시스템 통지 표식(2026-07-27) — 스케줄 실패·자가 점검 같은 인프라 통지가 비서 발화와
  // 같은 role='assistant' 로 저장돼, 새로고침하면 구분이 완전히 사라졌다. ★role 값을 늘리지
  // 않고 **additive 컬럼**으로 둔다 — role='assistant' 로 필터하는 기존 소비자(자가 점검
  // 스윕·이력 렌더·전체활동)의 동작을 그대로 두기 위해서다(NULL/0 = 종전 동작).
  if (!chatLogCols.some((c) => c.name === "notice")) {
    handle.exec(`ALTER TABLE chat_log ADD COLUMN notice INTEGER`);
  }
  // 실제 응답 모델(2026-07-27) — 답변이 *어느 모델로* 나왔는지. 활동 이벤트에만 있으면
  // 활동이 다른 스레드(스케줄 등)에 속한 답변은 표시할 길이 없다(실측: 세션 답변 12건 중
  // 11건 미표시). 메시지에 직접 붙여 경로 무관하게 같은 값이 보이게 한다. 구 행은 NULL.
  if (!chatLogCols.some((c) => c.name === "model")) {
    handle.exec(`ALTER TABLE chat_log ADD COLUMN model TEXT`);
  }
  // 실제로 보낸 추론 강도·턴 비용(2026-09-29) — 종전엔 실시간 카드에만 떠서 새로고침·다른 기기에선 사라졌다
  //  (비용 줄은 도입부터 그랬다). 모델과 같은 자리(답변 행)에 붙인다. 구 행은 NULL = 표시 없음.
  if (!chatLogCols.some((c) => c.name === "reasoning")) {
    handle.exec(`ALTER TABLE chat_log ADD COLUMN reasoning TEXT`);
  }
  if (!chatLogCols.some((c) => c.name === "spend")) {
    handle.exec(`ALTER TABLE chat_log ADD COLUMN spend TEXT`);
  }
  // 완료 턴 표식(JSON, 2026-10-15 메시지 지점 가지치기) — 저장이 확인된 정상 답에만. 옛 행 NULL = 그 답에선 갈라낼 수 없다.
  if (!chatLogCols.some((c) => c.name === "turn")) {
    handle.exec(`ALTER TABLE chat_log ADD COLUMN turn TEXT`);
  }

  // ─── 한도 자동 이어가기 상태 (2026-10-23, 설계 2026-10-22-limit-auto-resume §3.4) ─────────
  // 사람의 대화(세션)당 한 행 — 지금의 재개 타이머(`schedules` 의 once 행 id)·**대기 중** 한도로 멈춘 것(JSON)·**도는 재개 턴이 맡은 것**(JSON)·
  //  사용자 메시지 이후 건 횟수(`arms` — #67 R24 부터 안 읽는다 · 새 행 0)·«재개 턴이 시작했다». 맡은 것과 대기를 한 칸에 두면 재개 턴이 도는 사이 다른 실패가 그 목록을 덮는다(GPT 검토 R1).
  //  공용 `schedules` 표에 한 기능 전용 칸을 섞지 않으려고 따로 둔다. 새 표라 기존 행 무변경.
  handle.exec(`
    CREATE TABLE IF NOT EXISTS limit_resumes (
      thread_key    TEXT PRIMARY KEY,
      schedule_id   INTEGER,
      items         TEXT NOT NULL,
      claimed_items TEXT NOT NULL DEFAULT '[]',
      arms          INTEGER NOT NULL,
      claimed       INTEGER NOT NULL,
      updated_at    INTEGER NOT NULL
    );
  `);
  // limit_resumes.turn_run_at (2026-12-21 #67 R16) — 마지막으로 넘겨받은 재개 턴의 실행기 정산 기준(그 순간 행 시각, ms). 다음 넘겨받기가 덮는다. 옛 행 NULL = 기준 모름(종전).
  if (!(handle.prepare(`PRAGMA table_info(limit_resumes)`).all() as Array<{ name: string }>).some((c) => c.name === "turn_run_at")) {
    handle.exec(`ALTER TABLE limit_resumes ADD COLUMN turn_run_at INTEGER`);
  }

  // ─── 세션 간 메시지 (2026-12-26, 설계 2026-12-26-session-message-design §3.2) ─────────────
  // 전달한 글과 «받은 대화가 시작했나» — 재시작 때 `waiting` 만 다시 줄에 넣는다. 화면 기록은 `chat_log` 의 `session.message` 행이 맡는다.
  handle.exec(`
    CREATE TABLE IF NOT EXISTS session_messages (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      from_key   TEXT NOT NULL,
      to_key     TEXT NOT NULL,
      body       TEXT NOT NULL,
      state      TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );
  `);

  // ─── 백그라운드 셸 프로세스 영속 (reap 전용 메타 — 2026-07-17) ──────────────────
  // ADR `docs/decisions/2026-07-17-background-shell-observability.md` §4. 런타임
  // 진실은 file-ops-mcp.ts 의 in-memory BG_SHELLS Map(worker_jobs 와 동형 — 이 테이블은
  // *재시작 생존*만 담당). 부팅 reaper 가 status='running' 잔류 행(=이전 세대, detached
  // 프로세스가 데몬 프로세스그룹을 이탈해 kickstart -k/hard-kill/크래시로 살아남을 수 있는
  // 고아)을 PID 재사용 신원검증(started_label — ps lstart+command 스냅샷) 후에만 killTree.
  // 신원 불일치·프로세스 부재는 status='stale' 로만 마킹(무고한 프로세스 오살 0). 출력·결과는
  // 비영속(순수 프로세스 위생 메타만 — worker_jobs 의 "메타만" 보다도 얇음, 재개·통지 없음).
  // codex/openai 전용(file-ops BG_SHELLS 소유) — claude 는 SDK 빌트인 Bash 가 셸을 자체
  // 소유해 이 테이블·reaper 범위 밖(ADR §6, 무영향).
  handle.exec(`
    CREATE TABLE IF NOT EXISTS bg_shells (
      bash_id       TEXT PRIMARY KEY,
      pid           INTEGER NOT NULL,
      pgid          INTEGER NOT NULL,
      command       TEXT NOT NULL,
      cwd           TEXT NOT NULL,
      status        TEXT NOT NULL,
      started_at    INTEGER NOT NULL,
      finished_at   INTEGER,
      exit_code     INTEGER,
      started_label TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_bg_shells_status ON bg_shells(status);
  `);
  // 셸 이름(Bash `description`, 2026-10-23) — 재시작 뒤 리퍼 통지(`shell.exited`)가 새로 연 화면에 종료 카드를 만들 때
  //  같은 이름이 보이게. 진행 중 셸의 진실은 여전히 메모리(`BG_SHELLS`)다. 옛 행 NULL = 이름 없음. 멱등 ALTER(archived_at 선례).
  {
    const cols = handle.prepare(`PRAGMA table_info(bg_shells)`).all() as ColumnInfoRow[];
    if (!cols.some((c) => c.name === "description")) {
      handle.exec(`ALTER TABLE bg_shells ADD COLUMN description TEXT`);
    }
  }

  db = handle;
};

interface FtsMasterRow {
  sql: string | null;
}

const ftsHasTrigram = (
  handle: Database.Database,
  table: string,
): boolean | undefined => {
  const row = handle
    .prepare(`SELECT sql FROM sqlite_master WHERE type='table' AND name=?`)
    .get(table) as FtsMasterRow | undefined;
  if (row === undefined || row.sql === null) return undefined;
  return (
    row.sql.includes("tokenize='trigram'") ||
    row.sql.includes('tokenize="trigram"')
  );
};

/**
 * V8 영역 통합 — 폐기된 `messages` 테이블·`messages_fts`(가상)·관련 트리거를
 * 멱등 DROP. region B(stateless) turn 만 들던 표면이라 데이터 손실 의미 없음
 * (region A 연속성은 transcripts 가 보장).
 *
 * 멱등성 근거: 모든 DROP 이 `IF EXISTS` → 신규 DB(대상 부재)·여러 번 부팅(이미
 * 삭제됨) 모두 no-op 으로 안전. DROP 순서는 트리거 → fts 가상 테이블 → base 로
 * 의존 역순(트리거가 messages_fts/messages 를 참조, messages_fts 가 messages 를
 * content 테이블로 참조)이라 dangling reference 없이 깨끗이 제거된다.
 */
const dropLegacyMessages = (handle: Database.Database): void => {
  handle.exec(`
    DROP TRIGGER IF EXISTS messages_ai;
    DROP TRIGGER IF EXISTS messages_ad;
    DROP TRIGGER IF EXISTS messages_au;
    DROP TABLE IF EXISTS messages_fts;
    DROP TABLE IF EXISTS messages;
  `);
};

const migrateFtsToTrigram = (handle: Database.Database): void => {
  // memories_fts
  const memState = ftsHasTrigram(handle, "memories_fts");
  if (memState === false) {
    handle.exec(`
      DROP TABLE memories_fts;
      CREATE VIRTUAL TABLE memories_fts USING fts5(
        name, description, body,
        content='memories', content_rowid='id',
        tokenize='trigram'
      );
      INSERT INTO memories_fts(memories_fts) VALUES('rebuild');
    `);
  }

  // V8 — messages_fts trigram 마이그레이션 분기 제거 (messages 테이블 폐기).

  // transcripts_fts
  const transState = ftsHasTrigram(handle, "transcripts_fts");
  if (transState === false) {
    handle.exec(`
      DROP TABLE transcripts_fts;
      CREATE VIRTUAL TABLE transcripts_fts USING fts5(
        content_indexed, role,
        content='transcripts_fts_src', content_rowid='id',
        tokenize='trigram'
      );
      INSERT INTO transcripts_fts(transcripts_fts) VALUES('rebuild');
    `);
  }

  // ── FTS 색인 대상 정상화 (2026-08-10) ────────────────────────────────────
  // 조립 프리픽스(헌법+메모리+스킬 인덱스)가 원문과 함께 색인돼 있었다. 실측 178MB DB 에서
  // FTS 가 101MB(원문의 2.76배)였고, 그중 대부분이 852행에 852벌 복제된 헌법이었다.
  // 검색 품질도 같이 깎였다("게이트웨이" 154건 중 138건이 헌법 오탐).
  // ★원문은 안 건드린다 — 바꾸는 건 파생물인 색인뿐이다("정리 ≠ 삭제").
  // 판정 = FTS 정의가 새 소스를 가리키는가. 멱등(이미 마이그레이션됐으면 no-op).
  const ftsSql = (
    handle
      .prepare(
        `SELECT sql FROM sqlite_master WHERE type='table' AND name='transcripts_fts'`,
      )
      .get() as { sql?: string } | undefined
  )?.sql;
  if (ftsSql !== undefined && !ftsSql.includes("transcripts_fts_src")) {
    const hasCol = (
      handle.prepare(`SELECT name FROM pragma_table_info('transcripts')`).all() as {
        name: string;
      }[]
    ).some((c) => c.name === "content_indexed");
    if (!hasCol) {
      handle.exec(`ALTER TABLE transcripts ADD COLUMN content_indexed TEXT`);
    }
    // 트리거·FTS 를 먼저 걷어낸다 — 백필 UPDATE 가 트리거를 타면 헛돈다(곧 rebuild 한다).
    handle.exec(`
      DROP TRIGGER IF EXISTS transcripts_ai;
      DROP TRIGGER IF EXISTS transcripts_ad;
      DROP TRIGGER IF EXISTS transcripts_au;
      DROP TABLE IF EXISTS transcripts_fts;
    `);
    const rows = handle
      .prepare(
        `SELECT id, content FROM transcripts WHERE content LIKE '<system-reminder>%'`,
      )
      .all() as { id: number; content: string }[];
    const upd = handle.prepare(
      `UPDATE transcripts SET content_indexed = ? WHERE id = ?`,
    );
    let changed = 0;
    handle.transaction(() => {
      for (const r of rows) {
        const stripped = stripAssembledPrefixSql(r.content);
        if (stripped !== r.content) {
          upd.run(stripped, r.id);
          changed += 1;
        }
      }
    })();
    handle.exec(`
      DROP VIEW IF EXISTS transcripts_fts_src;
      CREATE VIEW transcripts_fts_src AS
        SELECT id, COALESCE(content_indexed, content) AS content_indexed, role FROM transcripts;
      CREATE VIRTUAL TABLE transcripts_fts USING fts5(
        content_indexed, role,
        content='transcripts_fts_src', content_rowid='id',
        tokenize='trigram'
      );
      CREATE TRIGGER transcripts_ai AFTER INSERT ON transcripts BEGIN
        INSERT INTO transcripts_fts(rowid, content_indexed, role)
        VALUES (new.id, COALESCE(new.content_indexed, new.content), new.role);
      END;
      CREATE TRIGGER transcripts_ad AFTER DELETE ON transcripts BEGIN
        INSERT INTO transcripts_fts(transcripts_fts, rowid, content_indexed, role)
        VALUES ('delete', old.id, COALESCE(old.content_indexed, old.content), old.role);
      END;
      CREATE TRIGGER transcripts_au AFTER UPDATE ON transcripts BEGIN
        INSERT INTO transcripts_fts(transcripts_fts, rowid, content_indexed, role)
        VALUES ('delete', old.id, COALESCE(old.content_indexed, old.content), old.role);
        INSERT INTO transcripts_fts(rowid, content_indexed, role)
        VALUES (new.id, COALESCE(new.content_indexed, new.content), new.role);
      END;
      INSERT INTO transcripts_fts(transcripts_fts) VALUES('rebuild');
    `);
    console.log(
      `store: FTS 색인 정상화 — 조립 프리픽스 ${changed}행 분리(원문 보존), 색인 재구축 완료.`,
    );
  }
};

/**
 * `stripAssembledPrefix`(memory.ts)와 **같은 판정**. 여기 복제본을 두는 이유는 마이그레이션이
 * store 초기화 중에 돌아 memory.ts 를 import 하면 순환이 되기 때문이다. 판정이 갈리지 않도록
 * 회귀(`fts-indexes-stripped-content`)가 두 구현의 결과를 대조한다.
 */
const stripAssembledPrefixSql = (content: string): string => {
  if (typeof content !== "string") return "";
  if (!content.startsWith("<system-reminder>")) return content;
  const close = "</system-reminder>";
  const i = content.lastIndexOf(close);
  if (i === -1) return content;
  const rest = content.slice(i + close.length).trim();
  return rest === "" ? content : rest;
};

export const getSession = (
  channel: ChannelName,
  threadKey: string,
): ThreadSession | undefined => {
  const handle = requireDb("getSession");
  const row = handle
    .prepare(
      `SELECT channel, channel_thread_id, claude_session_id, model, system_prompt_hash, last_input_tokens, last_output_tokens, last_channel, last_channel_target, last_used_at, created_at
       FROM threads
       WHERE channel = ? AND channel_thread_id = ?`,
    )
    .get(channel, threadKey) as ThreadRow | undefined;

  if (row === undefined) return undefined;

  return {
    channel: row.channel as ChannelName,
    threadKey: row.channel_thread_id,
    claudeSessionId: row.claude_session_id,
    model: row.model,
    systemPromptHash: row.system_prompt_hash,
    lastInputTokens: row.last_input_tokens,
    lastOutputTokens: row.last_output_tokens,
    lastChannel: row.last_channel as ChannelName | null,
    lastChannelTarget: row.last_channel_target,
    lastUsedAt: row.last_used_at,
    createdAt: row.created_at,
  };
};

/**
 * 내부(비-대화) 스레드 접두 — 사용자 대면 세션 목록에서 배제 대상(ADR 2026-07-15 §D6).
 *
 * threadKey 파생(비-채널) 관습(ADR §1.2) + 스케줄 실행 컨텍스트:
 *  - `worker:<jobId>`      detached 백그라운드 잡
 *  - `agent:<uuid>`        awaited 서브에이전트 잡
 *  - `endpoint:<name>:…`   http 엔드포인트 합성 턴
 *  - `gateway:<uuid>`      게이트웨이 합성 턴
 *  - `scheduler:<id>`      ★스케줄 발화 실행 컨텍스트(사용자 대화 아님 — worker: 와 동류).
 *                          task 열거엔 없었으나 "scheduler:3" 같은 합성 실행 스레드를 채팅
 *                          탭으로 노출하는 건 명백한 오노출이라 §D6 "사용자 대면 대화 세션"
 *                          기준으로 배제(판단·보고 대상). 제외 원하면 이 상수에서 빼면 됨.
 *  - `<parent>::sub::…`    서브에이전트 파생(마커 포함, 접두 아님) → 별도 배제.
 *
 * ★§0 단방향: 이 접두들은 코어가 특정 채널을 참조하는 게 아니라 *내부 파생 스레드*의
 * 범용 네임스페이스 관습이다. `tg:`·`cli:`·`dashboard:` 같은 **채널 대화** 접두는
 * 여기 없다 — 그것들은 과거·현재 사용자 대화이므로 목록에 포함된다.
 */
export const INTERNAL_THREAD_PREFIXES = [
  "worker:",
  "agent:",
  "endpoint:",
  "gateway:",
  "scheduler:",
  // 플러그인 `host.ask` 의 좌표(`plugin:<이름>:<scope>`) — 사람의 대화가 아니다(2026-10-31). 프루닝 대상에도 든다(`scheduler:` 만 빠지는 파생).
  "plugin:",
] as const;

/** 서브에이전트 파생 스레드 마커(접두 아닌 중간 삽입). */
export const SUBAGENT_THREAD_MARKER = "::sub::";

/**
 * 이 스레드가 **사람과의 대화**인가 — 위 SQL 조건(사용자에게 보이는 세션)과 **같은 상수**에서 파생한다(판정 두 벌 금지).
 * 내부 파생(worker·agent·endpoint·gateway·scheduler)과 서브에이전트 파생이 아니면 참.
 */
export const isUserConversationThread = (threadKey: string): boolean =>
  !INTERNAL_THREAD_PREFIXES.some((p) => threadKey.startsWith(p)) && !threadKey.includes(SUBAGENT_THREAD_MARKER);

/**
 * **사용자에게 보이는 세션**의 SQL 조건 — 대시보드 목록·텔레그램 `/sessions`·대화 검색이
 * 전부 이걸 쓴다.
 *
 * ★같은 질문("이 세션이 사용자에게 보이는가")에 두 곳이 다른 답을 주면 화면이 갈린다.
 *  2026-08-22 에 그걸 겪었다 — 텔레그램 `/sessions` 에만 뜨는 세션이 있었다. 그 다음날엔
 *  **검색**이 같은 부류로 갈렸다: 대시보드에 없는 좌표(`tg:` 레거시·`verify:*`·
 *  `rerun-missed-schedules`)의 대화가 검색 결과로 나왔다(실측 257건).
 *  그래서 조건을 **한 곳**에 두고 alias 만 받는다([[feedback_hand_maintained_lists]]).
 *
 * 뜻: 내부 파생 스레드(worker:/agent:/endpoint:/… + 서브에이전트 마커)가 아니고,
 * 보관(archive)되지 않은 것.
 *
 * @param alias `threads` 테이블의 SQL alias (예: `"t"`). 빈 문자열이면 접두 없이.
 */
export const visibleSessionSql = (
  alias: string,
  opts?: {
    /**
     * 보관(archived)된 세션도 포함할지. 기본 `false`(= 종전 동작, 사용자 뷰).
     *
     * ★`events` 프루닝이 이걸 켠다 (2026-08-27). 보관은 **숨기는 것이지 지우는 게 아니다** —
     *  보관했다고 그 대화의 도구 스텝을 지우면, 해제했을 때 말만 남는다. 사용자 뷰(검색·세션
     *  목록)는 종전대로 보관을 빼야 하므로 **기본값은 안 바꾼다.**
     */
    includeArchived?: boolean;
  },
): { conds: string[]; params: string[] } => {
  const col = alias === "" ? "channel_thread_id" : `${alias}.channel_thread_id`;
  const conds: string[] = [];
  const params: string[] = [];
  for (const p of INTERNAL_THREAD_PREFIXES) {
    conds.push(`${col} NOT LIKE ? ESCAPE '\\'`);
    params.push(`${escapeLike(p)}%`);
  }
  conds.push(`${col} NOT LIKE ? ESCAPE '\\'`);
  params.push(`%${escapeLike(SUBAGENT_THREAD_MARKER)}%`);
  if (opts?.includeArchived !== true) {
    conds.push(`${alias === "" ? "archived_at" : `${alias}.archived_at`} IS NULL`);
  }
  return { conds, params };
};

/**
 * 프루닝 *대상* 내부 접두 — `INTERNAL_THREAD_PREFIXES` 에서 `scheduler:` 를 뺀 부분집합
 * (효율감사 P3, 2026-07-16). `scheduler:` 는 사용자 뷰에서는 배제 대상(대화 세션 아님)이지만
 * **재사용되는 반복 스레드**(같은 스케줄이 매 발화 같은 threadKey 를 다시 씀 — 스케줄 실행
 * 컨텍스트·resume 연속성)이라 완료 즉시 휘발되는 worker:/agent:/endpoint:/gateway:/`::sub::`
 * 과 볼라틸리티 클래스가 다르다. 프루닝하면 다음 발화가 신선한(비어있는) 세션으로 재시작되어
 * 그 스케줄의 대화 연속성이 끊긴다 → 절대 제외.
 */
const INTERNAL_THREAD_PRUNABLE_PREFIXES = INTERNAL_THREAD_PREFIXES.filter(
  (p) => p !== "scheduler:",
);

/**
 * 내부 파생 스레드(`threads` 행) 프루닝 — 효율감사 P3(2026-07-16), events(`pruneEvents`)·
 * worker_jobs(`pruneTerminalWorkerJobs`) 동형 패턴(순수 DELETE, keep/cutoff 는 호출자가 결정).
 *
 * ★핫경로 바운드 + 레코드 보존 원칙([[project_hotpath_bound_preserve_record]]): 여기서
 * 지우는 건 `threads` **메타 행**(세션-정체성 포인터: claude_session_id·model·last_used_at
 * 등)뿐이다. 대화 레코드 자체(`transcripts`·`transcript_index`·`chat_log`)는 threadKey 로
 * 키잉된 **별 테이블**이라 이 DELETE 로 전혀 건드리지 않는다 — 완료된 매니저/서브에이전트/
 * 엔드포인트/게이트웨이 잡의 메타 포인터만 정리하고, 그 잡이 실제로 무슨 대화를 했는지의
 * 레코드는 콜드 보존된다(감사·검색 가능, 대시보드 세션 탭에만 안 뜸 — 원래도 excludeInternal
 * 로 배제되던 것들).
 *
 * 대상 네임스페이스(★`scheduler:` 는 제외 — 위 `INTERNAL_THREAD_PRUNABLE_PREFIXES` 주석 참조):
 *  - `worker:<jobId>`      detached 백그라운드 잡
 *  - `agent:<uuid>`        awaited 서브에이전트 잡
 *  - `endpoint:<name>:…`   http 엔드포인트 합성 턴
 *  - `gateway:<uuid>`      게이트웨이 합성 턴
 *  - `plugin:<이름>:<scope>` 플러그인 `host.ask`(30일 안 쓴 scope 만 — 쓰는 scope 는 `last_used_at` 이 갱신돼 남는다)
 *  - `<parent>::sub::…`    서브에이전트 파생(마커 포함, 어느 접두든)
 *
 * `olderThanMs` 이전에 `last_used_at` 이 갱신된 행만 삭제(살아있는/최근 잡은 안 건드림 —
 * 내부 잡은 분/시간 단위로 완료되므로 보수적인 TTL(예 30일)이면 활성 잡 오삭제 위험 0).
 *
 * @returns 삭제된 행 수.
 */
export const pruneInternalThreads = (olderThanMs: number): number => {
  const handle = requireDb("pruneInternalThreads");
  const cutoff = Date.now() - olderThanMs;

  const conds: string[] = [];
  const params: (string | number)[] = [];
  for (const p of INTERNAL_THREAD_PRUNABLE_PREFIXES) {
    conds.push(`channel_thread_id LIKE ? ESCAPE '\\'`);
    params.push(`${escapeLike(p)}%`);
  }
  conds.push(`channel_thread_id LIKE ? ESCAPE '\\'`);
  params.push(`%${escapeLike(SUBAGENT_THREAD_MARKER)}%`);

  const result = handle
    .prepare(
      `DELETE FROM threads
        WHERE last_used_at < ?
          AND (${conds.join(" OR ")})`,
    )
    .run(cutoff, ...params);
  // 압축 횟수 줄도 작업마다 하나씩 생긴다 — 같은 조건으로 같이 정리한다(사용자 대화 줄은 대상이 아니다).
  handle
    .prepare(`DELETE FROM thread_compactions WHERE updated_at < ? AND (${conds.join(" OR ").replaceAll("channel_thread_id", "thread_key")})`)
    .run(cutoff, ...params);
  return result.changes;
};

/**
 * 세션-정체성 저장 채널 도출 — 슬래시 핸들러·매니저 재주입이 route() 정규화와 **동일 키**로
 * 세션-정체성(resume/context boundary/model override/summary)을 read/write 하도록 canonical
 * 채널을 준다(채널/세션 분리 ADR 2026-07-15 §D1, QA BLOCKER 후속).
 *
 * route() 는 정규화 turn 의 세션-정체성을 `(SESSION_STORAGE_CHANNEL, sessionId)` 로 키잉하는데,
 * 슬래시 핸들러는 route() *이전*에 `(msg.channel, msg.threadKey)` 로 직접 키잉했다 → 텔레그램
 * 정규화 turn(msg.channel=telegram, msg.threadKey=dashboard:default)에서 orphan
 * `(telegram, dashboard:default)` 를 만져 실세션 `(http-bridge, dashboard:default)` 을 못
 * 건드렸다(/reset·/model 무효). 이 헬퍼로 route() 와 같은 결정 규칙에 정렬한다.
 *
 *  - **사용자 세션 threadKey**(기본 세션 `DEFAULT_SESSION_ID` 또는 대시보드 세션 `dashboard:`
 *    네임스페이스 — route 가 정규화하는 대상) → `SESSION_STORAGE_CHANNEL`(canonical).
 *  - **내부 파생 스레드**(`INTERNAL_THREAD_PREFIXES`=worker:/agent:/endpoint:/gateway:/
 *    scheduler: · `SUBAGENT_THREAD_MARKER`) → `fallbackChannel` 그대로(정규화 대상 아님 =
 *    현행 passthrough, 회귀 0). ★스케줄러·서브에이전트 세션 정체성 무변경 보장.
 *  - 그 외(레거시 `tg:*`·`cli:*` 등 과거 채널-키드 대화) → `fallbackChannel`(무변경 — 신규
 *    turn 은 이 형태를 안 만든다).
 *
 * ★§0 단방향: `dashboard:` 접두는 `DEFAULT_SESSION_ID` 와 동일한 opaque 레거시 물리 키
 * 네임스페이스(마이그레이션 0 계승)일 뿐 — 코어가 "dashboard" 채널을 특수 참조하는 게 아니다.
 * 순수·멱등(DB 무접근). resolveSessionId·route() 와 같은 결정 규칙.
 */
export const canonicalSessionChannel = (
  threadKey: string,
  fallbackChannel: ChannelName,
): ChannelName => {
  for (const p of INTERNAL_THREAD_PREFIXES) {
    if (threadKey.startsWith(p)) return fallbackChannel;
  }
  if (threadKey.includes(SUBAGENT_THREAD_MARKER)) return fallbackChannel;
  if (threadKey === DEFAULT_SESSION_ID || threadKey.startsWith("dashboard:")) {
    return SESSION_STORAGE_CHANNEL;
  }
  return fallbackChannel;
};

/**
 * 우회 통지(매니저 done/failed·stall·tool-slow 등)의 **관측 세션 threadKey** 도출 —
 * canonicalSessionChannel 과 동일 분류(§D3 표시 귀속). job.threadKey 가 실 dashboard
 * 세션이면 그 세션에 표시, 아니면(내부 파생 scheduler:/worker:/sub·물리 tg:/cli) 기본
 * 세션. deliverOutbound({observeThreadKey}) 에 실어 통지가 발원 세션(또는 기본)에 뜨게 한다.
 * ★스케줄이 띄운 매니저(job.threadKey="scheduler:<id>")를 물리 tg: 키에 남기던 비대칭 해소.
 */
/**
 * 이 키가 **사람의 대화**(대시보드 세션 · 기본 세션 = 텔레그램 대화)인가 — 트리거를 «만든 대화로» 되돌릴 수 있는 자리 (2026-10-20).
 * 내부 파생 스레드(scheduler:/file-watch:/worker:/endpoint: …·서브)는 사람이 없는 자리라 아니다. `notifySessionThreadKey` 와 같은 분류.
 */
export const isHumanSessionKey = (threadKey: string): boolean => notifySessionThreadKey(threadKey) === threadKey && threadKey !== "";

export const notifySessionThreadKey = (threadKey: string): string => {
  for (const p of INTERNAL_THREAD_PREFIXES) {
    if (threadKey.startsWith(p)) return DEFAULT_SESSION_ID;
  }
  if (threadKey.includes(SUBAGENT_THREAD_MARKER)) return DEFAULT_SESSION_ID;
  if (threadKey === DEFAULT_SESSION_ID || threadKey.startsWith("dashboard:")) {
    return threadKey;
  }
  return DEFAULT_SESSION_ID;
};

// SQLite LIKE 특수문자(% _ \)를 리터럴 취급하도록 ESCAPE '\' 용 이스케이프.
const escapeLike = (s: string): string => s.replace(/([\\%_])/g, "\\$1");

/**
 * 세션 목록 조회 — 멀티세션 탭(ADR 2026-07-15 §D6). 경량 행만
 * (`channel·threadKey·lastChannel·lastChannelTarget·lastUsedAt·model`) last_used_at 내림차순.
 *
 * ★채널/세션 분리(ADR 2026-07-15): 세션은 채널 무관이므로 `dashboard:` prefix 필터는
 * 무의미해졌다. 대시보드 세션 목록은 이제 **사용자 대면 대화 세션 전체**를 원한다 →
 * `excludeInternal: true` 로 내부 파생 스레드(worker:/agent:/endpoint:/gateway:/scheduler:/
 * `::sub::`)만 배제하고 나머지(현행 `dashboard:*` + 레거시 `tg:*`·`cli:*` 과거 대화)는 모두
 * 포함한다. 텔레그램 기본 세션 = 대시보드 첫 탭 = 동일 id(`DEFAULT_SESSION_ID`)라 중복 0.
 *
 * 옵션(전부 additive — 기존 호출부 회귀 0):
 *  - `prefix`         threadKey 네임스페이스 필터(LIKE `<prefix>%`). **범용 인자** — 코어는
 *                     threadKey 를 opaque 로 취급(§0 단방향). 미지정이면 전체. 잔존은 하위호환
 *                     (http-bridge 기존 `prefix:'dashboard:'` 호출 무깨짐 — 라우트 정렬은 웨이브2).
 *  - `excludeInternal` true 면 위 내부 접두/마커 스레드 배제(사용자 대면 세션만). 기본 false
 *                     (하위호환). 웨이브2 `/sessions` 라우트가 이 옵션으로 전환.
 *  - `limit`          기본 100(무한증가 바운드).
 *
 * getSession/getMostRecentTelegramChatId 와 동형 prepared stmt·threads 조회.
 */
export interface ThreadSummary {
  channel: ChannelName;
  threadKey: string;
  /** 세션의 마지막 인입 채널+주소(§D3, 미캡처 → null). outbound 기본 목적지·목록 표시용. */
  lastChannel: ChannelName | null;
  lastChannelTarget: string | null;
  lastUsedAt: number;
  model: string | null;
  /** 커스텀 세션 이름(채널무관, 사용자 지정). NULL = 미지정 → 소비자가 파생 라벨로 폴백. */
  name: string | null;
}

/** 발췌 파생 길이 — 대시보드가 쓰던 16자와 같게(양쪽이 같은 이름을 보여야 한다). */
export const SESSION_NAME_DERIVE_MAX = 16;

/**
 * 세션 표시명 — **채널 무관 단일 규칙**(2026-08-02).
 *
 * 종전엔 같은 세션이 채널마다 다른 이름으로 보였다: 대시보드는 `세션3`(브라우저
 * localStorage 번호), 텔레그램 `/sessions` 는 `dashboard:1784104932394-f791d2b408d6`
 * (키 원문 — `nameOf` 가 `이름 ?? id` 였다). **세션 정체성이 채널 로컬 상태**에 있었던 것
 * 이라 원칙 4(다채널 단일 인격) 위반이었고, 사용자 눈엔 "이름 없는 세션" 으로 보였다.
 *
 * 규칙 하나: **기본 세션 > 사용자가 붙인 이름 > 첫 대화 발췌 > 폴백(대화 없음)**.
 * 새 상태를 만들지 않는다 — 대시보드가 *남의* 세션을 탭으로 띄울 때 쓰던 파생과 같은
 * 규칙이라, 흩어져 있던 판정을 여기로 올린 것뿐이다.
 *
 * ★발췌는 **첫** 발화다(최근 아님). 처음엔 `preview`(최근 1건)로 넣었다가 배포 직후
 *  라이브에서 틀린 게 보였다 — 기본 세션이 `돌쇠 재시작 완료! ✅` 로 뜨고 **매 턴 이름이
 *  바뀌었다.** 이름은 정체성이라 안정적이어야 한다.
 *
 * @param fallback 대화가 하나도 없을 때 쓸 라벨(대시보드의 `세션N` 등). 없으면 키.
 */
export const sessionDisplayName = (
  threadKey: string,
  name: string | null | undefined,
  preview: string | null | undefined,
  fallback?: string,
): string => {
  // ★사용자가 붙인 이름이 **가장 먼저**다 (2026-08-07 사용자 신고).
  //  종전엔 기본 세션 분기가 이 검사보다 앞에 있어서, 기본 세션은 이름을 바꿔도 저장만
  //  되고 화면엔 영영 "기본 세션" 으로 나왔다 — 새로고침하면 되돌아가는 것처럼 보였다
  //  (실측: DB·`/sessions` 의 `name` 은 "이름테스트" 인데 `displayName` 만 "기본 세션").
  //  고정 라벨의 의도는 *첫 발화로 파생되는 것*을 막는 것이었지 사용자 지정을 막는 게
  //  아니었다 — 그래서 파생보다는 앞에, 사용자 지정보다는 뒤에 둔다.
  const custom = name?.trim();
  if (custom !== undefined && custom !== "") return custom;
  // 기본 세션은 고정 라벨 — 여기 없으면 소비자마다 따로 특수처리하게 되고(실제로
  // `/sessions` 만 갖고 있었다), 대시보드에선 첫 발화로 파생돼 서로 달라진다.
  //  ★이제 대시보드가 기본 세션에도 «세션1» 을 남기므로(2026-10-05) 이 라벨은 **이름이 한 번도 안 남은 경우**(대시보드를 안 연
  //   텔레그램 전용 사용 등)의 마지막 대체다 — 서버 고정 문구라 영어.
  if (threadKey === DEFAULT_SESSION_ID) return "Default session";
  const from = preview?.replace(/\s+/g, " ").trim();
  if (from !== undefined && from !== "") {
    return from.length > SESSION_NAME_DERIVE_MAX
      ? `${from.slice(0, SESSION_NAME_DERIVE_MAX)}…`
      : from;
  }
  return fallback !== undefined && fallback !== "" ? fallback : threadKey;
};

export const listThreads = (opts?: {
  prefix?: string;
  excludeInternal?: boolean;
  /** 보관된 세션만 (기본: 보관 안 된 것만). 복원 UI 용. */
  onlyArchived?: boolean;
  /** 보관 포함(진단용). onlyArchived 가 우선. */
  includeArchived?: boolean;
  limit?: number;
}): ThreadSummary[] => {
  const handle = requireDb("listThreads");
  const prefix = opts?.prefix ?? "";
  const like = prefix === "" ? "%" : `${escapeLike(prefix)}%`;
  const limit = opts?.limit !== undefined && opts.limit > 0 ? opts.limit : 100;

  const conds: string[] = ["channel_thread_id LIKE ? ESCAPE '\\'"];
  const params: (string | number)[] = [like];
  // ★내부 파생 배제는 `visibleSessionSql` 한 곳에서 — 대화 검색도 같은 함수를 쓴다.
  //  종전엔 이 조건이 여기에만 있어서, 검색이 대시보드에 없는 좌표까지 뒤졌다.
  //  (보관 필터는 아래에서 별도 — 여기 `onlyArchived`·`includeArchived` 분기가 있다.)
  if (opts?.excludeInternal === true) {
    const v = visibleSessionSql("");
    // 마지막 항목은 보관 조건이라 뺀다(보관은 아래 분기가 소유).
    conds.push(...v.conds.slice(0, -1));
    params.push(...v.params);
  }
  // 보관 필터 — 기본은 "보관 안 된 것만"(사용자 목록). 삭제가 아니라 숨김이므로 행은 남는다.
  if (opts?.onlyArchived === true) {
    conds.push("archived_at IS NOT NULL");
  } else if (opts?.includeArchived !== true) {
    conds.push("archived_at IS NULL");
  }
  // ★프로브 필터 **폐지** (2026-08-09 사용자 결정).
  //
  //  2026-07-28 에 "무명 + 왕복 1회 이하" 를 검증 흔적으로 보고 목록에서 뺐다. 근거는 실측
  //  이었지만(dev 12건이 전부 그 모양) **그 12건이 전부 우리 테스트 산물**이었다 —
  //  `test:healthcheck` · `cr-e2e-high` · `verify:*`. 실사용자 인스턴스엔 애초에 없는 것을
  //  막으려고 제품 전체에 "짧은 대화는 안 보인다" 는 규칙을 넣은 것이다
  //  ([[feedback_dev_machine_config_leak]] — 내 기계 사정이 제품 기본값으로 승격되는 그 부류).
  //
  //  ★게다가 재는 것과 잡으려는 것이 달랐다. 잡으려는 건 "사람이 안 쓰는 자동 흔적" 인데
  //   실제로 재는 건 **짧다** 였다. 갓 시작한 진짜 대화와 찌꺼기가 같은 모양이라, 비서가
  //   만든 세션이 통째로 사라졌다(2026-08-09 실측: `dashboard:demo` 가 목록에 없어 사용자가
  //   자기 비서가 어디서 대화 중인지 못 봤다). 관측성 원칙에 정면으로 어긋난다.
  //
  //  숨김이 필요하면 **보관(archive)** 이 이미 있다 — 판단을 코드가 가로채지 말고 사용자가
  //  하게 둔다([[feedback_capability_not_routing]]). 내부 파생 스레드(`excludeInternal`)는
  //  세션이 아니라 잡이므로 계속 배제한다(dev 실측 310건 중 285건).
  params.push(limit);

  const rows = handle
    .prepare(
      `SELECT channel, channel_thread_id, last_channel, last_channel_target, last_used_at, model, name
         FROM threads
        WHERE ${conds.join("\n          AND ")}
        ORDER BY last_used_at DESC
        LIMIT ?`,
    )
    .all(...params) as {
    channel: string;
    channel_thread_id: string;
    last_channel: string | null;
    last_channel_target: string | null;
    last_used_at: number;
    model: string | null;
    name: string | null;
  }[];
  return rows.map((r) => ({
    channel: r.channel as ChannelName,
    threadKey: r.channel_thread_id,
    lastChannel: r.last_channel as ChannelName | null,
    lastChannelTarget: r.last_channel_target,
    lastUsedAt: r.last_used_at,
    model: r.model,
    name: r.name as string | null,
  }));
};

/**
 * 세션 커스텀 이름 설정(채널무관·비파괴). name=null|"" → 커스텀 제거(NULL, 파생 폴백).
 * threadKey 로만 매칭(channel 무시) = 단일인격. UPDATE-only(행 없으면 no-op).
 * @returns 갱신된 행 수(0 = 아직 백엔드 세션 없음, 호출부 graceful).
 */
/**
 * 세션 보관/복원 — `archived_at` 만 바꾼다. **삭제가 아니다**(대화 기록·transcripts 무손상).
 * @param at null 이면 복원.
 * @returns 바뀐 행 수(0 = 그런 세션 없음).
 */
/**
 * 이 세션의 표시 이름 — **키로 한 건만** 읽는다.
 *
 * ★목록 API 로 단건을 조회하면 **창 밖으로 밀려 조용히 사라진다** (2026-08-24 6라운드).
 *  `listThreads` 는 기본 상한 100 · `last_used_at DESC` 인데, 보관은 `archived_at` 만
 *  바꾸고 `last_used_at` 은 안 건드려서 활성·보관이 한 창을 두고 경쟁한다. 실측: 활성
 *  120 · 보관 5 → 복원 목록의 이름이 **5/5 유실**(= 방금 고친 그 증상 그대로).
 *  상한을 키우는 건 답이 아니다 — 500 도 500에서 같은 결함을 낸다. **질문이 "이 키의
 *  이름" 이면 키로 물어야 한다.** [[feedback_hand_maintained_lists]] 와 같은 부류:
 *  목록의 표시 정책으로 단건의 존재·속성을 판정하지 마라.
 */
export const getThreadName = (threadKey: string): string | null => {
  const handle = requireDb("getThreadName");
  const row = handle
    .prepare(`SELECT name FROM threads WHERE channel_thread_id = ?`)
    .get(threadKey) as { name?: string | null } | undefined;
  const n = row?.name;
  return typeof n === "string" && n.trim() !== "" ? n : null;
};

/**
 * 이 대화가 **살아 있나** — 있고(행 또는 대화 기록) 보관(탭 «제거» = 보관)되지 않았다. 트리거를 «만든 대화» 로 되돌릴 때 쓴다(2026-10-20 레드팀 P-3:
 *  행 존재만 보면 보관한 탭에서도 감시가 계속 돌고, 매니저가 숨은 탭 소유가 됐다). 기본 세션은 늘 산다(텔레그램 대화).
 */
export const isConversationLive = (threadKey: string): boolean => {
  if (threadKey === DEFAULT_SESSION_ID) return true;
  const handle = requireDb("isConversationLive");
  // ★행이 있으면 «보관되지 않은 행이 있나» 로 판정한다(보관한 탭은 죽은 대화).
  const rows = handle
    .prepare(`SELECT COUNT(*) AS n, SUM(CASE WHEN archived_at IS NULL THEN 1 ELSE 0 END) AS live FROM threads WHERE channel_thread_id = ?`)
    .get(threadKey) as { n: number; live: number | null };
  if (rows.n > 0) return (rows.live ?? 0) > 0;
  // ★행이 **아직 없는** 대화도 산다 — 행은 모델 호출이 끝난 뒤에 생긴다(`saveSession`). 그래서 새 탭의 첫 턴 안에서 울린 감시·타이머가
  //  «만든 대화가 없다» 로 실패했다(2026-10-22 회사돌쇠 검증 — 같은 턴에서 만든 파일에 감시가 울림). 첫 턴이 실패·중단되면 행이 끝내 안 생긴다.
  //  ★그래서 행이 없는 탭의 보관은 `setThreadArchived` 가 자리 행으로 남긴다 — 안 그러면 지운 탭이 여기서 «산다» 가 된다.
  //  존재의 증거는 대화 기록이다 — 사용자 메시지는 받는 순간 남고, 기록은 지우지 않는다(보존).
  const log = handle.prepare(`SELECT 1 FROM chat_log WHERE thread_key = ? LIMIT 1`).get(threadKey);
  return log !== undefined;
};

export const setThreadArchived = (threadKey: string, at: number | null): number => {
  const handle = requireDb("setThreadArchived");
  const changed = handle
    .prepare(`UPDATE threads SET archived_at = ? WHERE channel_thread_id = ?`)
    .run(at, threadKey).changes;
  if (changed > 0 || at === null) return changed;
  // ★**기록이 있는 대화만** — 아무 키에나 자리 행을 만들면 `/sessions`·세션 도구의 «0행 = 그런 세션이 없다» 가 죽어 오타도 «보관했습니다» 가 된다.
  if (handle.prepare(`SELECT 1 FROM chat_log WHERE thread_key = ? LIMIT 1`).get(threadKey) === undefined) return 0;
  // ★행이 아직 없는 탭(첫 턴 진행 중·첫 턴이 실패·중단돼 행이 끝내 안 생김)을 보관하면 UPDATE 가 0행이라 **보관이 조용히 사라졌다** —
  //  `isConversationLive` 가 대화 기록으로 «산다» 를 판정하게 된 뒤(2026-10-22), 지운 탭에서 감시·타이머가 다시 돌고 그 턴의 saveSession 이
  //  보관 안 된 행을 새로 만들었다(레드팀 10-22 P-1 재현). `setThreadName` 과 같은 자리 행으로 보관을 미리 남긴다 — 이후 saveSession 의
  //  ON CONFLICT 는 archived_at 을 건드리지 않으므로 보관이 유지된다.
  const channel = canonicalSessionChannel(threadKey, SESSION_STORAGE_CHANNEL);
  const now = Date.now();
  return handle
    .prepare(
      `INSERT INTO threads (channel, channel_thread_id, claude_session_id, model, system_prompt_hash, last_used_at, created_at, archived_at)
       VALUES (?, ?, '', NULL, NULL, ?, ?, ?)
       ON CONFLICT (channel, channel_thread_id) DO UPDATE SET archived_at = excluded.archived_at`,
    )
    .run(channel, threadKey, now, now, at).changes;
};

export const setThreadName = (threadKey: string, name: string | null): number => {
  const handle = requireDb("setThreadName");
  const norm = name === null ? null : name.trim() === "" ? null : name.trim().slice(0, 60);
  const info = handle
    .prepare(`UPDATE threads SET name = ? WHERE channel_thread_id = ?`)
    .run(norm, threadKey);
  if (info.changes > 0) return info.changes;
  // 행이 아직 없음 = 대화 전 새 세션 탭을 rename 한 경우. UPDATE-only 면 이름이 조용히
  // 증발하고, 이후 첫 turn 의 saveSession 이 name=NULL 로 행을 만들어 대시보드 폴이 "세션N"
  // 으로 되돌린다(revert 버그). placeholder 행을 만들어 이름을 미리 보존한다.
  //   - 이름 제거(norm=null)인데 행도 없으면 할 일 없음 → no-op.
  //   - system_prompt_hash=NULL 로 둬 resumable(hash===SYSTEM_PROMPT_HASH) 을 피함 →
  //     빈 claude_session_id 로 resume 시도하는 사고 방지. 첫 claude turn 의 saveSession
  //     (default 경로, ON CONFLICT)이 실제 sid/hash 로 채운다(placeholder 대체).
  //   - 채널은 canonicalSessionChannel 로 saveSession 과 동일 산출(dashboard:*→저장채널) →
  //     복합 PK (channel, channel_thread_id) 일치 → 중복행 없이 이후 turn 이 같은 행 갱신.
  if (norm === null) return 0;
  const channel = canonicalSessionChannel(threadKey, SESSION_STORAGE_CHANNEL);
  const now = Date.now();
  const ins = handle
    .prepare(
      `INSERT INTO threads (channel, channel_thread_id, claude_session_id, model, system_prompt_hash, last_used_at, created_at, name)
       VALUES (?, ?, '', NULL, NULL, ?, ?, ?)
       ON CONFLICT (channel, channel_thread_id) DO UPDATE SET name = excluded.name`,
    )
    .run(channel, threadKey, now, now, norm);
  return ins.changes;
};

/**
 * **맥락만** 초기화한다 — 세션 자체(이름·탭·바인딩)는 남긴다. `/clear` 가 쓴다.
 *
 * ★왜 `deleteSession` 과 갈랐나 (2026-08-20 사용자 신고: "/clear 하니까 세션이 날아간다"):
 *  `/clear` 는 `deleteSession` 을 불러 **`threads` 행을 통째로 지웠다.** 그러면 대화 이름과
 *  탭이 같이 사라진다. 그 동작의 근거 주석은 *"`/reset` 의미 = 이 세션의 모든 상태 초기화
 *  (사용자 결정 2026-05-28)"* 인데, 그때는 **세션이 하나뿐**이었다 — 지울 이름도 탭도
 *  없었으니 "전부 지움" 이 곧 "맥락 지움" 이었다. 멀티세션(2026-07-15)이 들어오면서
 *  같은 코드의 의미가 조용히 바뀌었다. 결정은 안 늙었는데 **전제가 늙었다.**
 *
 * ★단 행을 그냥 두면 안 된다 — `claude_session_id` 가 어댑터의 **대화 이어가기 id** 라,
 *  남겨두면 `/clear` 해도 옛 맥락을 그대로 resume 한다(초기화가 거짓말이 된다).
 *  그래서 **맥락 열만** 비운다: 이어가기 id · 프롬프트 해시 · 마지막 토큰.
 *  남기는 것: `name`(탭 이름) · `archived_at` · 채널 좌표 · 생성 시각.
 *
 * @returns 초기화할 세션이 있었나.
 */
export const clearSessionContext = (
  channel: ChannelName,
  threadKey: string,
): boolean => {
  const handle = requireDb("clearSessionContext");
  const r = handle
    .prepare(
      // ★`claude_session_id` 는 스키마상 NOT NULL 이라 빈 문자열로 둔다. 실제 이어가기
      //  게이트는 `system_prompt_hash` 다 — 어댑터가 `prior.systemPromptHash ===
      //  SYSTEM_PROMPT_HASH` 일 때만 `resume` 을 건다(claude-agent-sdk.ts). 그러니
      //  해시를 비우면 이어가기가 확실히 끊긴다. id 는 흔적일 뿐 판정에 안 쓰인다.
      `UPDATE threads
          SET claude_session_id = '',
              system_prompt_hash = NULL,
              last_input_tokens = NULL,
              last_output_tokens = NULL,
              last_used_at = ?
        WHERE channel = ? AND channel_thread_id = ?`,
    )
    .run(Date.now(), channel, threadKey);
  return r.changes > 0;
};

/**
 * 가장 최근에 봇과 대화한 텔레그램 chatId — 매 부팅 "재시작 완료" 통지의 대상.
 * `tg:<chatId>` 형태의 primary thread 만(worker:/::sub:: 파생 제외). 없으면 null
 * (설치 직후·아무도 말 안 검 → 콘솔 통지). config·seed 불필요 — DB 의 활성 대화가 진실.
 */
export const getMostRecentTelegramChatId = (): string | null => {
  const handle = requireDb("getMostRecentTelegramChatId");
  const row = handle
    .prepare(
      `SELECT channel_thread_id FROM threads
       WHERE channel = 'telegram'
         AND channel_thread_id LIKE 'tg:%'
         AND channel_thread_id NOT LIKE '%::%'
       ORDER BY last_used_at DESC LIMIT 1`,
    )
    .get() as { channel_thread_id: string } | undefined;
  if (row === undefined) return null;
  return extractTelegramChatId(row.channel_thread_id);
};

export const saveSession = (input: {
  channel: ChannelName;
  threadKey: string;
  claudeSessionId: string;
  model: string | null;
  // V5 — 어댑터별 nullable (claude 어댑터 = SYSTEM_PROMPT_HASH, 다른 어댑터 = null).
  systemPromptHash: string | null;
  // B-5 cross-adapter clobber 해소 — true 면 claude_session_id/system_prompt_hash 를
  // 보존하고 model/last_used_at 만 갱신 (codex turn 이 claude resume sid 를 덮지 않음).
  // 행이 아직 없으면 신규 INSERT 는 입력값으로 생성 (codex-only thread 도 관측 가능).
  preserveSessionId?: boolean;
  // /status revamp — 이 turn 의 토큰 사용량 (표시용). optional → 기존 호출부 회귀 0.
  // NULL-clobber 가드: undefined 면 UPDATE SET 절에서 제외 (usage 미캡처 turn 이 기존
  //   측정값을 NULL 로 덮지 않게). 값(0 포함) 있으면 갱신. 둘 다 INSERT 시엔 ?? null.
  lastInputTokens?: number | null;
  lastOutputTokens?: number | null;
}): void => {
  const handle = requireDb("saveSession");
  const now = Date.now();

  // usage 캡처 여부 — undefined 면 UPDATE SET 에서 제외 (NULL clobber 방지).
  // INSERT 시엔 값/`null` 둘 다 NULL 로 들어가도 무방 (신규 row 엔 기존값 없음).
  const captureUsage =
    input.lastInputTokens !== undefined || input.lastOutputTokens !== undefined;
  const inputTokens = input.lastInputTokens ?? null;
  const outputTokens = input.lastOutputTokens ?? null;

  // UPDATE SET 절 — usage 캡처 turn 일 때만 두 컬럼 포함 (미캡처는 기존값 보존).
  const usageSet = captureUsage
    ? `,
           last_input_tokens = excluded.last_input_tokens,
           last_output_tokens = excluded.last_output_tokens`
    : ``;

  if (input.preserveSessionId === true) {
    // 기존 행이 있으면 claude_session_id / system_prompt_hash 무변경, model+last_used_at(+usage) 만 갱신.
    // 없으면 입력값으로 신규 생성 (이후 claude turn 이 들어와도 resume sid 를 따로 세팅).
    handle
      .prepare(
        `INSERT INTO threads (channel, channel_thread_id, claude_session_id, model, system_prompt_hash, last_input_tokens, last_output_tokens, last_used_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (channel, channel_thread_id) DO UPDATE SET
           model = excluded.model,
           last_used_at = excluded.last_used_at${usageSet}`,
      )
      .run(
        input.channel,
        input.threadKey,
        input.claudeSessionId,
        input.model,
        input.systemPromptHash,
        inputTokens,
        outputTokens,
        now,
        now,
      );
    return;
  }

  handle
    .prepare(
      `INSERT INTO threads (channel, channel_thread_id, claude_session_id, model, system_prompt_hash, last_input_tokens, last_output_tokens, last_used_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (channel, channel_thread_id) DO UPDATE SET
         claude_session_id = excluded.claude_session_id,
         model = excluded.model,
         system_prompt_hash = excluded.system_prompt_hash,
         last_used_at = excluded.last_used_at${usageSet}`,
    )
    .run(
      input.channel,
      input.threadKey,
      input.claudeSessionId,
      input.model,
      input.systemPromptHash,
      inputTokens,
      outputTokens,
      now,
      now,
    );
};

export const deleteSession = (
  channel: ChannelName,
  threadKey: string,
): boolean => {
  const handle = requireDb("deleteSession");
  const result = handle
    .prepare(
      `DELETE FROM threads WHERE channel = ? AND channel_thread_id = ?`,
    )
    .run(channel, threadKey);
  // `/reset` 의미 = "이 세션의 모든 상태 초기화" — model override 도 함께 클리어.
  // 별도 보존 정책 안 둠 (사용자 결정 2026-05-28). 명시 `/model reset` 와 동일 효과.
  clearSessionModelOverride(channel, threadKey, "reset");
  // ★그 세션을 가리키던 채널 바인딩도 함께 푼다 (2026-07-29 검토 실측). 안 그러면
  //  삭제된 id 로 인입이 계속되고, 다음 턴의 saveSession 이 **이름 없는 행으로 부활**시킨다
  //  → 목록 필터(무명+왕복1회=프로브)에 걸려 사용자 눈에서도 사라진다. 세 결함이 연쇄한다.
  //  같은 파일 안이라 직접 실행(store→store, 순환 없음).
  handle
    .prepare(`DELETE FROM channel_session_binding WHERE session_id = ?`)
    .run(threadKey);
  return result.changes > 0;
};

// resume 세션 오염 복구 — 이미지 처리불가(400) 등으로 resume jsonl 에 재생 불가한 turn 이
// 박히면(예: Read 로 읽은 처리불가 이미지가 tool_result 에 남음) 이후 모든 turn 이 그 resume 을
// 재생하며 같은 400 으로 영구 실패한다. system_prompt_hash 를 비워 **resume 만 무효화** →
// 다음 turn 이 이미 문서화된 "해시 stale = 비-resumable" 경로로 가서 오염 jsonl 을 버리고
// fresh 세션 + 스레드 히스토리 full prepend(문맥 보존)로 자가치유한다. deleteSession 과 달리
// claude_session_id·model override·usage 는 **보존**(최소 침습). 행 없으면 no-op.
// [[project_bad_image_poisons_claude_resume]]
export const invalidateResume = (
  channel: ChannelName,
  threadKey: string,
): boolean => {
  const handle = requireDb("invalidateResume");
  const result = handle
    .prepare(
      `UPDATE threads SET system_prompt_hash = '' WHERE channel = ? AND channel_thread_id = ?`,
    )
    .run(channel, threadKey);
  return result.changes > 0;
};

// ─── 채널/세션 분리: 세션의 마지막 인입 채널+주소 메타 (ADR 2026-07-15 §D3) ────────
// 비동기 outbound(매니저 완료·능동발신)의 **기본 목적지**를 세션 id 에서 파싱하지 않고
// 인입 시점에 캡처해 둔다. region/daemon 웨이브2가 인입 턴 처리 시 saveSession **직후**
// 호출한다(행 존재 전제 — UPDATE-only, 없으면 no-op 폴백). 키는 saveSession 과 동일한
// (channel, threadKey) — Phase 1 은 threads PK 가 아직 복합키라 동일 키잉으로 정합.
// generic 데이터(채널명·주소) — 코어는 이 값으로 채널 정체성을 분기하지 않는다(§0 단방향).

/**
 * 세션 행의 last_channel/last_channel_target upsert(UPDATE-only). 행이 없으면 no-op
 * (false 반환) — 인입 턴의 saveSession 이 먼저 행을 만든 뒤 호출하는 계약.
 * target=null 허용(cli 등 outbound 주소 없는 채널). 행 있으면 항상 최신값으로 덮어씀.
 */
export const setSessionChannelMeta = (input: {
  channel: ChannelName;
  threadKey: string;
  lastChannel: ChannelName;
  lastChannelTarget: string | null;
}): boolean => {
  const handle = requireDb("setSessionChannelMeta");
  const result = handle
    .prepare(
      `UPDATE threads
          SET last_channel = ?, last_channel_target = ?
        WHERE channel = ? AND channel_thread_id = ?`,
    )
    .run(
      input.lastChannel,
      input.lastChannelTarget,
      input.channel,
      input.threadKey,
    );
  return result.changes > 0;
};

/**
 * 세션의 마지막 인입 채널+주소 회수 — 비동기 outbound 기본 목적지 도출용(§D3).
 * 행 없음·미캡처 → null(호출부가 getMostRecentTelegramChatId 등으로 폴백).
 */
export const getSessionChannelMeta = (
  channel: ChannelName,
  threadKey: string,
): { lastChannel: ChannelName; lastChannelTarget: string | null } | null => {
  const handle = requireDb("getSessionChannelMeta");
  const row = handle
    .prepare(
      `SELECT last_channel, last_channel_target FROM threads
        WHERE channel = ? AND channel_thread_id = ?`,
    )
    .get(channel, threadKey) as
    | { last_channel: string | null; last_channel_target: string | null }
    | undefined;
  if (row === undefined || row.last_channel === null) return null;
  return {
    lastChannel: row.last_channel as ChannelName,
    lastChannelTarget: row.last_channel_target,
  };
};

/**
 * 캡처된 좌표가 없을 때 **텔레그램 배달 좌표를 정하는 유일한 곳** (2026-09-26).
 * ①옛 `tg:<chatId>` 키면 그 chatId ②이 세션이 마지막으로 텔레그램에서 받은 chatId ③모르면 null
 * (→ deliverOutbound 가 채널 기본 좌표 = 소유자 chat).
 * ★종전엔 세 곳(매니저 통지·자가 업데이트 통지·메시지 통지)이 각자 `?? threadKey` 로 **세션 id 를
 *  chatId 로** 썼다. 세션 id 가 `dashboard:*` 가 된 뒤(v0.7 채널/세션 분리)로 그 값은 언제나 틀린
 *  주소였고, 전송이 실패해 통지가 조용히 사라졌다(회사돌쇠 09-26: 서브에이전트 결과 보고).
 */
export const telegramTargetFor = (threadKey: string): string | null => {
  const parsed = extractTelegramChatId(threadKey);
  if (parsed !== null) return parsed;
  try {
    const meta = getSessionChannelMeta(SESSION_STORAGE_CHANNEL, threadKey);
    if (meta?.lastChannel === "telegram" && meta.lastChannelTarget) return meta.lastChannelTarget;
  } catch {
    // 저장소 미초기화(부팅 전·일부 도구) — 채널 기본 좌표로.
  }
  return null;
};

// ─── /model V1: session_model_override helpers ────────────────────────────
// 세션별 메인 모델 override. `threads` 와 분리 → `/reset` 무영향. 키는 thread 와
// 동일(channel, thread_key) 라 같은 채널+스레드에서 ad-hoc 모델 선택이 컨텍스트
// (resume sid)와 정합. 폴백 chain: 세션 override → 기본 프로파일 → 빌트인.

export const getSessionModelOverride = (
  channel: ChannelName,
  threadKey: string,
): string | null => {
  const handle = requireDb("getSessionModelOverride");
  const row = handle
    .prepare(
      `SELECT model_spec FROM session_model_override
       WHERE channel = ? AND thread_key = ?`,
    )
    .get(channel, threadKey) as { model_spec: string } | undefined;
  return row?.model_spec ?? null;
};

/** 모델 선택을 바꾼 길 — 변경 로그의 `via`. */
export type SessionModelVia =
  | "dashboard" // 대시보드 드롭다운
  | "command" // `/model`
  | "tool" // 비서 도구 `model_profile`
  | "reset" // `/reset`
  | "rejected" // 직접 지정한 모델이 거부돼 자동 해제
  | "fork"; // 대화 가지치기가 물려줌

/** 로그에 싣는 값 — 줄바꿈·제어문자로 줄이 갈라지지 않게 JSON 표기로, 길이는 자른다. */
const logValue = (v: string): string => JSON.stringify(v.length > 200 ? `${v.slice(0, 200)}…` : v);

/**
 * **대화의 모델 선택(프로필·직접 지정)을 쓰는 단 하나의 자리** (2026-12-23). 두 테이블에 쓰는 SQL 은 전부 이 함수의 `write` 안에서만 돈다 —
 *  그래서 어느 길로 바꾸든 변경 로그가 빠지지 않는다(12/23 «화면은 기본, 실제는 frontier» 의 원인을 기록이 없어 확정하지 못했다).
 * 앞 값을 읽기 전에 쓰기 잠금부터 잡는다(`immediate`) — 읽은 뒤 다른 프로세스가 쓰면 기다리지 않고 바로 실패한다.
 * 돌려주는 `log` 를 **커밋 뒤에** 부른다. 앞뒤 값이 같으면 아무것도 남기지 않는다. 남기는 것은 대화 id·앞뒤 선택값·바꾼 길뿐이다(시각은 데몬 로그가 붙인다).
 */
const changeSessionModel = <T>(
  channel: ChannelName,
  threadKey: string,
  via: SessionModelVia,
  write: (handle: Database.Database) => T,
): { result: T; log: () => void } => {
  const handle = requireDb("changeSessionModel");
  const read = (): string => {
    const raw = getSessionModelOverride(channel, threadKey);
    const profile = getSessionModelProfile(channel, threadKey);
    const base = profile === null ? "default" : `profile:${logValue(profile)}`;
    return raw === null ? base : `direct:${logValue(raw)}(${base})`;
  };
  const { before, result, after } = handle.transaction(() => ({ before: read(), result: write(handle), after: read() })).immediate();
  return {
    result,
    log: () => {
      if (before !== after) console.log(`[session-model] ${before} → ${after} via=${via} session=${logValue(threadKey)}`);
    },
  };
};

/** 저장하고 바로 남긴다(바깥 트랜잭션이 없는 보통 경로). */
const saveSessionModel = <T>(...args: Parameters<typeof changeSessionModel<T>>): T => {
  const { result, log } = changeSessionModel<T>(...args);
  log();
  return result;
};

export const setSessionModelOverride = (
  channel: ChannelName,
  threadKey: string,
  modelSpec: string,
  via: SessionModelVia,
): void =>
  saveSessionModel(channel, threadKey, via, (handle) => {
    handle
      .prepare(
        `INSERT INTO session_model_override (channel, thread_key, model_spec, updated_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(channel, thread_key) DO UPDATE SET
           model_spec = excluded.model_spec,
           updated_at = excluded.updated_at`,
      )
      .run(channel, threadKey, modelSpec, Date.now());
  });

export const clearSessionModelOverride = (
  channel: ChannelName,
  threadKey: string,
  via: SessionModelVia,
  /** 주면 저장값이 **이 값일 때만** 지운다 — 턴 시작 때 읽은 값이 거부돼 정리하는 사이 새로 지정된 값을 지우지 않게(2026-12-04, `model_profile use_model`). */
  onlyIf?: string,
): boolean =>
  saveSessionModel(channel, threadKey, via, (handle) => {
    const result =
      onlyIf === undefined
        ? handle.prepare(`DELETE FROM session_model_override WHERE channel = ? AND thread_key = ?`).run(channel, threadKey)
        : handle.prepare(`DELETE FROM session_model_override WHERE channel = ? AND thread_key = ? AND model_spec = ?`).run(channel, threadKey, onlyIf);
    return result.changes > 0;
  });

// ─── 세션 모델 프로파일 helpers (대시보드 드롭다운, 2026-07-19) ─────────────────
// getSessionModelOverride 3종의 mirror. 저장·조회값은 **프로파일 이름**(constraint 3).
// 미기재 세션(텔레그램·cli·http-default·새 탭) → null → 상속(전역 default 프로파일).
// ★sticky: deleteSession(/reset)의 override DELETE 에 이 테이블을 포함하지 않는다 —
// 프로파일 선택은 대화 리셋과 독립 durable(계약 §2).

export const getSessionModelProfile = (
  channel: ChannelName,
  threadKey: string,
): string | null => {
  const handle = requireDb("getSessionModelProfile");
  const row = handle
    .prepare(
      `SELECT profile_name FROM session_model_profile
       WHERE channel = ? AND thread_key = ?`,
    )
    .get(channel, threadKey) as { profile_name: string } | undefined;
  return row?.profile_name ?? null;
};

/** 프로필 행 쓰기 — `null` 이면 행을 지운다(상속). `changeSessionModel` 의 `write` 안에서만 부른다. */
const putSessionProfile = (handle: Database.Database, channel: ChannelName, threadKey: string, profile: string | null): void => {
  if (profile === null) {
    handle.prepare(`DELETE FROM session_model_profile WHERE channel = ? AND thread_key = ?`).run(channel, threadKey);
    return;
  }
  handle
    .prepare(
      `INSERT INTO session_model_profile (channel, thread_key, profile_name, updated_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(channel, thread_key) DO UPDATE SET
         profile_name = excluded.profile_name,
         updated_at = excluded.updated_at`,
    )
    .run(channel, threadKey, profile, Date.now());
};

export const setSessionModelProfile = (
  channel: ChannelName,
  threadKey: string,
  profileName: string,
  via: SessionModelVia,
): void => saveSessionModel(channel, threadKey, via, (handle) => putSessionProfile(handle, channel, threadKey, profileName));

/** 프로파일 선택은 raw보다 우선해야 하므로 두 상태를 한 트랜잭션으로 교체한다. */
export const selectSessionModelProfile = (
  channel: ChannelName,
  threadKey: string,
  profile: string | null,
  via: SessionModelVia,
): void =>
  saveSessionModel(channel, threadKey, via, (handle) => {
    putSessionProfile(handle, channel, threadKey, profile);
    handle.prepare(`DELETE FROM session_model_override WHERE channel = ? AND thread_key = ?`).run(channel, threadKey);
  });

/**
 * 가지치기가 부모의 선택을 새 대화에 물려준다. 바깥 트랜잭션 안에서 부르고, 돌려받은 함수를 **커밋 뒤에** 불러 로그를 남긴다
 * (롤백된 가지의 변경이 기록에 남지 않게).
 */
export const copySessionModelSelection = (channel: ChannelName, parentKey: string, childKey: string): (() => void) =>
  changeSessionModel(channel, childKey, "fork", (handle) => {
    const now = Date.now();
    for (const [table, column] of [["session_model_profile", "profile_name"], ["session_model_override", "model_spec"]] as const) {
      handle
        .prepare(
          `INSERT INTO ${table} (channel, thread_key, ${column}, updated_at)
           SELECT channel, ?, ${column}, ? FROM ${table} WHERE channel = ? AND thread_key = ?`,
        )
        .run(childKey, now, channel, parentKey);
    }
  }).log;

// ─── Context boundary watermark helpers (/reset·/clear P0, 2026-07-10) ────────
// 리셋 시 index.ts 가 setContextBoundary(channel, threadKey, Date.now()) 호출 →
// 이후 loadThreadHistory·loadThreadHistoryWithIds 가 boundary 이후 transcript 만 반환.
// deleteSession(threads 삭제)과 독립된 전용 테이블이라 리셋을 가로질러 생존.

/** thread 의 context boundary(epoch ms) upsert. 리셋 시각 이후만 히스토리에 노출. */
export const setContextBoundary = (
  channel: ChannelName,
  threadKey: string,
  ts: number,
): void => {
  const handle = requireDb("setContextBoundary");
  bumpThreadRevision(threadKey); // 경계가 바뀌면 뒤에서 도는 요약의 결과는 낡았다(thread-revision.ts).
  handle.transaction(() => {
    handle
      .prepare(
        `INSERT INTO context_boundaries (channel, thread_key, boundary_ts, created_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT (channel, thread_key) DO UPDATE SET
           boundary_ts = excluded.boundary_ts,
           created_at = excluded.created_at`,
      )
      .run(channel, threadKey, ts, Date.now());
    resetCompactionsInTx(threadKey);
  })();
  announceCompactions(threadKey, "folded");
};

/** thread 의 context boundary(epoch ms) 회수. 미설정(리셋 이력 없음) → 0(전체 노출). */
export const getContextBoundary = (
  channel: ChannelName,
  threadKey: string,
): number => {
  const handle = requireDb("getContextBoundary");
  const row = handle
    .prepare(
      `SELECT boundary_ts FROM context_boundaries
       WHERE channel = ? AND thread_key = ?`,
    )
    .get(channel, threadKey) as { boundary_ts: number } | undefined;
  return row?.boundary_ts ?? 0;
};
