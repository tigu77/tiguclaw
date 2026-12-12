/**
 * 회귀: **조각 업로드 판정(순수 함수)의 경계** — 2GiB·4GiB·개수 64·쿼터 8GiB·디스크 예비 max(2GiB,5%)·바닥 1GiB 를
 *  실제 파일 없이 숫자로 본다(설계 `docs/decisions/2026-12-11-dashboard-large-attachments-design.md` §11-1 서버 몫).
 *
 * ★큰 수의 경계는 디스크를 채워 시험하지 않는다 — 판정이 순수 함수라 숫자만 넣으면 된다(설계 §8 Q7).
 * 등급: 순수(데몬·디스크·네트워크 0).
 */
import { assert, type Assertion, type RegressionCheck } from "./_framework.js";
import { loadPluginModule } from "./_framework.js";

// ★plugins/ 를 리터럴 지정자로 import 하지 않는다 — 타입 자리라도(rootDir=src 빌드가 죽는다 — `src-stays-inside-src`). 그래서 모듈 타입은 느슨하게 둔다.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type V = any;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type A = any;

const GiB = 1024 ** 3;

export const check: RegressionCheck = {
  name: "bridge-upload-verdicts",
  guards:
    "대시보드 조각 업로드의 생성·조각·확정·고아 폴더 판정 경계(2GiB/4GiB·개수·쿼터·디스크 예비·바닥·오프셋·묘비·다른 방·EPERM) — 판정이 어긋나면 디스크 고갈·남의 업로드 삭제·다른 방 첨부 끌어오기·묘비가 «완료» 로 읽힘",
  run: async (): Promise<Assertion[]> => {
    const out: Assertion[] = [];
    const v = await loadPluginModule<V>("../../../plugins/http-bridge/upload-verdicts.ts");
    const a = await loadPluginModule<A>("../../../plugins/http-bridge/attachments.ts");
    const eq = (name: string, got: unknown, want: unknown): void => {
      out.push(assert(name, JSON.stringify(got) === JSON.stringify(want), { got, want }));
    };

    out.push(assert("한도 상수 — 파일 2GiB · 메시지 4GiB(정태님 수락값)", a.STAGED_FILE_MAX === 2 * GiB && a.STAGED_MESSAGE_MAX === 4 * GiB, [a.STAGED_FILE_MAX, a.STAGED_MESSAGE_MAX]));

    // ── 생성 ───────────────────────────────────────────────────────────────
    const roomy = { free: 1000 * GiB, total: 1000 * GiB };
    const base = { crossVolume: false, openCount: 0, openDeclared: 0, openRemaining: 0, disk: roomy };
    const code = (r: { ok: boolean; code?: string; status?: number }): string => (r.ok ? "ok" : `${r.status}:${r.code}`);
    eq("생성: 크기 0 → 400", code(v.uploadCreateVerdict({ ...base, bytes: 0 })), "400:invalid-bytes");
    eq("생성: 소수·문자열 → 400", [code(v.uploadCreateVerdict({ ...base, bytes: 1.5 })), code(v.uploadCreateVerdict({ ...base, bytes: "5" }))], ["400:invalid-bytes", "400:invalid-bytes"]);
    eq("생성: 정확히 2GiB → 통과", code(v.uploadCreateVerdict({ ...base, bytes: 2 * GiB })), "ok");
    eq("생성: 2GiB+1 → 413", code(v.uploadCreateVerdict({ ...base, bytes: 2 * GiB + 1 })), "413:file-too-large");
    eq("생성: 볼륨이 다르면 → 507 staging-cross-volume", code(v.uploadCreateVerdict({ ...base, bytes: 10, crossVolume: true })), "507:staging-cross-volume");
    eq("생성: 열린 63개 → 통과 · 64개 → 429", [code(v.uploadCreateVerdict({ ...base, bytes: 10, openCount: 63 })), code(v.uploadCreateVerdict({ ...base, bytes: 10, openCount: 64 })), code(v.uploadCreateVerdict({ ...base, bytes: 10, openCount: 65 }))], ["ok", "429:too-many-uploads", "429:too-many-uploads"]);
    eq("생성: 쿼터 정확히 8GiB → 통과 · +1 → 507", [code(v.uploadCreateVerdict({ ...base, bytes: 2 * GiB, openDeclared: 6 * GiB })), code(v.uploadCreateVerdict({ ...base, bytes: 2 * GiB, openDeclared: 6 * GiB + 1 }))], ["ok", "507:staging-quota"]);
    eq("생성: 남은 공간을 못 재면 → 507(모르고 받지 않는다)", code(v.uploadCreateVerdict({ ...base, bytes: 10, disk: null })), "507:disk-unknown");
    // 예비 = max(2GiB, 5%) — 작은 볼륨은 2GiB, 큰 볼륨은 5%.
    eq("예비: 10GiB 볼륨 → 2GiB · 100GiB → 5GiB", [v.diskReserve(10 * GiB), v.diskReserve(100 * GiB)], [2 * GiB, 5 * GiB]);
    const total = 100 * GiB; // 예비 5GiB
    const bytes = 1 * GiB;
    const remaining = 3 * GiB;
    const exact = 5 * GiB + remaining + bytes;
    eq("생성: 여유 == 예비+예약+bytes → 통과 · −1 → 507", [
      code(v.uploadCreateVerdict({ ...base, bytes, openRemaining: remaining, disk: { free: exact, total } })),
      code(v.uploadCreateVerdict({ ...base, bytes, openRemaining: remaining, disk: { free: exact - 1, total } })),
    ], ["ok", "507:disk-full"]);
    eq("생성: 묘비는 개수에 안 든다 — 호출부가 열린 것만 센다(broken 64개가 있어도 openCount=0 이면 생성)", code(v.uploadCreateVerdict({ ...base, bytes: 10, openCount: 0 })), "ok");

    // ── 조각 ───────────────────────────────────────────────────────────────
    const open = { state: "open" as const, bytes: 100, size: 40 };
    const cb = { entry: open, offset: 40, contentLength: 10, activePuts: 0, diskFree: 10 * GiB };
    const c = (r: ReturnType<V["uploadChunkVerdict"]>): unknown => (r.ok ? "ok" : { s: r.status, c: r.code, ...(r.extra ?? {}) });
    eq("조각: 오프셋 일치 → 통과", c(v.uploadChunkVerdict(cb)), "ok");
    eq("조각: Content-Length 없음 → 411", c(v.uploadChunkVerdict({ ...cb, contentLength: undefined })), { s: 411, c: "length-required" });
    eq("조각: 빈 조각 → 400(수명을 늘리지 못한다)", c(v.uploadChunkVerdict({ ...cb, contentLength: 0 })), { s: 400, c: "empty-chunk" });
    eq("조각: 8MiB 초과 → 413", c(v.uploadChunkVerdict({ ...cb, contentLength: v.CHUNK_BYTES + 1, entry: { ...open, bytes: 1e9 } })), { s: 413, c: "chunk-too-large", limit: v.CHUNK_BYTES });
    eq("조각: 오프셋 불일치 → 409 {size}", c(v.uploadChunkVerdict({ ...cb, offset: 30 })), { s: 409, c: "offset-mismatch", size: 40 });
    eq("조각: ready 에 마지막 조각 재전송 → 409 {size: bytes}(쓰기 0)", c(v.uploadChunkVerdict({ ...cb, entry: { state: "ready", bytes: 100, size: 100 }, offset: 90 })), { s: 409, c: "offset-mismatch", size: 100 });
    for (const st of ["moving", "consumed", "released", "broken"] as const) {
      eq(`조각: ${st} → 404 upload-gone`, c(v.uploadChunkVerdict({ ...cb, entry: { state: st, bytes: 100, size: 40 } })), { s: 404, c: "upload-gone" });
    }
    eq("조각: 없음 → 404 upload-gone", c(v.uploadChunkVerdict({ ...cb, entry: undefined })), { s: 404, c: "upload-gone" });
    eq("조각: 지우는 중 → 404 upload-gone", c(v.uploadChunkVerdict({ ...cb, entry: { ...open, removing: true } })), { s: 404, c: "upload-gone" });
    eq("조각: 선언 초과 → 413", c(v.uploadChunkVerdict({ ...cb, contentLength: 61 })), { s: 413, c: "exceeds-declared" });
    eq("조각: 같은 id 쓰기 중 → 409 {size, busy}", c(v.uploadChunkVerdict({ ...cb, entry: { ...open, writing: true } })), { s: 409, c: "chunk-busy", size: 40, busy: true });
    eq("조각: 동시 PUT 2 → 429 {retryAfterMs}", c(v.uploadChunkVerdict({ ...cb, activePuts: 2 })), { s: 429, c: "too-many-writes", retryAfterMs: v.PUT_RETRY_AFTER_MS });
    eq("조각: 바닥 정확히 1GiB → 통과 · −1 → 507", [c(v.uploadChunkVerdict({ ...cb, diskFree: GiB })), c(v.uploadChunkVerdict({ ...cb, diskFree: GiB - 1 }))], ["ok", { s: 507, c: "disk-full" }]);
    eq("조각: 남은 공간을 못 재면 → 507 disk-unknown(부족이라 단정하지 않는다)", c(v.uploadChunkVerdict({ ...cb, diskFree: null })), { s: 507, c: "disk-unknown" });
    // ★예비 정확 경계에서 만든 두 업로드의 조각을 동시에 진행해도 정상 조각은 507 이 아니다 — 조각 판정엔 예약 산수가 없다.
    eq("조각: 예비 경계에서 만든 두 업로드가 동시에 써도(여유가 예비만 남아도) 정상 조각 통과", [
      c(v.uploadChunkVerdict({ ...cb, activePuts: 0, diskFree: 5 * GiB })),
      c(v.uploadChunkVerdict({ ...cb, activePuts: 1, diskFree: 5 * GiB })),
    ], ["ok", "ok"]);

    // ── 모양 ───────────────────────────────────────────────────────────────
    const s = (u: unknown, att?: unknown): string => { const r = v.uploadsShapeVerdict(u, att); return r.ok ? `ok:${r.ids.length}` : r.code; };
    eq("모양: 없음·빈 배열 → 업로드 0", [s(undefined), s([])], ["ok:0", "ok:0"]);
    eq("모양: 문자열 아님·중복·11개·attachments 혼용 → 거절", [s(["a", 1]), s(["a", "a"]), s(Array.from({ length: 11 }, (_, i) => `x${i}`)), s(["a"], [{ dataBase64: "AA==" }])], ["invalid-uploads", "duplicate-upload", "too-many-uploads", "mixed-attachments"]);

    // ── 확정 ───────────────────────────────────────────────────────────────
    const table: Record<string, { state: string; threadKey?: string; bytes?: number; size?: number }> = {
      r1: { state: "ready", threadKey: "t1", bytes: 10, size: 10 },
      r2: { state: "ready", threadKey: "t1", bytes: 20, size: 20 },
      o1: { state: "open", threadKey: "t1", bytes: 20, size: 5 },
      m1: { state: "moving", threadKey: "t1", bytes: 20, size: 20 },
      other: { state: "ready", threadKey: "t2", bytes: 10, size: 10 },
      cons: { state: "consumed" },
      rel: { state: "released" },
      brk: { state: "broken" },
      big1: { state: "ready", threadKey: "t1", bytes: 2 * GiB, size: 2 * GiB },
      big2: { state: "ready", threadKey: "t1", bytes: 2 * GiB, size: 2 * GiB },
      big3: { state: "ready", threadKey: "t1", bytes: 1, size: 1 },
    };
    const k = (ids: string[]): string => { const r = v.commitVerdict(ids, (id: string) => table[id], "t1"); return r.ok ? `ok:${r.total}` : `${r.status}:${r.code}`; };
    eq("확정: 정상 → 합계", k(["r2", "r1"]), "ok:30");
    eq("확정: 다른 방 → upload-missing(있다는 것도 알리지 않는다)", k(["r1", "other"]), "409:upload-missing");
    eq("확정: 미완료 → upload-incomplete", k(["r1", "o1"]), "409:upload-incomplete");
    eq("확정: 확정 중 → upload-busy", k(["r1", "m1"]), "409:upload-busy");
    eq("확정: 묘비 셋·없음 → upload-missing", [k(["cons"]), k(["rel"]), k(["brk"]), k(["nope"])], Array(4).fill("409:upload-missing"));
    eq("확정: 없음이 섞이면 busy·incomplete 보다 먼저", k(["m1", "o1", "nope"]), "409:upload-missing");
    eq("확정: 합계 정확히 4GiB → 통과 · +1 → 413", [k(["big1", "big2"]), k(["big1", "big2", "big3"])], [`ok:${4 * GiB}`, "413:upload-total-too-large"]);

    // ── 고아 폴더 ──────────────────────────────────────────────────────────
    const hex = "0123456789abcdef0123456789abcdef";
    const thrower = (code: string) => (): never => { throw Object.assign(new Error(code), { code }); };
    eq("고아: ESRCH 만 삭제", v.orphanDirVerdict(`4242-${hex}`, 1, thrower("ESRCH")), "delete");
    eq("고아: EPERM(존재·권한 없음)·기타 오류·살아 있음 → 보존", [v.orphanDirVerdict(`4242-${hex}`, 1, thrower("EPERM")), v.orphanDirVerdict(`4242-${hex}`, 1, thrower("EINVAL")), v.orphanDirVerdict(`4242-${hex}`, 1, () => true)], ["keep", "keep", "keep"]);
    eq("고아: 이름 형식 불일치·자기 pid → 보존(kill 도 안 부른다)", [v.orphanDirVerdict("notes.txt", 1, thrower("ESRCH")), v.orphanDirVerdict(`4242-${hex.toUpperCase()}`, 1, thrower("ESRCH")), v.orphanDirVerdict(`4242-${hex}x`, 1, thrower("ESRCH")), v.orphanDirVerdict(`7-${hex}`, 7, thrower("ESRCH"))], ["keep", "keep", "keep", "keep"]);
    return out;
  },
};
