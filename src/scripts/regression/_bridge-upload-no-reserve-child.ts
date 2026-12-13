/**
 * 자식 프로브 — 대시보드 첨부의 **디스크 예비 강제 제거**(2026-12-13 정태님 «그냥 기본 제한만 없애는걸로 하자», 부모 `bridge-upload-no-reserve.ts`).
 *  실제 브리지를 이 프로세스 안에 임시 홈·임시 포트로 띄운다(핸들러는 기록 스텁). 남은 공간은 기존 시험 갈고리 `uploadTestHooks.statfs` 로
 *  «파일은 들어가지만 종전 기준(생성 max(2GiB,5%) · 조각 1GiB) 아래» 로 두고, 실제 쓰기의 공간 부족은 **제품 훅 없이** `node:fs` 의
 *  `createWriteStream` 을 감싸(`syncBuiltinESMExports`) 그 업로드의 쓰기에만 ENOSPC 를 낸다 — 실제 디스크는 채우지 않는다. 파일은 수 MiB 합성.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import { createRequire, syncBuiltinESMExports } from "node:module";
import path from "node:path";
import { assertIsolated } from "./_framework.js";
import { childCollector } from "./_child-checks.js";
import { freePort } from "./_probe-helpers.js";

assertIsolated();
const home = fs.mkdtempSync(path.join(process.env.TIGUCLAW_HOME!, "noreserve-"));
process.env.TIGUCLAW_HOME = home;
const port = await freePort();
process.env.HTTP_BRIDGE_PORT = String(port);
process.env.HTTP_BRIDGE_TOKEN = "regr-noreserve-admin"; // 시험용 합성 토큰(임시 홈·임시 포트 브리지)
const { initStore } = await import("../../store/sessions.js");
initStore();
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;
const up = (await import(new URL("../../../plugins/http-bridge/uploads.ts", import.meta.url).href)) as Any;
const { default: HttpBridge } = (await import(new URL("../../../plugins/http-bridge/index.ts", import.meta.url).href)) as {
  default: new () => { startChannel: (h: unknown) => Promise<void>; stop: () => Promise<void> };
};
const { check, done } = childCollector();
const MiB = 1024 * 1024;
const GiB = 1024 * MiB;
// 남은 공간 64MiB · 볼륨 1TiB — 종전이면 생성 예비 51.2GiB·조각 바닥 1GiB 에 막혔다. 파일 20MiB 는 들어간다.
let statfsCalls = 0;
up.uploadTestHooks.statfs = async () => { statfsCalls += 1; return { free: 64 * MiB, total: 1024 * GiB }; };

type Msg = { text: string; attachments?: Array<{ path: string; size?: number }> };
const got: Msg[] = [];
const bridge = new HttpBridge();
await bridge.startChannel((m: Msg) => { got.push(m); return Promise.resolve(); });
const TOKEN = "regr-noreserve-admin"; // 위 HTTP_BRIDGE_TOKEN 과 같은 합성 값
const auth = { Authorization: `Bearer ${TOKEN}` };
const j = async (method: string, p: string, body?: unknown): Promise<{ status: number; body: Record<string, unknown> }> => {
  const res = await fetch(`http://127.0.0.1:${port}${p}`, { method, headers: { ...auth, "Content-Type": "application/json", Connection: "close" }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
  return { status: res.status, body: (await res.json().catch(() => ({}))) as Record<string, unknown> };
};
const put = async (id: string, offset: number, buf: Buffer): Promise<{ status: number; body: Record<string, unknown> }> => {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/uploads/${id}?offset=${offset}`, { method: "PUT", headers: { ...auth, "Content-Type": "application/octet-stream", Connection: "close" }, body: new Uint8Array(buf) });
    return { status: res.status, body: (await res.json().catch(() => ({}))) as Record<string, unknown> };
  } catch (e) {
    // 연결 단절은 값으로 남긴다(어느 요청인지 보이게) — 단언이 status 로 실패를 드러낸다.
    return { status: -1, body: { err: `${e instanceof Error ? e.message : String(e)} ${String((e as { cause?: { code?: unknown } }).cause?.code ?? "")}`, offset } };
  }
};
const sha = (b: Buffer): string => crypto.createHash("sha256").update(b).digest("hex");
const CH = 8 * MiB;
const sendAll = async (id: string, buf: Buffer): Promise<number[]> => {
  const st: number[] = [];
  for (let off = 0; off < buf.length; off += CH) st.push((await put(id, off, buf.subarray(off, Math.min(off + CH, buf.length)))).status);
  return st;
};

try {
  // ① 들어갈 공간은 있지만 종전 기준 아래 — 생성·조각·확정 성공(저장 파일 = 원본)
  const tk = "dashboard:noreserve";
  const A = crypto.randomBytes(20 * MiB);
  const ca = await j("POST", "/uploads", { threadKey: tk, filename: "a.bin", mimeType: "application/octet-stream", bytes: A.length });
  const aId = ca.body.uploadId as string;
  const statfsAfterCreate = statfsCalls;
  const aPuts = await sendAll(aId, A);
  const statfsAfterChunks = statfsCalls; // 조각은 남은 공간을 재지 않는다(종전 1GiB 바닥 조회 삭제)
  const m1 = await j("POST", "/messages", { text: "예비 아래 첨부", threadKey: tk, correlationId: "nr1", uploads: [aId] });
  const att1 = got.at(-1)?.attachments?.[0];
  const stored1 = att1 ? fs.readFileSync(att1.path) : Buffer.alloc(0);
  // 들어갈 공간이 없으면 생성 거절(507 disk-full) — 이 파일 + 열린 업로드 몫 > 남은 공간
  const tooBig = await j("POST", "/uploads", { threadKey: tk, filename: "big.bin", mimeType: "application/octet-stream", bytes: 65 * MiB });
  check("들어갈 공간은 있고 종전 기준(생성 예비 max(2GiB,5%)·조각 1GiB) 아래 → 생성 200·조각 3회 200·확정 200 · 저장 파일 = 원본 · 남은 공간보다 큰 파일은 생성 507 disk-full · 조각 3회 동안 남은 공간 조회 0회",
    ca.status === 200 && JSON.stringify(aPuts) === "[200,200,200]" && m1.status === 200 && stored1.length === A.length && sha(stored1) === sha(A) &&
      tooBig.status === 507 && tooBig.body.code === "disk-full" && statfsAfterCreate >= 1 && statfsAfterChunks === statfsAfterCreate,
    { create: ca.status, aPuts, m1: m1.status, storedLen: stored1.length, tooBig, statfsAfterCreate, statfsAfterChunks });

  // ② 실제 쓰기 공간 부족(ENOSPC 주입 — 이 업로드의 쓰기에만) → 그 조각 507 disk-full · 받은 앞 조각 보존(서버 size = 파일 길이)
  //    · 다른 정상 업로드는 끝까지 받아 확정 · 주입을 걷으면 같은 업로드도 이어서 끝난다
  const B = crypto.randomBytes(20 * MiB);
  const N = crypto.randomBytes(12 * MiB);
  const cb = await j("POST", "/uploads", { threadKey: tk, filename: "b.bin", mimeType: "application/octet-stream", bytes: B.length });
  const cn = await j("POST", "/uploads", { threadKey: tk, filename: "n.bin", mimeType: "application/octet-stream", bytes: N.length });
  const bId = cb.body.uploadId as string, nId = cn.body.uploadId as string;
  const first = await put(bId, 0, B.subarray(0, CH));
  const cIdRef = { v: "__none__" };
  const req = createRequire(import.meta.url);
  const realFs = req("node:fs") as typeof fs & Record<string, unknown>;
  const orig = realFs.createWriteStream;
  let injected = 0;
  let partPath = "";
  const enospc = (): Error => Object.assign(new Error("ENOSPC: no space left on device, write"), { code: "ENOSPC", errno: -28, syscall: "write" });
  // 대상 업로드의 쓰기: 첫 쓰기는 앞 4KiB 를 **실제로 쓴 뒤** ENOSPC(롤백이 잘라낼 바이트가 생긴다) · 그 뒤 쓰기도 ENOSPC
  realFs.createWriteStream = ((p: fs.PathLike, o?: unknown) => {
    const ws = (orig as Any)(p, o);
    if (String(p).includes(bId) || String(p).includes(cIdRef.v)) {
      if (String(p).includes(bId)) partPath = String(p);
      const write0 = ws._write.bind(ws);
      let wrote = false;
      const fail = (c: Buffer | undefined, e: unknown, cb2: (err: Error) => void): void => {
        injected += 1;
        if (!wrote && c !== undefined) { wrote = true; write0(c.subarray(0, 4096), e, () => cb2(enospc())); return; }
        cb2(enospc());
      };
      ws._write = fail;
      ws._writev = (chunks: Array<{ chunk: Buffer }>, cb2: (err: Error) => void): void => fail(chunks[0]?.chunk, "buffer", cb2);
    }
    return ws;
  }) as typeof fs.createWriteStream;
  syncBuiltinESMExports();
  const second = await put(bId, CH, B.subarray(CH, 2 * CH));
  // 실패 직후 그 업로드의 실제 파일 — 길이 = 앞 조각까지(부분 쓰기 4KiB 를 잘라냈다) · 내용 = 앞 조각 그대로
  const partNow = partPath !== "" ? fs.readFileSync(partPath) : Buffer.alloc(0);
  const partLen = partNow.length;
  const partHeadOk = sha(partNow) === sha(B.subarray(0, CH));
  // 본문을 천천히 보내는 중(아직 다 안 받음)에 첫 쓰기가 실패해도 그 연결로 507 을 받는다(쓰기 실패가 요청 연결을 끊지 않는다)
  const C = crypto.randomBytes(8 * MiB);
  const cc = await j("POST", "/uploads", { threadKey: tk, filename: "c.bin", mimeType: "application/octet-stream", bytes: C.length });
  cIdRef.v = cc.body.uploadId as string;
  let slowStatus = 0; let slowCode = ""; let slowErr = "";
  try {
    let k = 0;
    const stream = new ReadableStream<Uint8Array>({ async pull(ctl) { if (k >= 8) { ctl.close(); return; } await new Promise((r) => setTimeout(r, 60)); ctl.enqueue(new Uint8Array(C.subarray(k * MiB, (k + 1) * MiB))); k += 1; } });
    const r = await fetch(`http://127.0.0.1:${port}/uploads/${cIdRef.v}?offset=0`, { method: "PUT", headers: { ...auth, "Content-Type": "application/octet-stream", "Content-Length": String(C.length), Connection: "close" }, body: stream, duplex: "half" } as RequestInit);
    slowStatus = r.status; slowCode = String(((await r.json().catch(() => ({}))) as { code?: unknown }).code ?? "");
  } catch (e) { slowErr = e instanceof Error ? `${e.message} ${String((e as { cause?: unknown }).cause ?? "")}` : String(e); }
  const nPuts = await sendAll(nId, N); // 다른 정상 업로드(주입 대상 아님)
  const mN = await j("POST", "/messages", { text: "정상 첨부", threadKey: tk, correlationId: "nr2", uploads: [nId] });
  const attN = got.at(-1)?.attachments?.[0];
  const storedN = attN ? fs.readFileSync(attN.path) : Buffer.alloc(0);
  realFs.createWriteStream = orig;
  syncBuiltinESMExports();
  const resume = await put(bId, CH, B.subarray(CH, 2 * CH));
  const rest = await put(bId, 2 * CH, B.subarray(2 * CH));
  const mB = await j("POST", "/messages", { text: "이어서 끝난 첨부", threadKey: tk, correlationId: "nr3", uploads: [bId] });
  const attB = got.at(-1)?.attachments?.[0];
  const storedB = attB ? fs.readFileSync(attB.path) : Buffer.alloc(0);
  check("실제 쓰기 ENOSPC(주입 — 4KiB 실제로 쓴 뒤) → 그 조각 507 disk-full · 실패 직후 파일 = 앞 조각 그대로(부분 쓰기 잘라냄) · 본문을 천천히 보내는 중 실패해도 그 연결로 507 · 앞 조각 보존(재개 지점 8MiB) · 다른 정상 업로드는 끝까지 200·확정·원본 일치 · 주입을 걷으면 같은 업로드가 그 지점부터 이어 끝나 원본 일치",
    first.status === 200 && injected >= 1 && second.status === 507 && second.body.code === "disk-full" && partPath !== "" && partLen === CH && partHeadOk &&
      slowStatus === 507 && slowCode === "disk-full" &&
      JSON.stringify(nPuts) === "[200,200]" && mN.status === 200 && sha(storedN) === sha(N) &&
      resume.status === 200 && resume.body.size === 2 * CH && rest.status === 200 && mB.status === 200 && sha(storedB) === sha(B),
    { first: first.status, injected, second, partLen, partHeadOk, slowStatus, slowCode, slowErr, nPuts, mN: mN.status, resume, rest: rest.status, mB: mB.status, bLen: storedB.length });
  // ③ 롤백(잘라내기)까지 실패하면 이어 쓰게 두지 않는다 — 그 업로드는 깨짐으로 닫혀 다음 요청 404 · 다른 업로드는 그대로
  {
    const D = crypto.randomBytes(12 * MiB);
    const O2 = crypto.randomBytes(1 * MiB);
    const cd = await j("POST", "/uploads", { threadKey: tk, filename: "d.bin", mimeType: "application/octet-stream", bytes: D.length });
    const co = await j("POST", "/uploads", { threadKey: tk, filename: "o.bin", mimeType: "application/octet-stream", bytes: O2.length });
    const dId = cd.body.uploadId as string, oId = co.body.uploadId as string;
    const d1 = await put(dId, 0, D.subarray(0, CH));
    const fsp = (req("node:fs/promises") as { default?: Record<string, unknown> } & Record<string, unknown>);
    const fspObj = (fsp.default ?? fsp) as Record<string, unknown>;
    const realTruncate = fspObj.truncate;
    const realCws = realFs.createWriteStream;
    realFs.createWriteStream = ((p: fs.PathLike, o?: unknown) => {
      const ws = (realCws as Any)(p, o);
      if (String(p).includes(dId)) { const write0 = ws._write.bind(ws); ws._write = (c: Buffer, e: unknown, cb2: (err: Error) => void) => write0(c.subarray(0, 4096), e, () => cb2(enospc())); ws._writev = (cs: Array<{ chunk: Buffer }>, cb2: (err: Error) => void) => write0(cs[0]!.chunk.subarray(0, 4096), "buffer", () => cb2(enospc())); }
      return ws;
    }) as typeof fs.createWriteStream;
    fspObj.truncate = (async (p: string, len?: number) => { if (String(p).includes(dId)) throw Object.assign(new Error("EIO: truncate failed (test)"), { code: "EIO" }); return (realTruncate as (a: string, b?: number) => Promise<void>)(p, len); }) as never;
    syncBuiltinESMExports();
    const d2 = await put(dId, CH, D.subarray(CH));
    realFs.createWriteStream = realCws;
    fspObj.truncate = realTruncate;
    syncBuiltinESMExports();
    const d3 = await put(dId, CH, D.subarray(CH, CH + 1)); // 1바이트 — 없는 업로드의 조기 거절(본문을 안 읽고 닫는 종전 동작)이 큰 본문과 경합하지 않게
    const oPut = await put(oId, 0, O2);
    const mO = await j("POST", "/messages", { text: "다른 업로드", threadKey: tk, correlationId: "nr4", uploads: [oId] });
    const attO = got.at(-1)?.attachments?.[0];
    const storedO = attO ? fs.readFileSync(attO.path) : Buffer.alloc(0);
    check("ENOSPC 뒤 잘라내기까지 실패 → 그 조각은 507 이 아니다(롤백 미확인 — 404 upload-gone) · 그 업로드 다음 요청도 404(깨짐으로 닫힘) · 다른 업로드는 200·확정·원본 일치",
      d1.status === 200 && d2.status === 404 && d2.body.code === "upload-gone" && d3.status === 404 && oPut.status === 200 && mO.status === 200 && sha(storedO) === sha(O2),
      { d1: d1.status, d2, d3: d3.status, oPut: oPut.status, mO: mO.status });
  }
  // ④ ENOSPC 뒤 남은 본문을 기다리는 도중 취소(release)가 오면 그 대기를 깨워 소유권·쓰기 슬롯을 돌려준다
  //    — 클라는 1MiB 만 보내고 멈춘다(본문 완료·서버 시한에 기대지 않는다) · release 가 곧 끝나고 · 그 업로드 다음 요청은 404 · 다른 업로드 동시 PUT 2개 모두 200
  {
    const F = crypto.randomBytes(8 * MiB);
    const cf = await j("POST", "/uploads", { threadKey: tk, filename: "f.bin", mimeType: "application/octet-stream", bytes: F.length });
    const fId = cf.body.uploadId as string;
    const bootId = cf.body.bootId as string;
    const realCws2 = realFs.createWriteStream;
    realFs.createWriteStream = ((p: fs.PathLike, o?: unknown) => {
      const ws = (realCws2 as Any)(p, o);
      if (String(p).includes(fId)) { ws._write = (_c: Buffer, _e: unknown, cb2: (err: Error) => void) => cb2(enospc()); ws._writev = (_cs: unknown, cb2: (err: Error) => void) => cb2(enospc()); }
      return ws;
    }) as typeof fs.createWriteStream;
    syncBuiltinESMExports();
    const stall = new AbortController();
    let sent = false;
    const stalled = fetch(`http://127.0.0.1:${port}/uploads/${fId}?offset=0`, {
      method: "PUT", signal: stall.signal,
      headers: { ...auth, "Content-Type": "application/octet-stream", "Content-Length": String(F.length) },
      body: new ReadableStream<Uint8Array>({ async pull(ctl) { if (!sent) { sent = true; ctl.enqueue(new Uint8Array(F.subarray(0, MiB))); return; } await new Promise(() => {}); } }),
      duplex: "half",
    } as RequestInit).then((r) => r.status, () => -1);
    await new Promise((r) => setTimeout(r, 400)); // 서버가 쓰기 실패 → 롤백 → 남은 본문 대기에 들어갈 시간
    realFs.createWriteStream = realCws2;
    syncBuiltinESMExports();
    const t0 = Date.now();
    const rel = await j("POST", "/uploads/release", { bootId, ids: [fId] });
    const relMs = Date.now() - t0;
    const fNext = await put(fId, 0, F.subarray(0, 1));
    const G = crypto.randomBytes(2 * MiB), H = crypto.randomBytes(2 * MiB);
    const cg = await j("POST", "/uploads", { threadKey: tk, filename: "g.bin", mimeType: "application/octet-stream", bytes: G.length });
    const chh = await j("POST", "/uploads", { threadKey: tk, filename: "h.bin", mimeType: "application/octet-stream", bytes: H.length });
    const [pg, ph] = await Promise.all([put(cg.body.uploadId as string, 0, G), put(chh.body.uploadId as string, 0, H)]);
    stall.abort();
    await stalled;
    check("ENOSPC 뒤 남은 본문 대기 중 release → 곧 끝남(5초 안) · 그 업로드 다음 요청 404 · 다른 업로드 동시 PUT 2개 모두 200(쓰기 슬롯 반환)",
      rel.status === 200 && relMs < 5_000 && fNext.status === 404 && pg.status === 200 && ph.status === 200,
      { rel: rel.status, relMs, fNext: fNext.status, pg: pg.status, ph: ph.status });
  }
} catch (e) {
  check("자식 프로브가 예외 없이 끝났다", false, e instanceof Error ? `${e.message}\n${e.stack}` : String(e));
}
up.uploadTestHooks.statfs = undefined;
await bridge.stop().catch(() => {});
done();
