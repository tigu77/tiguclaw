/**
 * 회귀: **업로드 메시지의 응답이 유실됐을 때 — 서버의 긍정 기록만 믿는다** (2026-12-12 대용량 첨부 설계 §2-4 · §11-1 `uploadArrival` · §11-9).
 *
 * 지키는 것:
 *  ① 순수 판정 `uploadArrival` — 정본 순서(요청 실패=확인 중 → boot changed=확인 못 함 → busy 하나라도=확인 중 → 전부 consumed=넘김 →
 *     전부 released=안 넘김 → 그 밖=확인 못 함). ★`unknown` 은 결코 넘김이 아니다 · `[busy, unknown]` 은 확인 중 · changed+busy 는 확인 못 함
 *  ② 순수 판정 `uploadChunkAction`·`uploadFailureKey` — 404 는 재시도 안 함 · 409 {size} 는 «여기부터» · 429·5xx·네트워크는 3회까지
 *  ③ 실제 흐름(진짜 reply.js·chat-send.js) — 연결 예외·`accepted` 없는 5xx **두 갈래 모두** 같은 판정:
 *     consumed 유지(되돌리지 않음) · released 복원(경고 없음) · busy 재조회 · `[busy, unknown]` 은 아직 복원 안 함 · `[consumed, unknown]`·
 *     changed·unknown·broken 은 경고 복원 · 글 대조(`/api/chat-history`) 0 · release 실패/`busy` 지속은 «확인 중»(컴포저 빈 채) → 첫 질의부터
 *     약 2분 마감 뒤 경고 복원 · 첫 release 가 매달린 채 마감을 넘기면 복원 정확히 1회·진행 중 요청 abort·늦은 응답은 결과를 뒤집지 않음
 * 등급: 동작(진짜 소스 · 미니 DOM · 손 시계). 실제 브리지 release 의 관측 값 자체는 서버 쪽 회귀가 지킨다.
 */
import { readFileSync } from "node:fs";
import vm from "node:vm";
import { assert, type Assertion, type RegressionCheck } from "./_framework.js";
import { DASH_JS } from "./_mini-dom.js";
import { bootUploadDash, deferred, hang } from "./_dashboard-upload-dom.js";
import path from "node:path";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type R = Record<string, any>;
const show = (v: unknown): string => JSON.stringify(v).slice(0, 700);

const grabFn = (src: string, name: string): string => {
  const start = src.indexOf(`const ${name} = (`);
  if (start < 0) throw new Error(`${name} 을 못 찾음`);
  const end = src.indexOf("\n      };", start);
  return src.slice(start, end + "\n      };".length);
};

export const check: RegressionCheck = {
  name: "dashboard-upload-arrival",
  guards:
    "업로드 메시지의 응답 유실을 «넘김» 으로 단정(unknown·재시작·섞임) · 안 넘긴 것을 경고 없이 성공 처리 · 확인 중에 컴포저를 미리 되돌리거나 마감이 매달린 요청을 기다림 · 404 를 재시도",
  run: async (): Promise<Assertion[]> => {
    const out: Assertion[] = [];

    // ── ① ② 순수 판정 ──
    const util = readFileSync(path.join(DASH_JS, "util.js"), "utf8");
    const ctx: R = {};
    vm.createContext(ctx);
    vm.runInContext([grabFn(util, "uploadArrival"), grabFn(util, "uploadChunkAction"), grabFn(util, "uploadFailureKey"),
      "this.A = uploadArrival; this.C = uploadChunkAction; this.F = uploadFailureKey;"].join("\n"), ctx);
    const A = (boot: string | null, obs: string[] | null): string =>
      ctx.A(boot === null && obs === null ? null : { boot, results: Object.fromEntries((obs ?? []).map((o, i) => ["i" + i, o])) }, (obs ?? []).map((_o, i) => "i" + i));
    const table: Array<[string | null, string[] | null, string]> = [
      [null, null, "checking"], // release 요청 실패(네트워크·502/503)
      ["changed", ["consumed"], "unknown"], ["changed", ["busy"], "unknown"], ["changed", ["released"], "unknown"],
      ["same", ["consumed", "consumed"], "passed"], ["same", ["released", "released"], "notPassed"],
      ["same", ["busy"], "checking"], ["same", ["busy", "unknown"], "checking"], ["same", ["busy", "consumed"], "checking"], ["same", ["unknown", "busy"], "checking"],
      ["same", ["consumed", "unknown"], "unknown"], ["same", ["unknown"], "unknown"], ["same", ["broken"], "unknown"],
      ["same", ["released", "consumed"], "unknown"], ["same", ["released", "broken"], "unknown"],
    ];
    const bad = table.filter(([b, o, want]) => A(b, o) !== want).map(([b, o, want]) => `${b}:${JSON.stringify(o)}→${A(b, o)}(기대 ${want})`);
    const missingId = ctx.A({ boot: "same", results: { x: "consumed" } }, ["x", "y"]);
    out.push(assert(
      "★① uploadArrival — 정본 순서 표 15줄 · 요청에 없는 id 는 넘김이 아님 · 모양이 다르면 확인 못 함",
      bad.length === 0 && missingId === "unknown" && ctx.A({ results: {} }, ["x"]) === "unknown" && ctx.A({ boot: "same" }, ["x"]) === "unknown",
      bad.length === 0 ? `${table.length}줄 일치 · 빠진 id → ${missingId}` : bad.join(" · "),
    ));
    const C = (s: number, b: unknown, n = 0): string => JSON.stringify(ctx.C(s, b, n));
    const chunkCases: Array<[string, string]> = [
      [C(200, { size: 8 }), '{"kind":"ok","size":8}'], [C(200, {}), '{"kind":"fail","status":200}'],
      [C(409, { size: 4 }), '{"kind":"resume","size":4}'], [C(409, { size: 4, busy: true }), '{"kind":"retry","waitMs":1000}'],
      [C(409, { size: 4, busy: true }, 3), '{"kind":"fail","status":409}'],
      [C(404, { code: "upload-gone" }), '{"kind":"gone","status":404}'], [C(404, { code: "upload-gone" }, 0), '{"kind":"gone","status":404}'],
      [C(429, { retryAfterMs: 1500 }), '{"kind":"retry","waitMs":1500}'], [C(429, {}, 1), '{"kind":"retry","waitMs":2000}'],
      [C(0, undefined, 2), '{"kind":"retry","waitMs":4000}'], [C(0, undefined, 3), '{"kind":"fail","status":0}'],
      [C(502, { error: "x" }), '{"kind":"retry","waitMs":1000}'], [C(500, { accepted: true }), '{"kind":"fail","status":500}'],
      [C(413, {}), '{"kind":"fail","status":413}'], [C(507, {}), '{"kind":"fail","status":507}'], [C(400, {}), '{"kind":"fail","status":400}'], [C(411, {}), '{"kind":"fail","status":411}'],
    ];
    const badChunk = chunkCases.filter(([got, want]) => got !== want);
    // 507 은 원인 코드로 가른다 — 공간 부족(disk-full·staging-quota) / 확인 불가(disk-unknown·staging-cross-volume) / 코드 못 읽음 = 일반 실패(GPT R1·R2).
    const keys = [ctx.F(507, false, "disk-full"), ctx.F(413), ctx.F(429), ctx.F(404), ctx.F(0), ctx.F(500), ctx.F(507, true),
      ctx.F(507, false, "staging-quota"), ctx.F(507, false, "disk-unknown"), ctx.F(507, false, "staging-cross-volume"), ctx.F(507)];
    out.push(assert(
      "★② uploadChunkAction — 404 는 재시도 안 함(gone) · 409 {size} 는 resume · busy·429·5xx·네트워크는 1·2·4초(429 는 retryAfterMs) 3회까지 · 그 밖 4xx·507 은 실패 / 실패 문구 키",
      badChunk.length === 0 && JSON.stringify(keys) === JSON.stringify(["chat.upload.disk", "chat.upload.tooBig", "chat.upload.busy", "chat.upload.gone", "chat.upload.failed", "chat.upload.failed", "chat.upload.cancelled",
        "chat.upload.disk", "chat.upload.storageUnavailable", "chat.upload.storageUnavailable", "chat.upload.failed"]),
      badChunk.length === 0 ? `${chunkCases.length}줄 일치 · 키 ${keys.join()}` : badChunk.map(([g, w]) => `${g} ≠ ${w}`).join(" · "),
    ));

    // ── ③ 실제 흐름 — 두 갈래 × 관측 ──
    const branches: Array<[string, () => { status: number; body?: unknown } | "throw"]> = [
      ["연결 예외", () => "throw"],
      ["accepted 없는 502", () => ({ status: 502, body: { error: "bridge unreachable: socket hang up" } })],
    ];
    const results = (ids: string[], obs: string[]): R => Object.fromEntries(ids.map((id, i) => [id, obs[i % obs.length]]));
    const errors: string[] = [];
    const scenario = async (branch: () => { status: number; body?: unknown } | "throw", release: (ids: string[], call: number, signal?: AbortSignal) => unknown) => {
      const t = await bootUploadDash();
      t.queue([["a.png", "image/png", 6], ["b.txt", "text/plain", 3]]);
      const q = t.pending();
      t.srv.onMessages = () => branch();
      let calls = 0;
      t.srv.onRelease = (b, signal) => { calls += 1; return release(b.ids as string[], calls, signal) as never; };
      await t.submit("유실된 글");
      await t.clock.advance(20); // 업로드 → /messages 실패 → 첫 release
      const snap = (): R => ({ pending: t.pending().length, input: t.$("chat-input").value, warn: t.localTexts().filter((s) => s === t.i18n("chat.upload.unconfirmed")).length,
        releases: calls, history: t.count((r) => r.url.startsWith("/api/chat-history")), revoked: t.revoked.length, restoredSame: JSON.stringify(t.pending().map((a: R) => a.url)) === JSON.stringify(q.map((a: R) => a.url)) });
      return { t, snap, errorsRef: () => errors.push(...t.clock.errors) };
    };
    for (const [label, branch] of branches) {
      // consumed → 넘김: 되돌리지 않음.
      {
        const s = await scenario(branch, (ids) => ({ status: 200, body: { boot: "same", results: results(ids, ["consumed"]) } }));
        await s.t.clock.advance(1000);
        const v = s.snap();
        out.push(assert(`★③[${label}] 전부 consumed → 넘김: 글·첨부 안 되돌림 · 경고 0 · 글 대조 0 · URL 폐기(결과 처리)`,
          v.pending === 0 && v.input === "" && v.warn === 0 && v.history === 0 && v.releases === 1 && v.revoked === 2, show(v)));
        s.errorsRef();
      }
      // released → 안 넘김: 경고 없이 복원.
      {
        const s = await scenario(branch, (ids) => ({ status: 200, body: { boot: "same", results: results(ids, ["released"]) } }));
        await s.t.clock.advance(1000);
        const v = s.snap();
        out.push(assert(`★③[${label}] 전부 released → 안 넘김: 글·첨부 복원(URL 유지) · «확인 못 함» 경고 없음 · 글 대조 0`,
          v.pending === 2 && v.restoredSame && v.input === "유실된 글" && v.warn === 0 && v.history === 0 && v.revoked === 0, show(v)));
        s.errorsRef();
      }
      // busy → (재조회) → consumed.
      {
        const s = await scenario(branch, (ids, n) => ({ status: 200, body: { boot: "same", results: results(ids, [n === 1 ? "busy" : "consumed"]) } }));
        const early = s.snap();
        await s.t.clock.advance(1500);
        const v = s.snap();
        out.push(assert(`★③[${label}] busy → 확인 중(컴포저 빈 채) → 1초 뒤 재조회 consumed → 넘김`,
          early.pending === 0 && early.input === "" && early.releases === 1 && v.releases === 2 && v.pending === 0 && v.warn === 0, show({ early, v })));
        s.errorsRef();
      }
      // 확인 못 함 갈래들 — 경고 복원.
      for (const [what, rel] of [
        ["[consumed, unknown]", (ids: string[]) => ({ status: 200, body: { boot: "same", results: results(ids, ["consumed", "unknown"]) } })],
        ["boot changed", (ids: string[]) => ({ status: 200, body: { boot: "changed", results: results(ids, ["consumed"]) } })],
        ["전부 unknown", (ids: string[]) => ({ status: 200, body: { boot: "same", results: results(ids, ["unknown"]) } })],
        ["broken", (ids: string[]) => ({ status: 200, body: { boot: "same", results: results(ids, ["broken"]) } })],
      ] as const) {
        const s = await scenario(branch, (ids) => rel(ids));
        await s.t.clock.advance(1000);
        const v = s.snap();
        out.push(assert(`★③[${label}] ${what} → 확인 못 함: «보냈는지 확인하지 못했습니다» 경고와 함께 복원 1회 · 글 대조 0`,
          v.pending === 2 && v.restoredSame && v.input === "유실된 글" && v.warn === 1 && v.history === 0 && v.releases === 1, show(v)));
        s.errorsRef();
      }
      // [busy, unknown] 지속 · release 실패 지속 → 확인 중 → 마감 뒤 경고 복원 1회.
      for (const [what, rel] of [
        ["[busy, unknown] 지속", (ids: string[]) => ({ status: 200, body: { boot: "same", results: results(ids, ["busy", "unknown"]) } })],
        ["release 502 지속(재시작 창)", () => ({ status: 502, body: { error: "bridge unreachable" } })],
      ] as const) {
        const s = await scenario(branch, (ids) => rel(ids));
        await s.t.clock.advance(60_000);
        const mid = s.snap();
        await s.t.clock.advance(65_000);
        const end = s.snap();
        await s.t.clock.advance(120_000);
        const later = s.snap();
        out.push(assert(`★③[${label}] ${what} → 60초엔 아직 복원 안 함(확인 중 · 재조회 여러 번) → 약 2분 마감 뒤 경고 복원 정확히 1회 · 그 뒤 재조회 없음`,
          mid.pending === 0 && mid.input === "" && mid.releases >= 3 && end.pending === 2 && end.warn === 1 && end.history === 0 &&
            later.releases === end.releases && later.warn === 1 && later.pending === 2, show({ mid, end, later })));
        s.errorsRef();
      }
    }
    // 첫 release 가 응답 없이 매달린 채 마감을 넘긴다 — 늦게 온 consumed 가 결과를 뒤집지 않는다.
    {
      const late = deferred<{ status: number; body?: unknown }>();
      let firstSignal: AbortSignal | undefined;
      const s = await scenario(branches[0]![1], (_ids, n, signal) => { if (n === 1) { firstSignal = signal; return late.promise; } return hang(signal); });
      await s.t.clock.advance(119_000);
      const before = s.snap();
      await s.t.clock.advance(2_000);
      const at = s.snap();
      const abortedAtDeadline = firstSignal?.aborted === true;
      late.resolve({ status: 200, body: { boot: "same", results: { u1: "consumed", u2: "consumed" } } });
      await s.t.clock.advance(5_000);
      const after = s.snap();
      out.push(assert("★③ 첫 release 가 매달린 채 → 마감 전엔 복원 안 함 · 마감(약 2분)에 경고 복원 정확히 1회 · 진행 중 요청 abort · 늦은 consumed 응답이 결과를 뒤집지 않음",
        before.pending === 0 && before.releases === 1 && at.pending === 2 && at.warn === 1 && abortedAtDeadline &&
          after.pending === 2 && after.warn === 1 && after.input === "유실된 글", show({ before, at, abortedAtDeadline, after })));
      s.errorsRef();
    }
    out.push(assert("실행 오류 0", errors.length === 0, show(errors)));
    return out;
  },
};
