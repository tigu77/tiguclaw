/**
 * **조각 업로드 판정 — 순수 함수** (2026-12-12, 설계 `docs/decisions/2026-12-11-dashboard-large-attachments-design.md` §2-1·§2-2·§3·§4).
 *
 * 라우트(`uploads.ts`·`routes-chat.ts`)는 **수행만** 하고 판단은 여기서 한다 — 회귀가 데몬·디스크 없이 숫자를 넣어
 *  경계(2GiB·예비·바닥·개수·쿼터)를 검사한다(설계 §8 Q7). 상태를 바꾸지 않고, 입력 외의 것을 읽지 않는다.
 */
import { ATTACH_MAX_COUNT, STAGED_FILE_MAX, STAGED_MESSAGE_MAX } from "./attachments.js";

const MiB = 1024 * 1024;
const GiB = 1024 * MiB;

/** 열린 업로드(Map 항목·`.part` 파일) 수 상한 — 넘으면 **생성 거절**(추방 아님). */
export const STAGING_MAX_OPEN = 64;
/** 열린 업로드 선언 합 상한. */
export const STAGING_QUOTA = 8 * GiB;
/** 생성 때 남겨 둘 디스크 예비의 바닥(볼륨 5% 와 큰 쪽). */
export const DISK_RESERVE_MIN = 2 * GiB;
export const DISK_RESERVE_RATIO = 0.05;
/** 조각 때 남은 공간 고정 바닥 — 예약 산수는 넣지 않는다(설계 §4). */
export const DISK_FLOOR = 1 * GiB;
/** 조각 크기 — 본문 수신 시한 300초 안에 28KB/s 회선도 끝난다(설계 §2-1). */
export const CHUNK_BYTES = 8 * MiB;
/** 전역 동시 PUT. */
export const MAX_CONCURRENT_PUT = 2;
/** 429 때 다시 해 볼 간격 안내. */
export const PUT_RETRY_AFTER_MS = 1000;
/** 미확정 업로드 수명(마지막 조각 기준) · 묘비 수명 · 묘비 상한 · 정리 주기. */
export const STAGING_TTL_MS = 24 * 60 * 60 * 1000;
export const TOMBSTONE_TTL_MS = 24 * 60 * 60 * 1000;
export const TOMBSTONE_MAX = 10_000;
export const SWEEP_INTERVAL_MS = 60 * 60 * 1000;

/** 열린 상태 셋 — 개수·쿼터·예약에 들어간다. */
export type OpenUploadState = "open" | "ready" | "moving";
/** 묘비 셋 — 파일 없는 작은 기록. 개수·쿼터·예약에서 빠진다. */
export type TombState = "consumed" | "released" | "broken";
export type UploadState = OpenUploadState | TombState;

/** 판정에 필요한 항목의 모양(실제 항목은 더 많은 필드를 갖는다). */
export interface UploadView {
  state: UploadState;
  threadKey?: string;
  bytes?: number;
  size?: number;
  /** 같은 id 에 진행 중인 쓰기(소유자)가 있다. */
  writing?: boolean;
  /** release·TTL 정리가 이 항목을 지우는 중이다(곧 묘비/소멸). */
  removing?: boolean;
  /** 마지막 쓰기부터 TTL 이 지났다(`stagingExpired`) — 정리가 아직 안 돌았어도 확정하지 않는다. */
  expired?: boolean;
}

/**
 * **업로드가 만료됐나** — 마지막 쓰기부터 `STAGING_TTL_MS` 가 지났다(2026-12-13). 정리(`sweep`)가 지울 대상과 확정(`claim`)이 거절할 대상이 같은 판정이다.
 * ★정리는 주기로 돌고 앞 정리가 길면 늦어진다 — 그 사이 만료된 업로드를 확정하면 «만료 = 더는 못 넘어간다» 를 믿는 쪽(늦게 온 앞 메시지의
 *  거절 기록 수명, `routes-chat.ts` `MESSAGE_ORDER_SKIP_KEEP_MS`)이 틀린다. 그래서 확정도 이 판정을 본다.
 */
export const stagingExpired = (touchedAt: number, nowMs: number): boolean => nowMs - touchedAt > STAGING_TTL_MS;

export type Verdict =
  | { ok: true }
  | { ok: false; status: number; code: string; extra?: Record<string, unknown> };

const no = (status: number, code: string, extra?: Record<string, unknown>): Verdict =>
  extra === undefined ? { ok: false, status, code } : { ok: false, status, code, extra };

/** 디스크 예비 = max(2GiB, 볼륨의 5%). */
export const diskReserve = (totalBytes: number): number =>
  Math.max(DISK_RESERVE_MIN, Math.floor(totalBytes * DISK_RESERVE_RATIO));

/**
 * `POST /uploads` — 만들어도 되나. 순서: 크기 형식(400) → 파일 상한(413) → 볼륨(507) → 개수(429) → 쿼터(507) → 디스크 예비(507).
 * ★`disk === null` = 남은 공간을 재지 못했다 → **만들지 않는다**(2GiB 를 모르고 받으면 데몬 볼륨을 채울 수 있다).
 */
export const uploadCreateVerdict = (input: {
  bytes: unknown;
  crossVolume: boolean;
  openCount: number;
  openDeclared: number;
  openRemaining: number;
  disk: { free: number; total: number } | null;
}): Verdict => {
  const b = input.bytes;
  if (typeof b !== "number" || !Number.isSafeInteger(b) || b <= 0) return no(400, "invalid-bytes");
  if (b > STAGED_FILE_MAX) return no(413, "file-too-large", { limit: STAGED_FILE_MAX });
  if (input.crossVolume) return no(507, "staging-cross-volume");
  if (input.openCount >= STAGING_MAX_OPEN) return no(429, "too-many-uploads");
  if (input.openDeclared + b > STAGING_QUOTA) return no(507, "staging-quota");
  if (input.disk === null) return no(507, "disk-unknown");
  if (input.disk.free - input.openRemaining - b < diskReserve(input.disk.total)) return no(507, "disk-full");
  return { ok: true };
};

/**
 * `PUT /uploads/<id>?offset=N` — 이 조각을 써도 되나. 쓰기 0 인 거절만 낸다.
 * 순서: 길이 없음(411) → 빈 조각(400) → 조각 초과(413) → 오프셋 형식(400) → 없음·`moving`·묘비·지우는 중(404)
 *  → 같은 id 쓰기 중(409 busy) → 오프셋 불일치·이미 다 받음(409 {size}) → 선언 초과(413) → 동시 PUT(429) → 바닥(507).
 */
export const uploadChunkVerdict = (input: {
  entry: UploadView | undefined;
  offset: unknown;
  contentLength: unknown;
  activePuts: number;
  diskFree: number | null;
}): Verdict => {
  const len = input.contentLength;
  if (typeof len !== "number" || !Number.isSafeInteger(len) || len < 0) return no(411, "length-required");
  if (len === 0) return no(400, "empty-chunk");
  if (len > CHUNK_BYTES) return no(413, "chunk-too-large", { limit: CHUNK_BYTES });
  const off = input.offset;
  if (typeof off !== "number" || !Number.isSafeInteger(off) || off < 0) return no(400, "invalid-offset");
  const e = input.entry;
  if (e === undefined || e.removing === true || (e.state !== "open" && e.state !== "ready")) return no(404, "upload-gone");
  const size = e.size ?? 0;
  if (e.writing === true) return no(409, "chunk-busy", { size, busy: true });
  if (e.state !== "open" || off !== size) return no(409, "offset-mismatch", { size });
  if (size + len > (e.bytes ?? 0)) return no(413, "exceeds-declared");
  if (input.activePuts >= MAX_CONCURRENT_PUT) return no(429, "too-many-writes", { retryAfterMs: PUT_RETRY_AFTER_MS });
  // 재지 못했으면 «부족» 이 아니라 «모름» 이다(생성과 같은 구분 — 화면 문구가 이 코드로 갈린다).
  if (input.diskFree === null) return no(507, "disk-unknown");
  if (input.diskFree < DISK_FLOOR) return no(507, "disk-full");
  return { ok: true };
};

/** `/messages` 의 `uploads` **모양만**(부작용 0) — 배열·문자열·중복 없음·개수·`attachments` 혼용 금지. */
export const uploadsShapeVerdict = (
  uploads: unknown,
  attachments: unknown,
): { ok: true; ids: string[] } | { ok: false; code: string } => {
  if (uploads === undefined || uploads === null) return { ok: true, ids: [] };
  if (!Array.isArray(uploads) || !uploads.every((x) => typeof x === "string" && x !== "")) {
    return { ok: false, code: "invalid-uploads" };
  }
  const ids = uploads as string[];
  if (ids.length > ATTACH_MAX_COUNT) return { ok: false, code: "too-many-uploads" };
  if (new Set(ids).size !== ids.length) return { ok: false, code: "duplicate-upload" };
  if (ids.length > 0 && Array.isArray(attachments) && attachments.length > 0) {
    return { ok: false, code: "mixed-attachments" };
  }
  return { ok: true, ids };
};

/**
 * 확정해도 되나 — 각 id 존재·`ready`·같은 세션 · 합계 ≤ `STAGED_MESSAGE_MAX`.
 * ★다른 방의 업로드는 `upload-missing` 이다(있다는 사실도 알리지 않는다). 하나라도 영영 못 쓰는 것(없음·묘비·다른 방)이
 *  있으면 그것이 먼저다 — 그다음 확정 중(`busy`), 미완료 순.
 */
export const commitVerdict = (
  ids: readonly string[],
  lookup: (id: string) => UploadView | undefined,
  threadKey: string,
): { ok: true; total: number } | { ok: false; status: number; code: string } => {
  let missing = false;
  let busy = false;
  let incomplete = false;
  let total = 0;
  for (const id of ids) {
    const e = lookup(id);
    if (e === undefined || e.removing === true || e.expired === true || e.threadKey !== threadKey || (e.state !== "open" && e.state !== "ready" && e.state !== "moving")) {
      missing = true;
      continue;
    }
    if (e.state === "moving") busy = true;
    else if (e.state === "open" || e.writing === true) incomplete = true;
    total += e.bytes ?? 0;
  }
  if (missing) return { ok: false, status: 409, code: "upload-missing" };
  if (busy) return { ok: false, status: 409, code: "upload-busy" };
  if (incomplete) return { ok: false, status: 409, code: "upload-incomplete" };
  if (total > STAGED_MESSAGE_MAX) return { ok: false, status: 413, code: "upload-total-too-large" };
  return { ok: true, total };
};

/** release 가 본 그 id 의 관측(설계 §2-5 표) — 판단은 화면 `uploadArrival` 한 곳이 한다. */
export type ReleaseObservation = "released" | "consumed" | "busy" | "broken" | "unknown";

/** 스테이징 루트의 인스턴스 폴더 이름 — `<pid>-<bootId 32 hex>`. 이 형식이 아닌 것은 어떤 정리도 지우지 않는다. */
export const STAGING_DIR_RE = /^(\d+)-([0-9a-f]{32})$/;

/**
 * 남의 인스턴스 폴더를 지워도 되나 — **그 pid 가 확실히 죽었을 때만**(`process.kill(pid, 0)` 이 `ESRCH`).
 * 살아 있음·`EPERM`·형식 불일치·자기 pid·그 밖의 오류는 모두 남긴다(틀리는 방향 = «디스크를 더 씀»).
 * 같은 pid 의 다른 폴더(은퇴 목록)는 여기서 다루지 않는다 — 정리 타이머가 목록의 정확한 이름으로만 지운다.
 */
export const orphanDirVerdict = (
  name: string,
  selfPid: number,
  kill: (pid: number, signal: 0) => unknown,
): "delete" | "keep" => {
  const m = STAGING_DIR_RE.exec(name);
  if (m === null) return "keep";
  const pid = Number(m[1]);
  if (!Number.isSafeInteger(pid) || pid <= 0 || pid === selfPid) return "keep";
  try {
    kill(pid, 0);
    return "keep";
  } catch (e) {
    return (e as { code?: unknown }).code === "ESRCH" ? "delete" : "keep";
  }
};
