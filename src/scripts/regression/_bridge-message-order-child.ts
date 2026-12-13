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
// 유한 응답 시한(지원 설정) — 2j 가 «504 로 응답만 끝나도 B 를 놓지 않는다» 를 본다. 다른 갈래는 응답을 기다리지 않는다(void fire).
process.env.HTTP_BRIDGE_HANDLER_TIMEOUT_MS = "1500";
const { initStore } = await import("../../store/sessions.js");
initStore();
// ★plugins/ 를 리터럴 지정자로 import 하지 않는다(rootDir=src 빌드 — `src-stays-inside-src`). 모양만 적는다.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;
const up = (await import(new URL("../../../plugins/http-bridge/uploads.ts", import.meta.url).href)) as Any;
const order = (await import(new URL("../../../plugins/http-bridge/message-order.ts", import.meta.url).href)) as Any;
const { default: HttpBridge } = (await import(new URL("../../../plugins/http-bridge/index.ts", import.meta.url).href)) as {
  default: new () => { startChannel: (h: unknown) => Promise<void>; startObserver: (b: unknown) => Promise<void>; stop: () => Promise<void> };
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
type Msg = { text: string; threadKey: string; correlationId?: string; onPlaced?: () => void };
const calls: string[] = [];
// 기본 스텁 = 넘기자마자 자리 확정(코어의 끼움·줄 세움과 같다) · 턴은 끝나지 않는다(답변 완료를 기다리지 않음을 본다). 갈래별로 바꿔 끼운다.
const stub = (m: Msg): Promise<unknown> => { calls.push(m.text); m.onPlaced?.(); return new Promise(() => {}); };
let impl: (m: Msg) => Promise<unknown> = stub;
const handler = (m: Msg): Promise<unknown> => impl(m);
const bridge = new HttpBridge();
await bridge.startChannel(handler);
// 자리 확정 알림(`channel.message.placed`)을 듣는다 — 화면이 앞 id 를 빼는 유일한 근거다(2026-12-13 GPT R8).
const { getEventBus } = await import("../../core/eventbus.js");
await bridge.startObserver(getEventBus());
const placedEvents: string[] = [];
getEventBus().subscribe((ev) => { if (ev.type === "channel.message.placed") placedEvents.push(String((ev.payload as { correlationId?: unknown }).correlationId)); });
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
  // 2h. 자리 확정 전엔 놓지 않는다 — 핸들러가 A 를 받았어도 자리 신호(onPlaced) 전엔 B 는 핸들러 0 · 신호에 넘어감 · 신호 없이 끝나면 끝날 때 넘어감
  {
    const tk = "dashboard:ord-h";
    const c0 = calls.length;
    let placeA!: () => void;
    let endA!: () => void;
    impl = (m) => {
      calls.push(m.text);
      if (m.text === "A6 사진") { placeA = () => m.onPlaced?.(); return new Promise<void>((r) => { endA = r; }); }
      m.onPlaced?.();
      return new Promise(() => {});
    };
    const id6 = await ready(tk);
    void fire({ text: "A6 사진", threadKey: tk, correlationId: "cA6", uploads: [id6] });
    void fire({ text: "B6 글", threadKey: tk, correlationId: "cB6", orderAfter: "cA6" });
    await tick(200);
    const beforePlace = calls.slice(c0);
    const placedBefore = placedEvents.filter((c) => c === "cA6").length;
    placeA();
    placeA(); // 여러 번 불려도 알림은 한 번
    for (let k = 0; k < 50 && calls.length < c0 + 2; k++) await tick(20);
    const afterPlace = calls.slice(c0);
    const placedAfter = placedEvents.filter((c) => c === "cA6").length;
    // 신호 없이 끝나는 A(명령·훅 차단 등) — 끝날 때 B 가 넘어간다
    const c1 = calls.length;
    let endA7!: () => void;
    impl = (m) => { calls.push(m.text); return m.text === "A7 명령" ? new Promise<void>((r) => { endA7 = r; }) : new Promise(() => {}); };
    void fire({ text: "A7 명령", threadKey: tk + "7", correlationId: "cA7" });
    void fire({ text: "B7 글", threadKey: tk + "7", correlationId: "cB7", orderAfter: "cA7" });
    await tick(200);
    const beforeEnd = calls.slice(c1);
    endA7();
    for (let k = 0; k < 50 && calls.length < c1 + 2; k++) await tick(20);
    endA();
    await tick(50);
    const placedAfterEnd = placedEvents.filter((c) => c === "cA6").length; // 핸들러가 끝나도 다시 안 낸다
    const placedA7 = placedEvents.filter((c) => c === "cA7").length; // 글만 있는 메시지는 화면이 추적하지 않는다 — 알림 없음
    impl = stub;
    check("브리지: A 가 핸들러에 들어가도 자리 확정(onPlaced) 전엔 B 핸들러 0·알림 0 → 신호에 B·그 id 의 `channel.message.placed` 정확히 1회(두 번 불러도·핸들러가 끝나도) · 신호 없이 끝나는 A 는 끝날 때 B(글만 있는 메시지라 알림 없음 — 첨부 메시지만 알린다)",
      JSON.stringify(beforePlace) === JSON.stringify(["A6 사진"]) && JSON.stringify(afterPlace) === JSON.stringify(["A6 사진", "B6 글"]) &&
        JSON.stringify(beforeEnd) === JSON.stringify(["A7 명령"]) && JSON.stringify(calls.slice(c1)) === JSON.stringify(["A7 명령", "B7 글"]) &&
        placedBefore === 0 && placedAfter === 1 && placedAfterEnd === 1 && placedA7 === 0,
      { beforePlace, afterPlace, beforeEnd, after: calls.slice(c1), placedBefore, placedAfter, placedAfterEnd, placedA7 });
  }
  // 2j. 유한 응답 시한(1.5초)에 A 가 504 로 응답만 끝나도(핸들러는 계속 — 아직 자리 미정) B 는 놓이지 않는다 → 자리 확정에 넘어감
  //  2k. 핸들러가 Promise 를 내기 전에 동기로 던지면 A 는 오류 응답 · B 는 1회 넘어간다(무기한 대기 0)
  {
    const tk = "dashboard:ord-j";
    const c0 = calls.length;
    let placeA11!: () => void;
    impl = (m) => {
      calls.push(m.text);
      if (m.text === "A11 사진") { placeA11 = () => m.onPlaced?.(); return new Promise(() => {}); }
      if (m.text === "A12 던짐") throw new Error("sync throw (test)");
      if (m.text === "A14 거절") return new Promise((_r, rej) => setTimeout(() => rej(new Error("async reject (test)")), 100));
      m.onPlaced?.();
      return new Promise(() => {});
    };
    const aRes = fire({ text: "A11 사진", threadKey: tk, correlationId: "cA11" });
    void fire({ text: "B11 글", threadKey: tk, correlationId: "cB11", orderAfter: "cA11" });
    const a = await aRes; // 1.5초 시한 → 504 running
    await tick(150);
    const after504 = calls.slice(c0);
    placeA11();
    for (let k = 0; k < 50 && calls.length < c0 + 2; k++) await tick(20);
    const afterPlace = calls.slice(c0);
    const c1 = calls.length;
    const a12 = fire({ text: "A12 던짐", threadKey: tk + "k", correlationId: "cA12" });
    void fire({ text: "B12 글", threadKey: tk + "k", correlationId: "cB12", orderAfter: "cA12" });
    const a12r = await a12;
    for (let k = 0; k < 50 && calls.length < c1 + 2; k++) await tick(20);
    await tick(100);
    const c2 = calls.length;
    const a14 = fire({ text: "A14 거절", threadKey: tk + "r", correlationId: "cA14" });
    void fire({ text: "B14 글", threadKey: tk + "r", correlationId: "cB14", orderAfter: "cA14" });
    await tick(60);
    const beforeReject = calls.slice(c2);
    const a14r = await a14;
    for (let k = 0; k < 50 && calls.length < c2 + 2; k++) await tick(20);
    impl = stub;
    check("브리지: 응답 시한 504(running) 뒤에도 B 는 A 자리 확정 전 핸들러 0 → 확정에 B · 핸들러 동기 throw 면 A 오류 응답·B 1회 · 자리 신호 없이 비동기 거절이면 거절 전 B 0 → A 오류 응답(accepted)·B 1회",
      a.status === 504 && a.body.running === true && JSON.stringify(after504) === JSON.stringify(["A11 사진"]) && JSON.stringify(afterPlace) === JSON.stringify(["A11 사진", "B11 글"]) &&
        a12r.status >= 500 && JSON.stringify(calls.slice(c1, c1 + 2)) === JSON.stringify(["A12 던짐", "B12 글"]) &&
        JSON.stringify(beforeReject) === JSON.stringify(["A14 거절"]) && a14r.status === 500 && a14r.body.accepted === true && JSON.stringify(calls.slice(c2)) === JSON.stringify(["A14 거절", "B14 글"]),
      { a: a.status, after504, afterPlace, a12: a12r.status, k: calls.slice(c1, c1 + 2), beforeReject, a14: a14r, r: calls.slice(c2) });
  }
  // 2i. ★실제 코어 입구(`admitTurn` + 직렬 줄 `enqueueThreadTurn` + `openTurnSteering`)에 물린 브리지 — 앞 메시지가 곧바로 새 턴이 되고 그 턴이
  //  준비(훅·좌표 해석)하는 사이 화면 시한으로 B 가 먼저 나와도 B 는 A 의 턴에 끼워진다(종전: «앞 턴 뒤에 대기» 로 다음 턴 — 2026-12-13 격리 실측).
  //  대조: 끼워넣기를 받지 않는 턴 뒤에 줄 선 A 면 B 는 곧바로 A 뒤 줄로 간다(받지 않는 턴이 끝나기를 브리지에서 붙들지 않는다 — 큐 취소 대상 그대로).
  {
    const tl = await import("../../core/entry/turn-lifecycle.js");
    const wj = await import("../../core/worker-jobs.js");
    const chans: Any = new Map();
    const routes: string[] = [];
    const runs: string[] = [];
    const ends: Array<() => void> = [];
    const coreWith = (prepMs: number, takes: (m: Msg) => boolean, steeringEnabled = true) => (m: Msg): Promise<unknown> =>
      tl.admitTurn(m as never, {
        steeringEnabled, steerable: tl.isSteerableMessage, channels: chans, // 진입점과 같은 판정 함수
        onSteered: (x: Any) => { routes.push(`steer:${x.text}`); return undefined; },
        onQueued: (x: Any, behind: boolean) => { routes.push(`${behind ? "queued" : "new"}:${x.text}`); },
        onSkipped: () => undefined,
        enqueue: wj.enqueueThreadTurn, queuedBehind: wj.threadHasQueuedTurn,
        queueOpts: { id: m.correlationId }, // 진입점과 같이 상관 id 를 큐 항목 키로(큐 취소 대상)
        run: async (x: Any) => {
          runs.push(x.text);
          await tick(prepMs); // 턴 준비(훅·egress 좌표) — 이 사이엔 끼워넣기 채널이 아직 없다
          if (String(x.text).startsWith("/")) { await new Promise<void>((r) => { ends.push(r); }); return; } // 긴 제어 명령(`/compact` 등) — 채널을 열지 않고 끝까지 간다
          tl.openTurnSteering(x, chans, new AbortController().signal, steeringEnabled && takes(x));
          await new Promise<void>((r) => { ends.push(r); });
        },
      });
    const tk = "dashboard:ord-i";
    const id = await ready(tk);
    const h = held();
    hooks.afterMove = () => h.hit();
    impl = coreWith(150, () => true);
    void fire({ text: "A8 사진", threadKey: tk, correlationId: "cA8", uploads: [id] });
    await h.reached;
    void fire({ text: "B8 글", threadKey: tk, correlationId: "cB8", orderAfter: "cA8" }); // 화면 10초 시한으로 이동 중에 먼저 나온 B
    await tick(100);
    const whileMoving = [...routes];
    hooks.afterMove = undefined;
    h.open();
    for (let k = 0; k < 100 && routes.length < 2; k++) await tick(20);
    const newTurn = [...routes];
    // A 턴이 도는 중에 온 A10 은 그 턴에 끼워지고(핸들러가 곧바로 끝남 → 브리지가 종료로 놓음) B10 도 뒤이어 끼워진다
    void fire({ text: "A10 글", threadKey: tk, correlationId: "cA10" });
    void fire({ text: "B10 글", threadKey: tk, correlationId: "cB10", orderAfter: "cA10" });
    for (let k = 0; k < 100 && routes.length < 4; k++) await tick(20);
    const steeredPair = routes.slice(2);
    // 대조 — 받지 않는 턴 X 가 도는 대화: A9 는 그 뒤 줄 · B9 는 곧바로 A9 뒤 줄(X 가 끝나기 전)
    routes.length = 0;
    const tk2 = "dashboard:ord-i2";
    impl = coreWith(0, (x) => x.text !== "X 받지 않는 턴");
    void fire({ text: "X 받지 않는 턴", threadKey: tk2, correlationId: "cX" });
    for (let k = 0; k < 50 && routes.length < 1; k++) await tick(20);
    await tick(50);
    void fire({ text: "A9 글", threadKey: tk2, correlationId: "cA9" });
    void fire({ text: "B9 글", threadKey: tk2, correlationId: "cB9", orderAfter: "cA9" });
    for (let k = 0; k < 50 && routes.length < 3; k++) await tick(20);
    const behindX = [...routes];
    // 명령 턴 — 첨부 + 긴 제어 명령(끼워넣기 대상 아님)이 새 턴이면 B 는 그 명령이 끝나기 전 곧바로 A 뒤 줄에 서고, 그 사이 큐 취소가 된다(취소된 B 는 끝내 안 돈다)
    routes.length = 0;
    const tk3 = "dashboard:ord-i3";
    const id3 = await ready(tk3);
    impl = tl.placeUnsteerable(coreWith(0, () => true) as never) as never; // 진입점 입구와 같은 조립(`placeUnsteerable(queueHandler)`)
    void fire({ text: "/compact 첨부와 함께", threadKey: tk3, correlationId: "cA13", uploads: [id3] });
    void fire({ text: "B13 글", threadKey: tk3, correlationId: "cB13", orderAfter: "cA13" });
    for (let k = 0; k < 100 && routes.length < 2; k++) await tick(20);
    const cmdTurn = [...routes];
    const cancel = await j("POST", "/cancel-queued", { threadKey: tk3, correlationId: "cB13" });
    // 끼워넣기 전역 꺼짐 — 빈 대화의 일반 A(준비 300ms) 뒤 B 는 준비가 끝나기 전 곧바로 줄에 서고 취소된다(취소된 B 는 끝내 안 돈다)
    const routesBeforeOff = routes.length;
    impl = tl.placeUnsteerable(coreWith(300, () => true, false) as never) as never;
    void fire({ text: "A15 글", threadKey: "dashboard:ord-i4", correlationId: "cA15" });
    void fire({ text: "B15 글", threadKey: "dashboard:ord-i4", correlationId: "cB15", orderAfter: "cA15" });
    for (let k = 0; k < 10 && routes.length < routesBeforeOff + 2; k++) await tick(20); // 200ms 안(준비 300ms 전)
    const offRoutes = routes.slice(routesBeforeOff);
    const cancelOff = await j("POST", "/cancel-queued", { threadKey: "dashboard:ord-i4", correlationId: "cB15" });
    // 큐 밖 비동기 명령(`/mcp_login` 등 — 줄을 타지 않고 결과를 기다린다): B 는 그 명령이 끝나기 전에 핸들러에 닿는다
    let endOob!: () => void;
    const oobSeen: string[] = [];
    impl = tl.placeUnsteerable(((m: Msg) => { oobSeen.push(m.text); return m.text.startsWith("/mcp_login") ? new Promise<void>((r) => { endOob = r; }) : new Promise(() => {}); }) as never) as never;
    void fire({ text: "/mcp_login github 첨부", threadKey: "dashboard:ord-i5", correlationId: "cA16" });
    void fire({ text: "B16 글", threadKey: "dashboard:ord-i5", correlationId: "cB16", orderAfter: "cA16" });
    for (let k = 0; k < 25 && oobSeen.length < 2; k++) await tick(20);
    const oob = [...oobSeen];
    endOob?.();
    // 합성(비슬래시 — 끼워넣기 잔여 재주입 사본 등): 입구에서 곧바로 확정 · 사본이 같은 콜백을 다시 불러도 뒤 메시지는 한 번만 풀린다
    const mo2 = order.createMessageOrder({ arrivalWaitMs: 50, keepMs: 1000, max: 10, skipKeepMs: 1000 });
    const settleSyn = mo2.arrive("s", "SYN")!;
    let synReleased = 0;
    void mo2.after("s", "SYN").then(() => { synReleased += 1; });
    let innerDone!: () => void;
    let placedBeforeInner = false;
    const synMsg = { text: "재주입 원문(슬래시 아님)", threadKey: "s", synthetic: true, onPlaced: settleSyn } as Any;
    void (tl.placeUnsteerable(((_m: Any) => new Promise<void>((r) => { innerDone = r; })) as never) as Any)(synMsg);
    await tick(20);
    placedBeforeInner = synReleased === 1;
    void (tl.placeUnsteerable(((_m: Any) => Promise.resolve()) as never) as Any)({ ...synMsg }); // 재주입 사본(같은 콜백)
    innerDone();
    await tick(20);
    const synOnce = synReleased === 1;
    for (const e of ends.splice(0)) e(); // 명령(과 위 갈래들) 끝
    await tick(500);
    impl = stub;
    for (const e of ends) e();
    check("브리지+코어 입구: 이동 중 B 는 핸들러 0 → A 새 턴이 준비(150ms)를 마치고 채널을 연 뒤 B 는 그 턴에 끼움(steer) · 그 턴 중 A10(끼움)·B10 도 차례로 끼움 · 받지 않는 턴 뒤 줄 선 A 면 B 는 X 가 끝나기 전 곧바로 A 뒤 줄(queued) · 첨부+긴 제어 명령(새 턴)이면 B 는 명령 중 곧바로 줄에 서고 큐 취소 성공 → 명령 끝나도 B 실행 0 · 끼워넣기 전역 꺼짐이면 A 준비 중 B 줄·취소 · 큐 밖 비동기 명령 중에도 B 는 핸들러에 · 합성(비슬래시)은 내부 처리 끝나기 전 확정·사본 재호출에도 뒤 메시지 1회",
      JSON.stringify(whileMoving) === JSON.stringify([]) && JSON.stringify(newTurn) === JSON.stringify(["new:A8 사진", "steer:B8 글"]) && JSON.stringify(steeredPair) === JSON.stringify(["steer:A10 글", "steer:B10 글"]) &&
        JSON.stringify(behindX) === JSON.stringify(["new:X 받지 않는 턴", "queued:A9 글", "queued:B9 글"]) &&
        JSON.stringify(cmdTurn) === JSON.stringify(["new:/compact 첨부와 함께", "queued:B13 글"]) && JSON.stringify(cancel.body.result).includes("cancel") && !runs.includes("B13 글") &&
        JSON.stringify(offRoutes) === JSON.stringify(["new:A15 글", "queued:B15 글"]) && JSON.stringify(cancelOff.body.result).includes("cancel") && !runs.includes("B15 글") &&
        JSON.stringify(oob) === JSON.stringify(["/mcp_login github 첨부", "B16 글"]) && placedBeforeInner && synOnce,
      { whileMoving, newTurn, steeredPair, behindX, cmdTurn, cancel: cancel.body, offRoutes, cancelOff: cancelOff.body, oob, placedBeforeInner, synOnce, runs });
  }
  // 2l. 화면이 «다른 브리지 수명» 이라고 표시한 앞 메시지(`orderAfterBoots`)는 도착을 기다리지 않는다(재시작 뒤 첫 메시지 10초 없음).
  //  ★표시만 믿지 않는다: 이미 도착해 첨부를 옮기는 중인 A 는 표시가 틀려도 기다린다(순서 A→B) · 도착하지 않은 것을 건너뛰면 그 결정이 남아
  //   **유효한 현재 수명 첨부를 가진** 그 앞 메시지가 늦게 와도 409 order-expired(핸들러 0) · 표시가 없거나 같은 수명이면 종전대로 도착을 기다린다.
  {
    const tk = "dashboard:ord-l";
    const live = (await j("POST", "/uploads", { threadKey: tk, filename: "x.txt", mimeType: "text/plain", bytes: 1 })).body.bootId as string;
    const wrong = "0".repeat(32);
    // (a) 이미 도착한 A(이동 붙잡힘) + 틀린 수명 표시 → B 는 기다림
    const idA = await ready(tk);
    const h = held();
    hooks.afterMove = () => h.hit();
    const c0 = calls.length;
    void fire({ text: "A17 사진", threadKey: tk, correlationId: "cA17", uploads: [idA] });
    await h.reached;
    void fire({ text: "B17 글", threadKey: tk, correlationId: "cB17", orderAfter: ["cA17"], orderAfterBoots: { cA17: wrong }, orderAfterArrived: ["cA17"] });
    await tick(200);
    const whileMoving = calls.slice(c0);
    hooks.afterMove = undefined;
    h.open();
    for (let k = 0; k < 50 && calls.length < c0 + 2; k++) await tick(20);
    const arrivedOrder = calls.slice(c0);
    // (b) 도착 안 한 앞 메시지 + 다른 수명 표시 → B 곧바로 · 그 앞 메시지가 유효한 현재 수명 첨부로 늦게 와도 409 order-expired
    const c1 = calls.length;
    const t0 = Date.now();
    void fire({ text: "B18 글", threadKey: tk + "b", correlationId: "cB18", orderAfter: ["cOld18"], orderAfterBoots: { cOld18: wrong } });
    for (let k = 0; k < 50 && calls.length < c1 + 1; k++) await tick(20);
    const staleWait = Date.now() - t0;
    const idLate = await ready(tk + "b");
    const lateOld = await fire({ text: "Old18 사진", threadKey: tk + "b", correlationId: "cOld18", uploads: [idLate] });
    await tick(100);
    const staleCalls = calls.slice(c1);
    // (d) «도착 확인» 표시인데 기록이 없다(이미 끝나 정리됨) → 도착을 새로 기다리지 않는다 · 그 id 가 다시 와도 409 order-expired
    const c3 = calls.length;
    const t3 = Date.now();
    void fire({ text: "B20 글", threadKey: tk + "d", correlationId: "cB20", orderAfter: ["cGone20"], orderAfterArrived: ["cGone20"] });
    for (let k = 0; k < 50 && calls.length < c3 + 1; k++) await tick(20);
    const goneWait = Date.now() - t3;
    const goneAgain = await fire({ text: "Gone20 다시", threadKey: tk + "d", correlationId: "cGone20" });
    await tick(50);
    const goneCalls = calls.slice(c3);
    // (c) 같은 수명 표시 → 도착을 기다린다(400ms 동안 0)
    const c2 = calls.length;
    void fire({ text: "B19 글", threadKey: tk + "c", correlationId: "cB19", orderAfter: ["cLive19"], orderAfterBoots: { cLive19: live } });
    await tick(400);
    const liveHeld = calls.slice(c2);
    check("브리지: 이미 도착한 A 는 수명·도착 표시가 있어도 이동 중 B 0 → A, B 순서 · 도착 안 한 다른 수명 앞 메시지는 B 곧바로(1초 안) · 그 앞 메시지가 유효한 첨부로 늦게 와도 409 order-expired·핸들러 0 · 같은 수명이면 도착을 기다림 · «도착 확인» 표시인데 기록 없음(정리됨)이면 B 곧바로·그 id 재도착은 409",
      typeof live === "string" && live.length === 32 && JSON.stringify(whileMoving) === JSON.stringify([]) && JSON.stringify(arrivedOrder) === JSON.stringify(["A17 사진", "B17 글"]) &&
        staleWait < 1_000 && lateOld.status === 409 && lateOld.body.code === "order-expired" && JSON.stringify(staleCalls) === JSON.stringify(["B18 글"]) &&
        JSON.stringify(liveHeld) === JSON.stringify([]) && goneWait < 1_000 && goneAgain.status === 409 && JSON.stringify(goneCalls) === JSON.stringify(["B20 글"]),
      { live, whileMoving, arrivedOrder, staleWait, lateOld, staleCalls, liveHeld, goneWait, goneAgain, goneCalls });
  }
  // 2m. 자리 확정 알림은 영속하지 않는다(실시간 순서 신호 — 감사 가치 0) · 대조 이벤트는 같은 버스로 영속된다(실제 영속 구독)
  {
    const ep = await import("../../core/event-persist.js");
    const ev = await import("../../store/events.js");
    ep.startEventPersistence(getEventBus());
    getEventBus().publish({ type: "channel.message.placed", ts: Date.now(), payload: { channel: "http-bridge", threadKey: "dashboard:ord-m", correlationId: "cM" } });
    getEventBus().publish({ type: "regr.persist-probe", ts: Date.now(), payload: { threadKey: "dashboard:ord-m" } });
    await tick(100);
    const placedRows = ev.listEvents({ types: ["channel.message.placed"] }).length;
    const probeRows = ev.listEvents({ types: ["regr.persist-probe"] }).length;
    check("영속: `channel.message.placed` 는 저장 0 · 같은 버스의 대조 이벤트는 저장 1", placedRows === 0 && probeRows === 1, { placedRows, probeRows });
  }
} catch (e) {
  check("자식 프로브가 예외 없이 끝났다", false, e instanceof Error ? `${e.message}\n${e.stack}` : String(e));
}
hooks.afterMove = undefined;
await bridge.stop().catch(() => {});
done();
