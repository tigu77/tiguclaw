/**
 * 자식 프로브 — 브리지를 **이 프로세스 안에** 임시 홈·임시 포트로 띄우고, 핸들러는 계수 스텁이다.
 * 조각 업로드의 확정·넘김·release·겹친 쓰기·재시작·볼륨·수명을 실제 HTTP 로 두드린다(부모 `bridge-upload-flow.ts`).
 * 파일은 수 KiB 합성 데이터뿐 — 큰 경계는 순수 판정 검사(`bridge-upload-verdicts`)가 숫자로 본다.
 */
import { spawn, type ChildProcess } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { assertIsolated } from "./_framework.js";
import { childCollector } from "./_child-checks.js";
import { freePort } from "./_probe-helpers.js";

assertIsolated();
const home = fs.mkdtempSync(path.join(process.env.TIGUCLAW_HOME!, "upl-"));
process.env.TIGUCLAW_HOME = home;
const port = await freePort();
process.env.HTTP_BRIDGE_PORT = String(port);
process.env.HTTP_BRIDGE_TOKEN = "regr-upload-admin";
const { initStore } = await import("../../store/sessions.js");
initStore();
const { issuePromptId, claimPromptAnswer } = await import("../../core/prompt-answer-claims.js");
const { formatAttachments } = await import("../../core/prompt-assembly.js");
const { STEERED_TURN_RESULT, CANCELLED_TURN_RESULT } = await import("../../core/worker-jobs.js");
// ★plugins/ 를 리터럴 지정자로 import 하지 않는다 — 타입 자리라도(rootDir=src 빌드가 죽는다 — `src-stays-inside-src`). 그래서 모듈 타입은 느슨하게 둔다.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Up = any;
const up = (await import(new URL("../../../plugins/http-bridge/uploads.ts", import.meta.url).href)) as Up;
const att = (await import(new URL("../../../plugins/http-bridge/attachments.ts", import.meta.url).href)) as Up;
const { default: HttpBridge } = (await import(new URL("../../../plugins/http-bridge/index.ts", import.meta.url).href)) as {
  default: new () => { startChannel: (h: unknown) => Promise<void>; startObserver: (b: unknown) => Promise<void>; start: (a: unknown) => Promise<void>; stop: () => Promise<void> };
};
// 모듈 타입을 리터럴로 못 받으니(위) 이 검사가 쓰는 갈고리·상태 모양만 적어 둔다 — `plugins/http-bridge/uploads.ts` 의 `uploadTestHooks`·`uploadsStateForTest`.
const hooks: {
  now?: () => number;
  rename?: (from: string, to: string) => Promise<void>;
  statfs?: (p: string) => Promise<{ free: number; total: number }>;
  kill?: (pid: number, signal: 0) => unknown;
  rm?: (p: string, opts: { recursive?: boolean; force?: boolean }) => Promise<void>;
  afterMove?: (index: number) => Promise<void>;
  beforeProbe?: () => Promise<void>;
  beforeRollback?: () => Promise<void>;
} = up.uploadTestHooks;
const upState = (): { liveTimers: number; retired: Array<{ name: string; ops: number }> } => up.uploadsStateForTest();
const { check, done } = childCollector();
const TOKEN = "regr-upload-admin";
const root = path.join(home, "data", "upload-staging");
const attachDir = path.join(home, "data", "attachments");

// ── 핸들러 스텁 ─────────────────────────────────────────────────────────────
type Msg = { text: string; threadKey: string; attachments?: Array<{ kind: string; mimeType: string; path: string; filename: string; bytes: number }>; reply: (s: string) => Promise<void>; correlationId?: string };
const calls: Msg[] = [];
let behave: (m: Msg) => Promise<unknown> = async () => undefined;
/** 핸들러가 불린 그 순간의 업로드 상태 — 넘김(묘비)과 호출이 같은 동기 구간인지 본다. */
let watchIds: string[] = [];
let statesAtCall: unknown[] = [];
const handler = (m: Msg): Promise<unknown> => { calls.push(m); statesAtCall = watchIds.map((id) => inst().view(id)?.state); return behave(m); };

let bridge = new HttpBridge();
await bridge.startChannel(handler);
const inst = (): InstanceType<Up["UploadInstance"]> => (bridge as unknown as { uploads: InstanceType<Up["UploadInstance"]> }).uploads;

// ── HTTP 도우미 ─────────────────────────────────────────────────────────────
const auth = { Authorization: `Bearer ${TOKEN}` };
/**
 * 이 자식은 같은 포트에서 브리지를 여러 번 stop·재기동한다. stop 은 열린 연결을 전부 닫는데, fetch 연결 풀에 남은 옛 소켓을
 * 재기동 직후 첫 요청이 집으면 끊긴다(macOS 재현 `ECONNRESET` · CI 48924814707 Linux `other side closed` 도 같은 자리).
 * `Connection: close` 는 이미 풀에 있는 소켓을 피하지는 않고, 그 요청에 쓴 소켓을 다시 쓰지 않게 한다 — 그래서 **모든** 요청에 붙여
 * 이 자식이 재사용 가능한 소켓을 남기지 않는다. 다시 보내지 않는다 — 연결 오류는 그대로 실패다.
 */
const fetch = (u: string, init: RequestInit = {}): Promise<Response> =>
  globalThis.fetch(u, { ...init, headers: { ...(init.headers as Record<string, string> | undefined), Connection: "close" } });
const j = async (method: string, p: string, body?: unknown, signal?: AbortSignal): Promise<{ status: number; body: Record<string, unknown> }> => {
  const res = await fetch(`http://127.0.0.1:${port}${p}`, {
    method,
    headers: { ...auth, "Content-Type": "application/json" },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    ...(signal !== undefined ? { signal } : {}),
  });
  return { status: res.status, body: (await res.json().catch(() => ({}))) as Record<string, unknown> };
};
const put = async (id: string, offset: number, buf: Buffer): Promise<{ status: number; body: Record<string, unknown> }> => {
  const res = await fetch(`http://127.0.0.1:${port}/uploads/${id}?offset=${offset}`, { method: "PUT", headers: { ...auth, "Content-Type": "application/octet-stream" }, body: new Uint8Array(buf) });
  return { status: res.status, body: (await res.json().catch(() => ({}))) as Record<string, unknown> };
};
const create = async (tk: string, filename: string, bytes: number, mimeType = "text/plain") =>
  j("POST", "/uploads", { threadKey: tk, filename, mimeType, bytes });
const rand = (n: number): Buffer => crypto.randomBytes(n);
const sha = (b: Buffer): string => crypto.createHash("sha256").update(b).digest("hex");
/** 다 올린 업로드 하나 — id 와 내용. */
const ready = async (tk: string, name: string, n = 3000, mime = "text/plain"): Promise<{ id: string; buf: Buffer }> => {
  const buf = rand(n);
  const c = await create(tk, name, n, mime);
  const id = c.body.uploadId as string;
  const p = await put(id, 0, buf);
  if (p.status !== 200) throw new Error(`put ${p.status} ${JSON.stringify(p.body)}`);
  return { id, buf };
};
const release = (ids: string[], bootId = inst().bootId) => j("POST", "/uploads/release", { bootId, ids });
const messages = (body: Record<string, unknown>, signal?: AbortSignal) => j("POST", "/messages", body, signal);
const part = (id: string, i = inst()): string => path.join(root, i.dirName, `${id}.part`);
const exists = (p: string): boolean => fs.existsSync(p);
const listAttach = (): string[] => {
  const out: string[] = [];
  const walk = (d: string): void => { if (!exists(d)) return; for (const n of fs.readdirSync(d)) { const p = path.join(d, n); if (fs.statSync(p).isDirectory()) walk(p); else if (!n.startsWith(".upload-probe-")) out.push(p); } };
  walk(attachDir);
  return out.sort();
};
const tick = (ms = 20): Promise<void> => new Promise((r) => setTimeout(r, ms));
const held = (): { wait: Promise<void>; reached: Promise<void>; open: () => void; hit: () => Promise<void> } => {
  let open!: () => void; let reach!: () => void;
  const wait = new Promise<void>((r) => { open = r; });
  const reached = new Promise<void>((r) => { reach = r; });
  return { wait, reached, open, hit: () => { reach(); return wait; } };
};
const waitFor = async (pred: () => boolean, ms = 5000): Promise<boolean> => {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (pred()) return true; await tick(10); }
  return pred();
};
let clock = Date.now();
hooks.now = () => clock;
const DAY = 24 * 60 * 60 * 1000;

try {
  // ═══ 1. 정상 확정 · 순서 · 모양 ═══════════════════════════════════════════
  {
    const c0 = calls.length;
    const a = await ready("dashboard:t1", "a.txt", 3000);
    const b = await ready("dashboard:t1", "그림.png", 5000, "image/png");
    watchIds = [b.id, a.id];
    const r = await messages({ text: "hi", threadKey: "dashboard:t1", uploads: [b.id, a.id] });
    watchIds = [];
    check("정상: 핸들러가 불린 순간 이미 consumed 묘비(넘김과 호출이 같은 동기 구간)", JSON.stringify(statesAtCall) === JSON.stringify(["consumed", "consumed"]), statesAtCall);
    const m = calls[c0];
    check("정상: 200 · 핸들러 1회", r.status === 200 && calls.length === c0 + 1 && r.body.accepted === undefined, { r, n: calls.length - c0 });
    check("정상: 첨부 순서 = uploads 순서 · 이름·kind·bytes", JSON.stringify(m?.attachments?.map((x) => [x.filename, x.kind, x.bytes])) === JSON.stringify([["그림.png", "image", 5000], ["a.txt", "document", 3000]]), m?.attachments);
    const files = m?.attachments ?? [];
    check("정상: 저장 파일 내용 == 올린 내용 · 첨부 폴더 안 · 해시 이름", files.length === 2 && sha(fs.readFileSync(files[0]!.path)) === sha(b.buf) && sha(fs.readFileSync(files[1]!.path)) === sha(a.buf) && files.every((f) => f.path.startsWith(path.join(attachDir, "http-bridge") + path.sep) && /^[0-9a-f]{16}\.(png|txt)$/.test(path.basename(f.path))), files.map((f) => f.path));
    check("정상: 열린 업로드 0 · 스테이징 원본 없음", inst().open.size === 0 && !exists(part(a.id)) && !exists(part(b.id)), inst().open.size);
    const rel = await release([a.id, b.id]);
    check("정상: release → consumed 둘 · boot same", rel.status === 200 && rel.body.boot === "same" && JSON.stringify(rel.body.results) === JSON.stringify({ [a.id]: "consumed", [b.id]: "consumed" }), rel.body);
    // 같은 Attachment 모양 — inline(base64) 경로와 키가 같고 formatAttachments 출력이 경로 외에 같다.
    const c1 = calls.length;
    await messages({ text: "inline", threadKey: "dashboard:t1", attachments: [{ filename: "a.txt", mimeType: "text/plain", dataBase64: a.buf.toString("base64") }] });
    const inline = calls[c1]?.attachments?.[0];
    const staged = files[1]!;
    const norm = (x: typeof staged): string => formatAttachments([{ ...x, path: "/P" } as never]);
    check("호환: 업로드 확정 첨부의 키·formatAttachments 출력 == inline 경로(같은 입력)", inline !== undefined && JSON.stringify(Object.keys(inline).sort()) === JSON.stringify(Object.keys(staged).sort()) && norm(inline as typeof staged) === norm(staged) && path.extname(inline.path) === path.extname(staged.path), { inline, staged });
  }

  // ═══ 2. 같은 업로드 동시 2요청 ══════════════════════════════════════════
  {
    const c0 = calls.length;
    const u = await ready("dashboard:t1", "c.txt");
    const [r1, r2] = await Promise.all([messages({ text: "x", threadKey: "dashboard:t1", uploads: [u.id] }), messages({ text: "x", threadKey: "dashboard:t1", uploads: [u.id] })]);
    const st = [r1.status, r2.status].sort();
    const loser = r1.status === 200 ? r2 : r1;
    check("동시 2요청: 핸들러 1 · 하나는 409 upload-busy|missing(accepted 없음)", calls.length === c0 + 1 && st[0] === 200 && st[1] === 409 && ["upload-busy", "upload-missing"].includes(String(loser.body.code)) && loser.body.accepted === undefined, { r1, r2 });
  }

  // ═══ 3. 같은 cid·다른 업로드 / 다른 방·같은 cid ═════════════════════════
  {
    const c0 = calls.length;
    const u1 = await ready("dashboard:t1", "d1.txt");
    const u2 = await ready("dashboard:t1", "d2.txt");
    const u3 = await ready("dashboard:t2", "d3.txt");
    const r = await Promise.all([
      messages({ text: "", threadKey: "dashboard:t1", correlationId: "cid-1", uploads: [u1.id] }),
      messages({ text: "", threadKey: "dashboard:t1", correlationId: "cid-1", uploads: [u2.id] }),
      messages({ text: "", threadKey: "dashboard:t2", correlationId: "cid-1", uploads: [u3.id] }),
    ]);
    check("같은 cid 다른 업로드·다른 방 같은 cid: 각각 독립(핸들러 3 · 전부 200 · 글 없이 첨부만 허용)", r.every((x) => x.status === 200) && calls.length === c0 + 3, r.map((x) => x.status));
  }

  // ═══ 4. 다른 방의 업로드는 못 끌어온다 ══════════════════════════════════
  {
    const c0 = calls.length;
    const u = await ready("dashboard:t1", "e.txt");
    const r = await messages({ text: "steal", threadKey: "dashboard:t2", uploads: [u.id] });
    check("다른 방: 409 upload-missing · 핸들러 0 · 업로드 ready 유지", r.status === 409 && r.body.code === "upload-missing" && calls.length === c0 && inst().view(u.id)?.state === "ready" && exists(part(u.id)), { r, v: inst().view(u.id) });
  }

  // ═══ 5. 모양 거절 — 부작용 0 ════════════════════════════════════════════
  {
    const c0 = calls.length;
    const before = listAttach().length;
    const u = await ready("dashboard:t1", "f.txt");
    const mixed = await messages({ text: "m", threadKey: "dashboard:t1", uploads: [u.id], attachments: [{ filename: "z.txt", dataBase64: "QUFB" }] });
    const dup = await messages({ text: "m", threadKey: "dashboard:t1", uploads: [u.id, u.id] });
    const many = await messages({ text: "m", threadKey: "dashboard:t1", uploads: Array.from({ length: 11 }, (_, i) => `id${i}`) });
    check("모양: 혼용·중복·11개 → 400 · 핸들러 0 · inline 첨부 저장 0 · 업로드 ready", mixed.status === 400 && mixed.body.code === "mixed-attachments" && dup.status === 400 && many.status === 400 && calls.length === c0 && listAttach().length === before && inst().view(u.id)?.state === "ready", { mixed, dup: dup.body, many: many.body });
    await release([u.id]);
  }

  // ═══ 6. 두 번째 파일 이동 실패(주입) ═══════════════════════════════════
  {
    const c0 = calls.length;
    const a = await ready("dashboard:t1", "g1.txt");
    const b = await ready("dashboard:t1", "g2.txt");
    const before = listAttach();
    let n = 0;
    hooks.rename = async (from, to) => {
      if (from.endsWith(".part") && to.startsWith(attachDir) && ++n === 2) throw Object.assign(new Error("injected"), { code: "EIO" });
      await fs.promises.rename(from, to);
    };
    const r = await messages({ text: "g", threadKey: "dashboard:t1", uploads: [a.id, b.id] });
    hooks.rename = undefined;
    check("이동 실패: 500 고정 문구 · accepted 없음 · 핸들러 0", r.status === 500 && r.body.error === "internal error" && r.body.accepted === undefined && calls.length === c0, r);
    check("이동 실패: 두 원본 원위치·길이·해시 보존 · 첨부 폴더에 목적 파일 없음 · 둘 다 ready", sha(fs.readFileSync(part(a.id))) === sha(a.buf) && sha(fs.readFileSync(part(b.id))) === sha(b.buf) && JSON.stringify(listAttach()) === JSON.stringify(before) && inst().view(a.id)?.state === "ready" && inst().view(b.id)?.state === "ready", { a: inst().view(a.id), b: inst().view(b.id) });
    const rel = await release([a.id, b.id]);
    check("이동 실패: release → released 둘", JSON.stringify(rel.body.results) === JSON.stringify({ [a.id]: "released", [b.id]: "released" }), rel.body);
  }

  // ═══ 7. 되돌림 rename 실패 → broken · 수용량 제외 · 24h 뒤 정리 ═════════
  {
    const c0 = calls.length;
    const a = await ready("dashboard:t1", "h1.txt");
    const b = await ready("dashboard:t1", "h2.txt");
    let n = 0;
    hooks.rename = async (from, to) => {
      if (from.endsWith(".part") && to.startsWith(attachDir) && ++n === 2) throw Object.assign(new Error("injected"), { code: "EIO" });
      if (from.startsWith(attachDir) && to.endsWith(".part")) throw Object.assign(new Error("injected back"), { code: "EIO" });
      await fs.promises.rename(from, to);
    };
    const r = await messages({ text: "h", threadKey: "dashboard:t1", uploads: [a.id, b.id] });
    hooks.rename = undefined;
    const openBefore = inst().open.size;
    check("되돌림 실패: 500 · 핸들러 0 · 첫 항목 broken(원본 없음) · 둘째 ready(원본 있음) · broken 은 열린 수에서 빠짐", r.status === 500 && calls.length === c0 && inst().view(a.id)?.state === "broken" && inst().view(b.id)?.state === "ready" && !inst().open.has(a.id), { r: r.status, a: inst().view(a.id), b: inst().view(b.id), openBefore });
    const rel = await release([a.id, b.id]);
    check("되돌림 실패: release → {broken, released}", JSON.stringify(rel.body.results) === JSON.stringify({ [a.id]: "broken", [b.id]: "released" }), rel.body);
    clock += DAY + 1;
    await inst().sweep();
    const rel2 = await release([a.id]);
    check("되돌림 실패: 24시간 뒤 묘비 정리 → unknown", rel2.body.results !== undefined && (rel2.body.results as Record<string, string>)[a.id] === "unknown", rel2.body);
  }

  // ═══ 8. release 가 먼저 — 그 뒤 도착한 /messages 는 못 넘어간다 · 다시 release 도 released ═══
  {
    const c0 = calls.length;
    const u = await ready("dashboard:t1", "i.txt");
    const r1 = await release([u.id]);
    const m = await messages({ text: "late", threadKey: "dashboard:t1", uploads: [u.id] });
    const r2 = await release([u.id]);
    check("release 먼저: released → 늦은 /messages 409 upload-missing · 핸들러 0", (r1.body.results as Record<string, string>)[u.id] === "released" && m.status === 409 && m.body.code === "upload-missing" && calls.length === c0, { r1: r1.body, m });
    check("release 응답 유실 뒤 다시 release: 여전히 released(부재를 성공으로 읽지 않는다)", (r2.body.results as Record<string, string>)[u.id] === "released" && !exists(part(u.id)), r2.body);
    const r3 = await release(["0".repeat(32)]);
    check("release: 처음 보는 id → unknown", (r3.body.results as Record<string, string>)["0".repeat(32)] === "unknown", r3.body);
  }

  // ═══ 9. TTL 정리 뒤 release → unknown ═════════════════════════════════
  {
    const c = await create("dashboard:t1", "j.txt", 100);
    const id = c.body.uploadId as string;
    await put(id, 0, rand(40));
    clock += DAY + 1;
    await inst().sweep();
    const rel = await release([id]);
    check("TTL: 정리 뒤 파일 없음 · release unknown(묘비 없음 = 확인 못 함)", !exists(part(id)) && (rel.body.results as Record<string, string>)[id] === "unknown", rel.body);
  }

  // ═══ 10. 마지막 조각 응답 유실 → 재전송 · release 뒤 재전송 ═════════════
  {
    const u = await ready("dashboard:t1", "k.txt", 2000);
    const again = await put(u.id, 0, u.buf);
    check("ready 에 마지막 조각 재전송 → 409 {size: bytes} · 파일 불변", again.status === 409 && again.body.size === 2000 && sha(fs.readFileSync(part(u.id))) === sha(u.buf), again);
    const mid = await put(u.id, 1000, u.buf.subarray(1000));
    check("ready 에 다른 오프셋 → 409 {size: bytes}", mid.status === 409 && mid.body.size === 2000, mid);
    await release([u.id]);
    const late = await put(u.id, 0, u.buf);
    const r2 = await release([u.id]);
    check("release 뒤 늦은 PUT → 404 upload-gone · 파일 없음 · 묘비 불변(released)", late.status === 404 && late.body.code === "upload-gone" && !exists(part(u.id)) && (r2.body.results as Record<string, string>)[u.id] === "released", { late, r2: r2.body });
  }

  // ═══ 11. 첫 이동 ENOENT → broken ═══════════════════════════════════════
  {
    const c0 = calls.length;
    const a = await ready("dashboard:t1", "l1.txt");
    const b = await ready("dashboard:t1", "l2.txt");
    fs.rmSync(part(a.id));
    const r = await messages({ text: "l", threadKey: "dashboard:t1", uploads: [a.id, b.id] });
    const rel = await release([a.id, b.id]);
    check("첫 이동 ENOENT: 500 · 핸들러 0 · 그 항목 broken · 다른 항목 ready → release {broken, released}", r.status === 500 && calls.length === c0 && JSON.stringify(rel.body.results) === JSON.stringify({ [a.id]: "broken", [b.id]: "released" }), { r: r.status, rel: rel.body });
  }

  // ═══ 12. 빈 조각 · 형식 ════════════════════════════════════════════════
  {
    const c = await create("dashboard:t1", "m.txt", 100);
    const id = c.body.uploadId as string;
    await put(id, 0, rand(10));
    const t0 = inst().open.get(id)?.touchedAt;
    clock += 1000;
    const empty = await put(id, 10, Buffer.alloc(0));
    check("빈 조각: 400 empty-chunk · touchedAt·파일 불변", empty.status === 400 && empty.body.code === "empty-chunk" && inst().open.get(id)?.touchedAt === t0 && fs.statSync(part(id)).size === 10, { empty, t0, t1: inst().open.get(id)?.touchedAt });
    const off = await put(id, 5, rand(5));
    const over = await put(id, 10, rand(91));
    check("조각: 오프셋 불일치 409 {size} · 선언 초과 413 · 파일 길이 == size", off.status === 409 && off.body.size === 10 && over.status === 413 && fs.statSync(part(id)).size === 10, { off, over });
    const bad = await j("POST", "/uploads", { threadKey: "dashboard:t1", filename: "x", bytes: att.STAGED_FILE_MAX + 1 });
    check("생성: 2GiB+1 → 413 file-too-large(파일 0)", bad.status === 413 && bad.body.code === "file-too-large", bad);
    await release([id]);
  }

  // ═══ 13. 줄 대기 중 응답 끊김 → consumed · 종료 중 거절 · steered/cancelled 모양 ═══
  {
    let unblock!: () => void;
    behave = () => new Promise<void>((r) => { unblock = r; });
    const u = await ready("dashboard:t1", "n.txt");
    const ac = new AbortController();
    const p = messages({ text: "", threadKey: "dashboard:t1", uploads: [u.id] }, ac.signal).catch(() => "aborted");
    await waitFor(() => inst().view(u.id)?.state === "consumed");
    ac.abort();
    await p;
    const rel = await release([u.id]);
    check("줄 대기(핸들러 미완) 중 응답 끊김: release consumed(넘김)", (rel.body.results as Record<string, string>)[u.id] === "consumed", rel.body);
    unblock();
    behave = async (m) => { await m.reply("closing — try later"); };
    const v = await ready("dashboard:t1", "o.txt");
    const r = await messages({ text: "", threadKey: "dashboard:t1", uploads: [v.id] });
    const rel2 = await release([v.id]);
    check("종료 중 입구 거절(스텁): 200 replyText · release consumed", r.status === 200 && r.body.replyText === "closing — try later" && (rel2.body.results as Record<string, string>)[v.id] === "consumed", { r, rel2: rel2.body });
    behave = async () => STEERED_TURN_RESULT;
    const w = await ready("dashboard:t1", "p.txt");
    const rs = await messages({ text: "", threadKey: "dashboard:t1", uploads: [w.id] });
    behave = async () => CANCELLED_TURN_RESULT;
    const x = await ready("dashboard:t1", "q.txt");
    const rc = await messages({ text: "", threadKey: "dashboard:t1", uploads: [x.id] });
    behave = async () => undefined;
    check("기본 시한: steered·cancelled 응답 모양 불변", JSON.stringify(rs.body) === JSON.stringify({ replyText: "", steered: true }) && JSON.stringify(rc.body) === JSON.stringify({ replyText: "", cancelled: true }), { rs: rs.body, rc: rc.body });
  }

  // ═══ 14. 선택지 답 ══════════════════════════════════════════════════════
  {
    const c0 = calls.length;
    const u = await ready("dashboard:t1", "r.txt");
    const closed = issuePromptId("dashboard:t1");
    claimPromptAnswer(closed);
    const r = await messages({ text: "yes", threadKey: "dashboard:t1", promptId: closed, uploads: [u.id] });
    check("닫힌 선택지 + 업로드: 409 prompt-closed · 핸들러 0 · 업로드 ready", r.status === 409 && r.body.code === "prompt-closed" && calls.length === c0 && inst().view(u.id)?.state === "ready", { r, v: inst().view(u.id) });
    const openPrompt = issuePromptId("dashboard:t1");
    const c = await create("dashboard:t1", "s.txt", 100);
    const inc = c.body.uploadId as string;
    const r2 = await messages({ text: "yes", threadKey: "dashboard:t1", promptId: openPrompt, uploads: [inc] });
    check("선택지 소비 뒤 확정 실패(미완료): 409 upload-incomplete · 핸들러 0 · 선택지 다시 열림", r2.status === 409 && r2.body.code === "upload-incomplete" && calls.length === c0 && claimPromptAnswer(openPrompt) === "ok", r2);
    const p3 = issuePromptId("dashboard:t1");
    hooks.rename = async (from, to) => { if (from.endsWith(".part") && to.startsWith(attachDir)) throw Object.assign(new Error("x"), { code: "EIO" }); await fs.promises.rename(from, to); };
    const r3 = await messages({ text: "yes", threadKey: "dashboard:t1", promptId: p3, uploads: [u.id] });
    hooks.rename = undefined;
    check("선택지 소비 뒤 이동 실패: 500 · 선택지 다시 열림 · 업로드 ready", r3.status === 500 && claimPromptAnswer(p3) === "ok" && inst().view(u.id)?.state === "ready", r3);
    await release([u.id, inc]);
  }

  // ═══ 15. 겹친 쓰기 · 진행 중 release · 진행 중 TTL · 클라 단절 ═══════════
  {
    /** 본문 절반만 보낸 PUT — 나머지는 `finish()` 가 보낸다. */
    const slowPut = (id: string, offset: number, buf: Buffer) => {
      const req = http.request({ host: "127.0.0.1", port, method: "PUT", path: `/uploads/${id}?offset=${offset}`, headers: { ...auth, "Content-Length": String(buf.length) } });
      const res = new Promise<{ status: number; body: Record<string, unknown> }>((resolve) => {
        req.on("response", (r) => { let s = ""; r.on("data", (d) => { s += d; }); r.on("end", () => resolve({ status: r.statusCode ?? 0, body: JSON.parse(s || "{}") })); });
        req.on("error", () => resolve({ status: 0, body: {} }));
      });
      req.write(buf.subarray(0, buf.length / 2));
      return { req, res, finish: () => req.end(buf.subarray(buf.length / 2)) };
    };
    // 겹친 쓰기
    const c = await create("dashboard:t1", "t.bin", 4000);
    const id = c.body.uploadId as string;
    const buf = rand(4000);
    const first = slowPut(id, 0, buf);
    await waitFor(() => inst().view(id)?.writing === true);
    const dupe = await put(id, 0, buf);
    first.finish();
    const fr = await first.res;
    const resend = await put(id, 0, buf);
    check("겹친 쓰기: 둘째 409 {size, busy} · 첫째 200 · 재정렬 409 {size} · size == 파일 길이 == 받은 바이트 · 해시 일치", dupe.status === 409 && dupe.body.busy === true && fr.status === 200 && fr.body.size === 4000 && resend.status === 409 && resend.body.size === 4000 && fs.statSync(part(id)).size === 4000 && sha(fs.readFileSync(part(id))) === sha(buf), { dupe, fr, resend });
    await release([id]);
    // 진행 중 release
    const c2 = await create("dashboard:t1", "u.bin", 4000);
    const id2 = c2.body.uploadId as string;
    const s2 = slowPut(id2, 0, rand(4000));
    await waitFor(() => inst().view(id2)?.writing === true);
    const rel = await release([id2]);
    const sr = await s2.res;
    check("진행 중 release: 쓰기 중단·롤백 뒤 삭제 → released · 파일 없음 · 그 PUT 은 404 upload-gone(또는 끊김)", (rel.body.results as Record<string, string>)[id2] === "released" && !exists(part(id2)) && (sr.status === 404 || sr.status === 0) && inst().activePuts === 0, { rel: rel.body, sr });
    s2.req.destroy();
    // 진행 중 TTL
    const c3 = await create("dashboard:t1", "v.bin", 4000);
    const id3 = c3.body.uploadId as string;
    const s3 = slowPut(id3, 0, rand(4000));
    await waitFor(() => inst().view(id3)?.writing === true);
    clock += DAY + 1;
    await inst().sweep();
    await s3.res;
    s3.req.destroy();
    check("진행 중 TTL 정리: 쓰기 중단 → 항목·파일 없음 · 동시 슬롯 반환", inst().view(id3) === undefined && !exists(part(id3)) && inst().activePuts === 0, inst().view(id3));
    // 클라 단절 — 롤백
    const c4 = await create("dashboard:t1", "w.bin", 4000);
    const id4 = c4.body.uploadId as string;
    const head = rand(1000);
    await put(id4, 0, head);
    const s4 = slowPut(id4, 1000, rand(2000));
    await waitFor(() => inst().view(id4)?.writing === true);
    s4.req.destroy();
    await waitFor(() => inst().view(id4)?.writing !== true);
    check("클라 단절: 소유자 롤백 → size 1000 == 파일 길이 · 해시 = 앞 조각 · writer 해제", inst().view(id4)?.size === 1000 && fs.statSync(part(id4)).size === 1000 && sha(fs.readFileSync(part(id4))) === sha(head) && inst().activePuts === 0, inst().view(id4));
    await release([id4]);
  }

  // ═══ 16. 스테이징 루트의 남의 것 · 죽은 pid · 같은 pid 목록 밖 ══════════
  const hex = (): string => crypto.randomBytes(16).toString("hex");
  const sleeper = (): ChildProcess => spawn(process.execPath, ["-e", "setInterval(()=>{},1e9)"], { stdio: "ignore" });
  {
    fs.mkdirSync(path.join(root, "foo"), { recursive: true });
    fs.writeFileSync(path.join(root, "notes.txt"), "keep");
    const samePid = path.join(root, `${process.pid}-${hex()}`);
    fs.mkdirSync(samePid);
    fs.writeFileSync(path.join(samePid, "x.part"), "x");
    // 살아 있는 남의 pid — mtime 을 30시간 전으로 돌려도 지우지 않는다.
    const alive = sleeper();
    const aliveDir = path.join(root, `${alive.pid}-${hex()}`);
    fs.mkdirSync(aliveDir);
    fs.writeFileSync(path.join(aliveDir, "a.part"), "a");
    const old = new Date(Date.now() - 30 * 3600_000);
    fs.utimesSync(path.join(aliveDir, "a.part"), old, old);
    fs.utimesSync(aliveDir, old, old);
    // 죽은 pid — 안의 이름과 무관하게 통째.
    const dead = sleeper();
    const deadDir = path.join(root, `${dead.pid}-${hex()}`);
    fs.mkdirSync(path.join(deadDir, "nested"), { recursive: true });
    fs.writeFileSync(path.join(deadDir, "nested", "weird.bin"), "w");
    dead.kill("SIGKILL");
    await new Promise((r) => dead.once("exit", r));
    await tick(50);
    await inst().sweep();
    check("정리: 형식 불일치(notes.txt·foo/)·같은 pid 목록 밖·살아 있는 pid(30시간 전 mtime) 보존 · 죽은 pid 폴더 통째 삭제", exists(path.join(root, "foo")) && exists(path.join(root, "notes.txt")) && exists(samePid) && exists(aliveDir) && !exists(deadDir), { foo: exists(path.join(root, "foo")), samePid: exists(samePid), aliveDir: exists(aliveDir), deadDir: exists(deadDir) });
    alive.kill("SIGKILL");
    await new Promise((r) => alive.once("exit", r));
    await tick(50);
    await inst().sweep();
    check("정리: 상대가 끝난 뒤 다음 정리에서 그 폴더 삭제", !exists(aliveDir) && exists(samePid), { aliveDir: exists(aliveDir) });
    fs.rmSync(samePid, { recursive: true });
  }

  // ═══ 17. 다른 프로세스 브리지가 업로드 중 죽음(재시작) → 새 프로세스 정리에서 회수 ═══
  {
    const childPort = await freePort();
    const proc = spawn(process.execPath, ["--import", "tsx", fileURLToPath(new URL("./_bridge-upload-peer-child.ts", import.meta.url))], {
      env: { ...process.env, TIGUCLAW_HOME: home, HTTP_BRIDGE_PORT: String(childPort), HTTP_BRIDGE_TOKEN: TOKEN },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let outText = "";
    proc.stdout!.on("data", (d) => { outText += d; });
    const exit = await new Promise<number | null>((r) => proc.once("exit", r));
    const line = outText.split("\n").find((l) => l.startsWith("PEER="));
    const peer = line ? (JSON.parse(line.slice(5)) as { dir: string; id: string }) : null;
    const hadPart = peer !== null && exists(path.join(root, peer.dir, `${peer.id}.part`));
    await inst().sweep();
    check("재시작(다른 프로세스): 옛 프로세스가 남긴 폴더(.part 포함)가 새 정리에서 사라짐", exit === 0 && peer !== null && hadPart && !exists(path.join(root, peer.dir)), { exit, peer, hadPart, out: outText.slice(-300) });
  }

  // ═══ 18. 시작 경로 · 타이머 수 · listen 실패 ════════════════════════════
  {
    const keep = await create("dashboard:t1", "keep.bin", 100);
    const keepId = keep.body.uploadId as string;
    const keepPart = part(keepId);
    const base = upState().liveTimers;
    const orders: Array<[string, (b: InstanceType<typeof HttpBridge>) => Promise<void>]> = [
      ["channel→observer", async (b) => { await b.startChannel(handler); await b.startObserver({ subscribe: () => () => {} }); }],
      ["observer→channel", async (b) => { await b.startObserver({ subscribe: () => () => {} }); await b.startChannel(handler); }],
      ["start(handler)", async (b) => { await b.start(handler); }],
      ["start(bus)", async (b) => { await b.start({ subscribe: () => () => {} }); }],
    ];
    const rows: unknown[] = [];
    let ok = true;
    for (const [label, go] of orders) {
      process.env.HTTP_BRIDGE_PORT = String(await freePort());
      const b = new HttpBridge();
      await go(b);
      const i2 = (b as unknown as { uploads: InstanceType<Up["UploadInstance"]> }).uploads;
      await waitFor(() => i2.sweeps >= 1);
      await tick(30);
      const timers = upState().liveTimers - base;
      const row = { label, timers, sweeps: i2.sweeps };
      await b.stop();
      rows.push({ ...row, after: upState().liveTimers - base });
      ok &&= timers === 1 && i2.sweeps === 1 && upState().liveTimers === base;
    }
    check("시작 경로: 두 capability 어떤 순서·start() 래퍼 — 타이머 정확히 1 · 첫 정리 1회 · stop 뒤 0 · 살아 있는 브리지의 .part 보존", ok && exists(keepPart), { rows, keep: exists(keepPart) });
    process.env.HTTP_BRIDGE_PORT = String(port);
    const dup = new HttpBridge();
    const err = await dup.startChannel(handler).then(() => null, (e: unknown) => String(e));
    await tick(30);
    check("같은 포트 두 번째 브리지(listen 실패): 타이머 0 증가 · 첫 브리지 .part 보존", err !== null && upState().liveTimers === base && exists(keepPart) && (dup as unknown as { uploads: unknown }).uploads === null, { err, timers: upState().liveTimers - base });
  }

  // ═══ 19. stop · 은퇴 · 재시작 뒤 옛 id ══════════════════════════════════
  {
    const c = await create("dashboard:t1", "x.bin", 100);
    const id = c.body.uploadId as string;
    await put(id, 0, rand(30));
    const old = inst();
    const oldDir = path.join(root, old.dirName);
    const oldBoot = old.bootId;
    const base = upState().liveTimers;
    await bridge.stop();
    const sweepsBefore = old.sweeps;
    await old.sweep();
    check("stop: 타이머 하나 줄고 · 옛 정리 콜백 0회 · 폴더는 아직 존재 · 은퇴 목록에 있음", upState().liveTimers === base - 1 && old.sweeps === sweepsBefore && exists(oldDir) && upState().retired.some((r) => r.name === old.dirName), { timers: upState().liveTimers - base, exists: exists(oldDir), retired: upState().retired });
    bridge = new HttpBridge();
    await bridge.startChannel(handler);
    await waitFor(() => inst().sweeps >= 1);
    await waitFor(() => !exists(oldDir), 3000);
    const after = await put(id, 30, rand(10));
    const rel = await release([id], oldBoot);
    check("재시작 뒤: 타이머 1 · 새 bootId · 옛 id 조각 404 upload-gone · release boot changed·unknown · 은퇴 폴더(작업 0) 삭제", upState().liveTimers === base && inst().bootId !== oldBoot && after.status === 404 && after.body.code === "upload-gone" && rel.body.boot === "changed" && (rel.body.results as Record<string, string>)[id] === "unknown" && !exists(oldDir), { after, rel: rel.body, oldDir: exists(oldDir) });
  }

  // ═══ 20. 볼륨 탐침 EXDEV ═══════════════════════════════════════════════
  {
    await bridge.stop();
    hooks.rename = async (from, to) => { if (path.basename(from).startsWith(".upload-probe-")) throw Object.assign(new Error("xdev"), { code: "EXDEV" }); await fs.promises.rename(from, to); };
    bridge = new HttpBridge();
    await bridge.startChannel(handler);
    const r = await create("dashboard:t1", "y.bin", 100);
    const r2 = await create("dashboard:t1", "y.bin", 100);
    hooks.rename = undefined;
    const files = exists(path.join(root, inst().dirName)) ? fs.readdirSync(path.join(root, inst().dirName)) : [];
    check("볼륨 탐침 EXDEV: 생성 507 staging-cross-volume(이 수명 동안 계속) · 조각 파일 0", r.status === 507 && r.body.code === "staging-cross-volume" && r2.body.code === "staging-cross-volume" && files.length === 0, { r, files });
    await bridge.stop();
    bridge = new HttpBridge();
    await bridge.startChannel(handler);
  }

  // ═══ 21. stop 이 진행 중 작업을 기다리는 은퇴 폴더 — 확정 이동 · 볼륨 탐침 · 롤백 ═══
  const restart = async (): Promise<void> => { await bridge.stop(); bridge = new HttpBridge(); await bridge.startChannel(handler); await waitFor(() => inst().sweeps >= 1); await tick(80); };
  /** 정리를 돌려 조건이 설 때까지(진행 중인 첫 정리와 겹치면 그 회차는 건너뛰므로 몇 번 돈다). */
  const settle = async (pred: () => boolean): Promise<boolean> => { for (let k = 0; k < 20; k++) { await inst().sweep(); if (pred()) return true; await tick(25); } return pred(); };
  {
    // (a) 두 파일 확정 중 첫 이동 직후 stop
    const a = await ready("dashboard:t1", "z1.txt");
    const b = await ready("dashboard:t1", "z2.txt");
    const old = inst();
    const oldDir = path.join(root, old.dirName);
    const h = held();
    hooks.afterMove = (i) => (i === 0 ? h.hit() : Promise.resolve());
    const p = messages({ text: "", threadKey: "dashboard:t1", uploads: [a.id, b.id] }).catch(() => null);
    await h.reached;
    await restart();
    await inst().sweep();
    const keptDuring = exists(oldDir) && old.ops > 0;
    h.open();
    await waitFor(() => old.ops === 0);
    hooks.afterMove = undefined;
    await p;
    await settle(() => !exists(oldDir));
    check("첫 이동 직후 stop: 이동이 끝날 때까지 은퇴 폴더 보존 → 끝난 뒤 다음 정리에서 삭제", keptDuring && !exists(oldDir), { keptDuring, after: exists(oldDir) });
  }
  {
    // (b) 첫 POST /uploads 의 볼륨 탐침을 붙잡은 채 stop
    await restart();
    const old = inst();
    const oldDir = path.join(root, old.dirName);
    const h = held();
    hooks.beforeProbe = () => h.hit();
    const p = create("dashboard:t1", "probe.bin", 10).catch(() => null);
    await h.reached;
    hooks.beforeProbe = undefined;
    await restart();
    await inst().sweep();
    const keptDuring = exists(oldDir) && old.ops === 1;
    h.open();
    await waitFor(() => old.ops === 0);
    await p;
    await settle(() => !exists(oldDir));
    check("볼륨 탐침 중 stop: 탐침이 끝날 때까지 은퇴 폴더 보존 → 끝난 뒤 삭제", keptDuring && !exists(oldDir), { keptDuring, after: exists(oldDir) });
  }
  {
    // (c) 조각 PUT 의 롤백을 붙잡은 채 stop — writer 에 중단 신호가 간다
    const c = await create("dashboard:t1", "rb.bin", 4000);
    const id = c.body.uploadId as string;
    const old = inst();
    const oldDir = path.join(root, old.dirName);
    const req = http.request({ host: "127.0.0.1", port, method: "PUT", path: `/uploads/${id}?offset=0`, headers: { ...auth, "Content-Length": "4000" } });
    req.on("error", () => {});
    req.write(rand(2000));
    await waitFor(() => old.view(id)?.writing === true);
    const entry = old.open.get(id)!;
    const signal = entry.writer!.ac.signal;
    const h = held();
    hooks.beforeRollback = () => h.hit();
    // stop 은 연결도 닫는다 — 중단 신호를 따로 보려고 stop 의 첫 동작(writer 중단)을 연결 종료 전에 확인한다.
    old.stop();
    const abortedByStop = signal.aborted;
    await h.reached;
    hooks.beforeRollback = undefined;
    await restart();
    await inst().sweep();
    const keptDuring = exists(oldDir) && old.ops > 0;
    h.open();
    await waitFor(() => old.ops === 0);
    req.destroy();
    // 은퇴 폴더 삭제가 권한 오류로 1회 실패 → 다음 주기에 다시
    let failed = 0;
    hooks.rm = async (p2, opts) => { if (p2 === oldDir && failed++ === 0) throw Object.assign(new Error("perm"), { code: "EACCES" }); await fs.promises.rm(p2, opts); };
    await inst().sweep();
    const afterFail = exists(oldDir) && upState().retired.some((r) => r.name === old.dirName);
    const health = await fetch(`http://127.0.0.1:${port}/health`).then((r) => r.status);
    await settle(() => !exists(oldDir));
    hooks.rm = undefined;
    check("롤백 중 stop: writer 에 중단 신호 · 롤백 중 은퇴 폴더 보존", abortedByStop && keptDuring, { abortedByStop, keptDuring });
    check("은퇴 폴더 삭제 권한 오류 1회: 목록에 남고 서버 정상(/health 200)·타이머 1 → 다음 주기에 삭제", afterFail && health === 200 && !exists(oldDir) && upState().liveTimers >= 1, { afterFail, health, gone: !exists(oldDir) });
  }

  // ═══ 22. 묘비 상한 ═════════════════════════════════════════════════════
  {
    const i = inst();
    const ids: string[] = [];
    for (let n = 0; n <= 10_000; n++) {
      const id = crypto.randomBytes(16).toString("hex");
      ids.push(id);
      i.open.set(id, { id, threadKey: "dashboard:t1", filename: "f", mimeType: "x", bytes: 1, size: 1, touchedAt: clock, state: "ready" } as never);
    }
    // 첫 id 를 먼저 혼자 회수해 «가장 오래된 묘비» 로 만든다(묶음 안 순서는 삭제 완료 순이라 정해지지 않는다).
    await i.release([ids[0]!]);
    for (let n = 1; n < ids.length; n += 500) await i.release(ids.slice(n, n + 500));
    const firstAgain = await i.release([ids[0]!]);
    const lastAgain = await i.release([ids[ids.length - 1]!]);
    check("묘비 상한 10,000: 넘치면 오래된 것부터 빠짐(→ unknown) · 최근 것은 released", i.tombs.size === 10_000 && firstAgain[ids[0]!] === "unknown" && lastAgain[ids[ids.length - 1]!] === "released", { size: i.tombs.size, firstAgain, lastAgain });
  }
} catch (e) {
  check("자식 프로브가 예외 없이 끝났다", false, e instanceof Error ? `${e.message} cause=${String((e as { cause?: unknown }).cause)}\n${e.stack}` : String(e));
}
await bridge.stop().catch(() => {});
done();
