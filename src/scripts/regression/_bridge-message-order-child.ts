/**
 * 자식 프로브 — 브리지를 **이 프로세스 안에** 임시 홈·임시 포트로 띄우고(핸들러는 순서 기록 스텁), 첨부 이동을 업로드 시험 갈고리로 붙잡아
 * `orderAfter` 가 접수 순서를 지키는지 실제 HTTP 로 본다(부모 `bridge-message-order.ts`). 파일은 수 KiB 합성 데이터뿐.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { assertIsolated } from "./_framework.js";
import { childCollector } from "./_child-checks.js";
import { freePort } from "./_probe-helpers.js";

assertIsolated();
const home = fs.mkdtempSync(path.join(process.env.TIGUCLAW_HOME!, "mord-"));
process.env.TIGUCLAW_HOME = home;
const port = await freePort();
process.env.HTTP_BRIDGE_PORT = String(port);
process.env.HTTP_BRIDGE_TOKEN = "regr-order-admin"; // 시험용 합성 토큰(임시 홈·임시 포트 브리지)
const { initStore } = await import("../../store/sessions.js");
initStore();
// ★plugins/ 를 리터럴 지정자로 import 하지 않는다(rootDir=src 빌드 — `src-stays-inside-src`). 모양만 적는다.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;
const up = (await import(new URL("../../../plugins/http-bridge/uploads.ts", import.meta.url).href)) as Any;
const order = (await import(new URL("../../../plugins/http-bridge/message-order.ts", import.meta.url).href)) as Any;
const { default: HttpBridge } = (await import(new URL("../../../plugins/http-bridge/index.ts", import.meta.url).href)) as {
  default: new () => { startChannel: (h: unknown) => Promise<void>; stop: () => Promise<void> };
};
const hooks: { afterMove?: (index: number) => Promise<void> } = up.uploadTestHooks;
const { check, done } = childCollector();
const tick = (ms = 20): Promise<void> => new Promise((r) => setTimeout(r, ms));

// ── 1. 순서 기록 단위(실제 시계 — 짧은 시한) ────────────────────────────────
{
  const mo = order.createMessageOrder({ arrivalWaitMs: 80, keepMs: 1000, max: 3, skipKeepMs: 60_000 });
  const settleA = mo.arrive("t", "A");
  let bDone = false;
  const b = mo.after("t", "A").then((v: string) => { bDone = true; return v; });
  await tick(30);
  const beforeSettle = bDone;
  settleA();
  const bv = await b;
  const again = await mo.after("t", "A"); // 끝난 기록 — 곧바로
  // 아직 안 온 앞 메시지 — 시한 안에 오면 그 메시지의 접수까지 기다린다
  let cDone = false;
  const c = mo.after("t", "C").then((v: string) => { cDone = true; return v; });
  await tick(20);
  const settleC = mo.arrive("t", "C");
  await tick(20);
  const cBeforeSettle = cDone;
  settleC();
  const cv = await c;
  // 끝내 안 오면 시한 뒤 «skipped» 로 진행하고, 그 뒤 늦게 온 앞 메시지는 받지 않는다(`arrive` = null) · 다른 대화의 같은 id 는 다른 메시지
  const t0 = Date.now();
  const dv = await mo.after("t", "D");
  const waited = Date.now() - t0;
  const lateD = mo.arrive("t", "D");
  const otherThread = await mo.after("u", "A");
  check("단위: 앞 메시지 접수 전엔 기다리고 접수에 풀림 · 끝난 기록은 바로 · 늦게 도착한 앞 메시지도 접수까지 · 안 오면 시한 뒤 skipped · 건너뛴 뒤 늦게 온 것은 거절(null) · 대화가 다르면 다른 메시지",
    beforeSettle === false && bv === "settled" && again === "settled" && cBeforeSettle === false && cv === "settled" &&
      dv === "skipped" && waited >= 70 && lateD === null && otherThread === "skipped",
    { beforeSettle, bv, again, cBeforeSettle, cv, dv, waited, lateD, otherThread });
  // 상한: 끝난 기록만 오래된 것부터 빠진다 — 진행 중(옮기는 중)인 기록은 상한을 넘어도 남아 뒤 메시지가 계속 기다린다
  const settleU = mo.arrive("p", "U");
  for (const id of ["E", "F", "G", "H"]) mo.arrive("p", id)!();
  let uDone = false;
  const u = mo.after("p", "U").then((v: string) => { uDone = true; return v; });
  await tick(120); // 도착 대기 시한(80ms)보다 길게 — 빠졌다면 skipped 로 끝났을 것이다
  const uBefore = uDone;
  settleU!();
  const uv = await u;
  const kept = await mo.after("p", "H");
  check("단위: 기록 상한(3)을 넘쳐도 진행 중 기록(U)은 남아 끝날 때까지 기다림 · 최근 끝난 기록(H)은 settled", uBefore === false && uv === "settled" && kept === "settled", { uBefore, uv, kept });
  // 건너뛴 기록은 상한과 무관하게 남는다 — 다른 대화 기록이 상한을 넘겨도 늦게 온 D 는 여전히 거절(R3)
  for (let n = 0; n < 10; n++) mo.arrive("q", `Z${n}`)!();
  const lateDAgain = mo.arrive("t", "D");
  check("단위: 건너뛴 기록(D)은 끝난 기록 상한(3)이 몇 번 넘쳐도 유지 — 늦게 온 D 는 계속 거절(null)", lateDAgain === null, { lateDAgain });
}

// ── 2. 실제 브리지: 첨부 이동을 붙잡은 채 뒤 메시지 ─────────────────────────────
type Msg = { text: string; threadKey: string; correlationId?: string };
const calls: string[] = [];
const handler = (m: Msg): Promise<unknown> => { calls.push(m.text); return new Promise(() => {}); }; // 턴은 끝나지 않는다(답변 완료를 기다리지 않음을 본다)
const bridge = new HttpBridge();
await bridge.startChannel(handler);
const TOKEN = "regr-order-admin";
const auth = { Authorization: `Bearer ${TOKEN}` };
const fetch = (u: string, init: RequestInit = {}): Promise<Response> =>
  globalThis.fetch(u, { ...init, headers: { ...(init.headers as Record<string, string> | undefined), Connection: "close" } });
const j = async (method: string, p: string, body?: unknown): Promise<{ status: number; body: Record<string, unknown> }> => {
  const res = await fetch(`http://127.0.0.1:${port}${p}`, { method, headers: { ...auth, "Content-Type": "application/json" }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
  return { status: res.status, body: (await res.json().catch(() => ({}))) as Record<string, unknown> };
};
const ready = async (tk: string): Promise<string> => {
  const buf = crypto.randomBytes(2000);
  const c = await j("POST", "/uploads", { threadKey: tk, filename: "a.txt", mimeType: "text/plain", bytes: buf.length });
  const id = c.body.uploadId as string;
  const res = await fetch(`http://127.0.0.1:${port}/uploads/${id}?offset=0`, { method: "PUT", headers: { ...auth, "Content-Type": "application/octet-stream" }, body: new Uint8Array(buf) });
  if (res.status !== 200) throw new Error(`put ${res.status}`);
  return id;
};
/** 응답을 기다리지 않고 보낸다(턴이 끝나지 않으므로 응답은 오지 않을 수 있다). */
const fire = (body: Record<string, unknown>): Promise<{ status: number; body: Record<string, unknown> }> => j("POST", "/messages", body);
const held = (): { open: () => void; hit: () => Promise<void>; reached: Promise<void> } => {
  let open!: () => void; let reach!: () => void;
  const wait = new Promise<void>((r) => { open = r; });
  const reached = new Promise<void>((r) => { reach = r; });
  return { open, reached, hit: () => { reach(); return wait; } };
};

try {
  // 2a. A(첨부, 이동 붙잡힘) → B(글, orderAfter=A): 이동 중엔 B 도 핸들러에 안 감 → 이동 끝 → A, B 순서
  {
    const tk = "dashboard:ord-a";
    const id = await ready(tk);
    const h = held();
    hooks.afterMove = () => h.hit();
    const c0 = calls.length;
    void fire({ text: "A 사진", threadKey: tk, correlationId: "cA", uploads: [id] });
    await h.reached;
    void fire({ text: "B 글", threadKey: tk, correlationId: "cB", orderAfter: "cA" });
    await tick(150);
    const whileMoving = calls.slice(c0);
    hooks.afterMove = undefined;
    h.open();
    for (let k = 0; k < 50 && calls.length < c0 + 2; k++) await tick(20);
    check("브리지: A 첨부 이동 중 orderAfter=A 인 B 는 핸들러 0 → 이동 끝 → A, B 순서(A 턴이 끝나지 않아도 B 는 넘어감)",
      JSON.stringify(whileMoving) === JSON.stringify([]) && JSON.stringify(calls.slice(c0)) === JSON.stringify(["A 사진", "B 글"]), { whileMoving, after: calls.slice(c0) });
  }
  // 2b. 대조 — orderAfter 없이 보내면 B 가 이동 중인 A 를 추월한다(위 순서가 이 필드 덕분임을 본다)
  {
    const tk = "dashboard:ord-b";
    const id = await ready(tk);
    const h = held();
    hooks.afterMove = () => h.hit();
    const c0 = calls.length;
    void fire({ text: "A2 사진", threadKey: tk, correlationId: "cA2", uploads: [id] });
    await h.reached;
    void fire({ text: "B2 글", threadKey: tk, correlationId: "cB2" });
    for (let k = 0; k < 50 && calls.length < c0 + 1; k++) await tick(20);
    const first = calls.slice(c0);
    hooks.afterMove = undefined;
    h.open();
    for (let k = 0; k < 50 && calls.length < c0 + 2; k++) await tick(20);
    check("브리지 대조: orderAfter 없으면 이동 중 B 가 먼저 핸들러에(역전 재현)", JSON.stringify(first) === JSON.stringify(["B2 글"]), { first, after: calls.slice(c0) });
  }
  // 2e. orderAfter 목록 — 이동 중인 A5 와 (거절로 이미 끝난) C5 를 함께 실은 D5 는 C5 가 끝났어도 A5 를 기다린다(뒤 첨부가 먼저 끝나도 앞 첨부를 추월하지 않음)
  {
    const tk = "dashboard:ord-e";
    const id = await ready(tk);
    const h = held();
    hooks.afterMove = () => h.hit();
    const c0 = calls.length;
    void fire({ text: "A5 사진", threadKey: tk, correlationId: "cA5", uploads: [id] });
    await h.reached;
    const c5 = await fire({ text: "C5 사진", threadKey: tk, correlationId: "cC5", uploads: ["fedcba9876543210fedcba9876543210"], orderAfter: [] });
    void fire({ text: "D5 글", threadKey: tk, correlationId: "cD5", orderAfter: ["cA5", "cC5"] });
    await tick(150);
    const whileMoving = calls.slice(c0);
    hooks.afterMove = undefined;
    h.open();
    for (let k = 0; k < 50 && calls.length < c0 + 2; k++) await tick(20);
    check("브리지: orderAfter 목록 [A5(이동 중), C5(거절로 끝남)] 인 D5 는 A5 이동 중 핸들러 0 → A5, D5 순서",
      c5.status >= 400 && c5.status < 500 && JSON.stringify(whileMoving) === JSON.stringify([]) && JSON.stringify(calls.slice(c0)) === JSON.stringify(["A5 사진", "D5 글"]),
      { c5: c5.status, whileMoving, after: calls.slice(c0) });
  }
  // 2f. 목록 상한(100)을 넘으면 400 invalid-order-after(조용히 자르지 않음) · 그 메시지를 기다리던 뒤 메시지는 풀림 · 건너뜀 수명 ≥ 업로드 TTL + 정리 주기
  {
    const tk = "dashboard:ord-f";
    const c0 = calls.length;
    const tooMany = await fire({ text: "F 너무 많음", threadKey: tk, correlationId: "cF", orderAfter: Array.from({ length: 101 }, (_v, i) => `x${i}`) });
    void fire({ text: "G 뒤", threadKey: tk, correlationId: "cG", orderAfter: ["cF"] });
    for (let k = 0; k < 50 && calls.length < c0 + 1; k++) await tick(20);
    const rc = (await import(new URL("../../../plugins/http-bridge/routes-chat.ts", import.meta.url).href)) as Any;
    const uv = (await import(new URL("../../../plugins/http-bridge/upload-verdicts.ts", import.meta.url).href)) as Any;
    check("브리지: orderAfter 101개 → 400 invalid-order-after(핸들러 0) · 그것을 기다리던 G 는 1회 · 건너뜀 수명 ≥ 업로드 TTL + 정리 주기",
      tooMany.status === 400 && tooMany.body.code === "invalid-order-after" && JSON.stringify(calls.slice(c0)) === JSON.stringify(["G 뒤"]) &&
        rc.MESSAGE_ORDER_SKIP_KEEP_MS >= uv.STAGING_TTL_MS + uv.SWEEP_INTERVAL_MS,
      { tooMany, after: calls.slice(c0), keep: rc.MESSAGE_ORDER_SKIP_KEEP_MS });
  }
  // 2g. 업로드는 마지막 쓰기부터 TTL 이 지나면 정리 전이라도 확정되지 않는다(409 upload-missing · 핸들러 0) — 건너뜀 기록 수명이 이 만료에 기댄다
  {
    const tk = "dashboard:ord-g";
    const uv = (await import(new URL("../../../plugins/http-bridge/upload-verdicts.ts", import.meta.url).href)) as Any;
    const id = await ready(tk);
    const c0 = calls.length;
    const real = Date.now;
    (up.uploadTestHooks as { now?: () => number }).now = () => real() + uv.STAGING_TTL_MS + 1000; // 정리는 돌리지 않는다(정리가 밀린 상태)
    const late = await fire({ text: "만료된 첨부", threadKey: tk, correlationId: "cH", uploads: [id] });
    (up.uploadTestHooks as { now?: () => number }).now = undefined;
    check("브리지: TTL 이 지난 업로드는 정리 전이라도 확정 거절(409 upload-missing) · 핸들러 0",
      late.status === 409 && late.body.code === "upload-missing" && calls.length === c0, { late, n: calls.length - c0 });
  }
  // 2d. 앞 메시지가 끝내 안 오면 B 는 시한(10초) 뒤 넘어가고, 그 뒤 늦게 온 A 는 409 order-expired(핸들러 0) — 역전 대신 거절
  {
    const tk = "dashboard:ord-d";
    const c0 = calls.length;
    const t0 = Date.now();
    void fire({ text: "B4 글", threadKey: tk, correlationId: "cB4", orderAfter: "cA4-late" });
    for (let k = 0; k < 700 && calls.length < c0 + 1; k++) await tick(20);
    const waited = Date.now() - t0;
    const late = await fire({ text: "A4 늦은 사진", threadKey: tk, correlationId: "cA4-late" });
    await tick(100);
    check("브리지: orderAfter 대상이 안 오면 약 10초 뒤 B 1회 · 늦게 온 그 대상은 409 order-expired · 핸들러에 안 감",
      JSON.stringify(calls.slice(c0)) === JSON.stringify(["B4 글"]) && waited >= 9_500 && late.status === 409 && late.body.code === "order-expired",
      { waited, late, after: calls.slice(c0) });
  }
  // 2c. A 가 확정에 실패(없는 업로드 id → 4xx)해도 B 는 1회 넘어간다(붙들지 않는다)
  {
    const tk = "dashboard:ord-c";
    const c0 = calls.length;
    const a = await fire({ text: "A3 사진", threadKey: tk, correlationId: "cA3", uploads: ["0123456789abcdef0123456789abcdef"] });
    void fire({ text: "B3 글", threadKey: tk, correlationId: "cB3", orderAfter: "cA3" });
    for (let k = 0; k < 50 && calls.length < c0 + 1; k++) await tick(20);
    check("브리지: A 확정 4xx(업로드 없음) 뒤 orderAfter=A 인 B 는 핸들러 1회", a.status >= 400 && a.status < 500 && JSON.stringify(calls.slice(c0)) === JSON.stringify(["B3 글"]), { a, after: calls.slice(c0) });
  }
} catch (e) {
  check("자식 프로브가 예외 없이 끝났다", false, e instanceof Error ? `${e.message}\n${e.stack}` : String(e));
}
hooks.afterMove = undefined;
await bridge.stop().catch(() => {});
done();
