/**
 * **대시보드 조각 업로드** — 생성 → 조각 append → `/messages` 확정(이동) · release(관측) · 정리 (2026-12-12).
 *  설계 정본: `docs/decisions/2026-12-11-dashboard-large-attachments-design.md` §2-1·§2-2·§2-5·§4·§5.
 *
 * ★**한 인스턴스 = 한 서버 수명.** `bootId`·Map·폴더 `upload-staging/<pid>-<bootId>/`·타이머 하나를 갖는다.
 *  생성·조각·볼륨 탐침·확정 원본·되돌림 목적지·release/TTL 삭제는 전부 **이 폴더 기준**이고,
 *  그 폴더 경로는 감싸개 `op()` 만 내준다 — 감싸개는 닫힘 검사를 첫 줄에서 하고 진행 중 작업 수를 센다.
 *  그래서 `stop()` 뒤의 «은퇴 폴더» 를 지우는 다음 인스턴스가 «작업 수 0» 만 보면 된다(설계 R9·R10).
 * ★넘김의 기록은 **항목 자신의 상태**(`consumed` 묘비)다 — 두 번째 기록을 두지 않는다(설계 §2-5).
 * ★판정은 `upload-verdicts.ts` 의 순수 함수가 한다. 여기는 수행만.
 */
import crypto from "node:crypto";
import { once } from "node:events";
import fs from "node:fs/promises";
import { createWriteStream } from "node:fs";
import path from "node:path";
import { PassThrough, Transform } from "node:stream";
import { finished, pipeline } from "node:stream/promises";
import type { Attachment } from "../../src/channels/types.js";
import { getPaths } from "../../src/core/paths.js";
import { writeJson } from "../../src/core/net/write-json.js";
import { resolveSessionId } from "../../src/core/threadkey.js";
import { translate } from "../../src/core/i18n.js";
import {
  ATTACH_MAX_COUNT,
  STAGED_FILE_MAX,
  attachmentKindOf,
  displayFilename,
  inboundAttachmentTarget,
} from "./attachments.js";
import { bodyErrorStatus, readJsonBody } from "./http-body.js";
import type { RouteCtx } from "./route-ctx.js";
import {
  CHUNK_BYTES,
  STAGING_DIR_RE,
  SWEEP_INTERVAL_MS,
  TOMBSTONE_MAX,
  TOMBSTONE_TTL_MS,
  commitVerdict,
  stagingExpired,
  orphanDirVerdict,
  uploadChunkVerdict,
  uploadCreateVerdict,
  type OpenUploadState,
  type ReleaseObservation,
  type TombState,
  type UploadView,
} from "./upload-verdicts.js";

/**
 * **검사 주입 지점** — 회귀만 채운다(기본은 전부 비어 있고, 비면 제품 동작 그대로).
 *  시계·이동·디스크 조회·pid 확인·삭제를 갈아 끼우고, 세 자리(이동 직후·볼륨 탐침 전·롤백 전)를 붙잡는다.
 */
export const uploadTestHooks: {
  now?: () => number;
  rename?: (from: string, to: string) => Promise<void>;
  statfs?: (p: string) => Promise<{ free: number; total: number }>;
  kill?: (pid: number, signal: 0) => unknown;
  rm?: (p: string, opts: { recursive?: boolean; force?: boolean }) => Promise<void>;
  afterMove?: (index: number) => Promise<void>;
  beforeProbe?: () => Promise<void>;
  beforeRollback?: () => Promise<void>;
} = {};

const now = (): number => (uploadTestHooks.now ?? Date.now)();
const renameFile = (from: string, to: string): Promise<void> => (uploadTestHooks.rename ?? fs.rename)(from, to);
const removePath = (p: string, opts: { recursive?: boolean; force?: boolean }): Promise<void> =>
  (uploadTestHooks.rm ?? fs.rm)(p, opts);
const measureDisk = async (p: string): Promise<{ free: number; total: number } | null> => {
  try {
    if (uploadTestHooks.statfs !== undefined) return await uploadTestHooks.statfs(p);
    const s = await fs.statfs(p);
    return { free: s.bavail * s.bsize, total: s.blocks * s.bsize };
  } catch (e) {
    console.warn(`[http-bridge] uploads: 남은 공간을 재지 못했습니다 (${errCode(e)}) — 이 요청은 507`);
    return null;
  }
};
const errCode = (e: unknown): string =>
  typeof (e as { code?: unknown })?.code === "string" ? String((e as { code: string }).code) : e instanceof Error ? e.name : "unknown";

/** 스테이징 루트 — 첨부 서빙 루트(`attachmentsDir`) **밖**. */
export const stagingRoot = (): string => path.join(getPaths().data, "upload-staging");

interface OpenEntry {
  readonly id: string;
  readonly threadKey: string;
  readonly filename: string;
  readonly mimeType: string;
  readonly bytes: number;
  size: number;
  touchedAt: number;
  state: OpenUploadState;
  /** 같은 id 쓰기 소유자 — 롤백은 소유자만 하고, 끝(성공·실패·중단·롤백 완료) 뒤 `done` 이 풀린다. */
  writer?: { ac: AbortController; done: Promise<void> };
  /** release·TTL 삭제가 진행 중이면 그 약속(두 번째 요청은 같은 결과를 기다린다). */
  removal?: Promise<void>;
}

class InstanceClosedError extends Error {}

/** 프로세스 전역 «은퇴 목록» — `stop()` 된 인스턴스의 정확한 폴더 이름과 그 인스턴스(진행 중 작업 수). */
const retired: Array<{ name: string; inst: UploadInstance }> = [];
let liveTimers = 0;

export class UploadInstance {
  readonly bootId = crypto.randomBytes(16).toString("hex");
  readonly dirName = `${process.pid}-${this.bootId}`;
  readonly #dir = path.join(stagingRoot(), this.dirName);
  closed = false;
  /** 이 인스턴스가 자기 폴더 안에서 하는 진행 중 비동기 작업 수 — `op()` 만 늘리고 줄인다. */
  ops = 0;
  sweeps = 0;
  readonly open = new Map<string, OpenEntry>();
  /** 묘비 — 삽입 순서 = 묘비가 된 순서(상한 넘치면 오래된 것부터). */
  readonly tombs = new Map<string, { state: TombState; at: number }>();
  activePuts = 0;
  #crossVolume = false;
  #probed = false;
  #timer: NodeJS.Timeout | null = null;
  #first: NodeJS.Timeout | null = null;
  #sweeping = false;

  constructor(private readonly channel: string) {}

  /** 실패할 수 없는 일만 — 타이머 하나 + 첫 정리 예약(비동기, 실패는 로그만). */
  start(): void {
    this.#timer = setInterval(() => void this.sweep(), SWEEP_INTERVAL_MS);
    this.#timer.unref();
    this.#first = setTimeout(() => void this.sweep(), 0);
    this.#first.unref();
    liveTimers++;
  }

  /** 닫힘 표식 · 타이머 해제 · `writer` 중단 · 은퇴 목록 등록 · Map 비움. ★폴더는 지우지 않는다(진행 중 작업이 있을 수 있다). */
  stop(): void {
    if (this.closed) return;
    this.closed = true;
    if (this.#timer !== null) {
      clearInterval(this.#timer);
      this.#timer = null;
      liveTimers--;
    }
    if (this.#first !== null) clearTimeout(this.#first);
    this.#first = null;
    for (const e of this.open.values()) e.writer?.ac.abort();
    retired.push({ name: this.dirName, inst: this });
    this.open.clear();
    this.tombs.clear();
  }

  /**
   * ★소유 인스턴스가 자기 폴더 안에서 하는 **모든** 비동기 작업의 감싸개 — 닫힘 검사가 첫 줄,
   *  첫 파일 작업 전에 계수에 들어가 마지막 정리 뒤에 나온다. 폴더 경로는 여기서만 얻는다.
   */
  async op<T>(fn: (dir: string) => Promise<T>): Promise<T> {
    if (this.closed) throw new InstanceClosedError("upload instance closed");
    this.ops++;
    try {
      return await fn(this.#dir);
    } finally {
      this.ops--;
    }
  }

  view(id: string): UploadView | undefined {
    const e = this.open.get(id);
    if (e !== undefined) {
      return {
        state: e.state,
        threadKey: e.threadKey,
        bytes: e.bytes,
        size: e.size,
        ...(e.writer !== undefined ? { writing: true } : {}),
        ...(e.removal !== undefined ? { removing: true } : {}),
        ...((e.state === "open" || e.state === "ready") && stagingExpired(e.touchedAt, now()) ? { expired: true } : {}),
      };
    }
    const t = this.tombs.get(id);
    return t === undefined ? undefined : { state: t.state };
  }

  #tomb(id: string, state: TombState): void {
    this.open.delete(id);
    this.tombs.delete(id);
    this.tombs.set(id, { state, at: now() });
    while (this.tombs.size > TOMBSTONE_MAX) {
      const oldest = this.tombs.keys().next().value;
      if (oldest === undefined) break;
      this.tombs.delete(oldest);
    }
  }

  /** 볼륨 탐침 — 인스턴스 폴더의 빈 파일을 `attachmentsDir/<channel>/` 로 rename 했다가 지운다. `EXDEV` 면 이 수명 동안 거절. */
  async #probe(dir: string): Promise<void> {
    if (this.#probed) return;
    await fs.mkdir(dir, { recursive: true });
    await uploadTestHooks.beforeProbe?.();
    const destDir = path.join(getPaths().attachmentsDir, this.channel);
    await fs.mkdir(destDir, { recursive: true });
    const name = `.upload-probe-${crypto.randomBytes(8).toString("hex")}`;
    const src = path.join(dir, name);
    const dest = path.join(destDir, name);
    await fs.writeFile(src, "");
    try {
      await renameFile(src, dest);
    } catch (e) {
      await removePath(src, { force: true }).catch(() => {});
      if (errCode(e) === "EXDEV") {
        console.warn(`[http-bridge] uploads: 스테이징(${dir})과 첨부 폴더가 다른 볼륨입니다 — 이 서버 수명 동안 조각 업로드 507`);
        this.#crossVolume = true;
        this.#probed = true;
        return;
      }
      throw e;
    }
    await removePath(dest, { force: true }).catch((e: unknown) => {
      console.warn(`[http-bridge] uploads: 탐침 파일 정리 실패 ${dest} (${errCode(e)})`);
    });
    this.#probed = true;
  }

  async create(input: { threadKey: string; filename: string; mimeType: string; bytes: unknown }): Promise<
    | { ok: true; uploadId: string }
    | { ok: false; status: number; code: string; extra?: Record<string, unknown> }
  > {
    return this.op(async (dir) => {
      await this.#probe(dir);
      const disk = this.#crossVolume ? null : await measureDisk(dir);
      let openDeclared = 0;
      let openRemaining = 0;
      for (const e of this.open.values()) {
        openDeclared += e.bytes;
        openRemaining += e.bytes - e.size;
      }
      const v = uploadCreateVerdict({
        bytes: input.bytes,
        crossVolume: this.#crossVolume,
        openCount: this.open.size,
        openDeclared,
        openRemaining,
        disk,
      });
      if (!v.ok) return v;
      // 판정과 같은 동기 구간에서 넣는다 — 동시 생성이 개수·쿼터·예약을 같이 본다.
      const id = crypto.randomBytes(16).toString("hex");
      this.open.set(id, {
        id,
        threadKey: input.threadKey,
        filename: input.filename,
        mimeType: input.mimeType,
        bytes: input.bytes as number,
        size: 0,
        touchedAt: now(),
        state: "open",
      });
      try {
        const fh = await fs.open(path.join(dir, `${id}.part`), "wx");
        await fh.close();
      } catch (e) {
        this.open.delete(id);
        throw e;
      }
      return { ok: true as const, uploadId: id };
    });
  }

  async chunk(
    id: string,
    offset: unknown,
    contentLength: unknown,
    body: NodeJS.ReadableStream,
  ): Promise<
    | { ok: true; size: number }
    | { ok: false; status: number; code: string; extra?: Record<string, unknown>; drained?: true }
    | { ok: false; failed: true }
  > {
    return this.op(async (dir) => {
      const entry = this.open.get(id);
      const v = uploadChunkVerdict({
        entry: this.view(id),
        offset,
        contentLength,
        activePuts: this.activePuts,
      });
      if (!v.ok) return v;
      const e = entry!;
      const start = offset as number;
      const len = contentLength as number;
      // 소유권 — 판정과 같은 동기 구간에서 잡는다.
      const ac = new AbortController();
      let finish!: () => void;
      e.writer = { ac, done: new Promise<void>((r) => { finish = r; }) };
      this.activePuts++;
      const part = path.join(dir, `${id}.part`);
      const src = new PassThrough();
      try {
        let received = 0;
        const counter = new Transform({
          transform(c: Buffer, _enc, cb): void {
            received += c.length;
            cb(received > len ? new Error("chunk longer than declared") : null, c);
          },
        });
        const ws = createWriteStream(part, { flags: "r+", start });
        // ★요청 본문은 파이프라인에 직접 넣지 않는다 — 쓰기가 실패하면 파이프라인이 요청 스트림까지 파괴해, 본문을 아직 받는 중이면 응답(507 등)을
        //  보낼 연결이 끊겼다(화면은 응답 없음 → 재시도 · E 독립 검토 #1, Mac 부하·Windows 재현). 실패하면 아래 `catch` 가 나머지를 버리며 받은 뒤 답한다.
        //  `pipe` 는 요청 쪽 오류(클라 단절 = `aborted` 오류)를 넘기지 않으므로 직접 넘긴다 — 안 그러면 파이프라인이 끝나지 않아 소유권이 안 풀렸다.
        const reqStream = body as NodeJS.ReadableStream;
        reqStream.once("error", (e: unknown) => src.destroy(e instanceof Error ? e : new Error(String(e))));
        body.pipe(src);
        try {
          await pipeline(src, counter, ws, { signal: ac.signal });
        } finally {
          if (!ws.closed) await once(ws, "close").catch(() => {});
        }
        if (received !== len) throw new Error(`short chunk ${received}/${len}`);
        e.size = start + len;
        e.touchedAt = now();
        if (e.size === e.bytes) e.state = "ready";
        return { ok: true as const, size: e.size };
      } catch (err) {
        // ★롤백은 소유자만 — 이 조각이 쓴 것을 잘라 «서버 size == 파일 길이» 를 지킨다.
        await uploadTestHooks.beforeRollback?.();
        const rolledBack = await fs.truncate(part, start).then(() => true, (te: unknown) => {
          console.warn(`[http-bridge] uploads: 롤백 실패 ${id} offset=${start} (${errCode(te)})`);
          return false;
        });
        if (!ac.signal.aborted) console.warn(`[http-bridge] uploads: 조각 실패 ${id} offset=${start} len=${len} (${errCode(err)})`);
        // 요청 본문: 중단(release·TTL·종료)이면 종전대로 끊는다. 그 밖의 쓰기 실패면 파이프에서 떼어 나머지를 버리며 **끝까지 받은 뒤** 답한다
        //  — 본문을 다 받기 전에 답하면 연결이 닫히며 남은 수신 데이터 때문에 RST 가 나, 클라가 이 응답(507 등)을 읽기 전에 끊겼다
        //  (Windows 는 매번 ECONNRESET · Mac 은 부하 때 EPIPE — E 독립 검토 #1). 조각 상한 8MiB 안이고, 클라가 끊으면 오류로 곧바로 끝난다.
        const req = body as NodeJS.ReadableStream & { unpipe?: (d?: NodeJS.WritableStream) => void; destroy?: () => void; readableEnded?: boolean; destroyed?: boolean };
        if (ac.signal.aborted) req.destroy?.();
        else {
          req.unpipe?.(src);
          if (req.readableEnded !== true && req.destroyed !== true) {
            // 기다리는 도중의 취소(release·TTL·종료)도 그 신호로 요청을 끊어 깨운다 — 안 그러면 본문을 안 보내는 클라가 소유권·쓰기 슬롯을 붙들었다(E R3).
            const onAbort = (): void => req.destroy?.();
            ac.signal.addEventListener("abort", onAbort, { once: true });
            req.resume();
            await finished(req as never).catch(() => {});
            ac.signal.removeEventListener("abort", onAbort);
          }
        }
        // 잘라내지 못했으면 «서버 size == 파일 길이» 가 깨졌다 — 이어 쓰게 두지 않고 깨진 업로드로 닫는다(묘비 `broken` → 다음 요청 404,
        //  화면은 실패·복원). 다른 업로드는 그대로(E 독립 검토 #2). 파일은 지우되 실패해도 인스턴스 폴더와 함께 회수된다.
        if (!rolledBack) {
          this.#tomb(id, "broken");
          await removePath(part, { force: true }).catch(() => {});
          return { ok: false as const, failed: true as const };
        }
        // ★실제 쓰기 공간 부족 — 서버가 «못 받는다» 고 말한다(507 `disk-full`: 화면은 재시도하지 않고 디스크 부족 문구로 초안·첨부를 돌려준다).
        //  사전 예비를 두지 않으므로(`upload-verdicts.ts`) 이것이 디스크 부족의 신호다. 롤백은 위에서 끝났다(받은 앞 조각은 그대로).
        //  `drained` = 이 실패 응답엔 조기 거절의 연결 처리(멈춤·닫기)를 하지 말라는 표시다 — 남은 본문은 위에서 마저 받았거나 연결이 이미 끝났다.
        if (!ac.signal.aborted && errCode(err) === "ENOSPC") return { ok: false as const, status: 507, code: "disk-full", drained: true as const };
        return { ok: false as const, failed: true as const };
      } finally {
        e.writer = undefined;
        this.activePuts--;
        finish();
      }
    });
  }

  /** 열린 항목을 지운다 — 쓰기 중이면 중단시키고 소유자의 롤백·해제를 기다린 뒤. `released` 면 묘비, `expired`(TTL)면 소멸. */
  #remove(e: OpenEntry, outcome: "released" | "expired"): Promise<void> {
    if (e.removal !== undefined) return e.removal;
    const p = this.op(async (dir) => {
      if (e.writer !== undefined) {
        e.writer.ac.abort();
        await e.writer.done;
      }
      await removePath(path.join(dir, `${e.id}.part`), { force: true }).catch((err: unknown) => {
        console.warn(`[http-bridge] uploads: 조각 파일 삭제 실패 ${e.id} (${errCode(err)}) — 항목은 닫는다(파일은 인스턴스 폴더와 함께 회수)`);
      });
      if (outcome === "released") this.#tomb(e.id, "released");
      else this.open.delete(e.id);
    }).catch((err: unknown) => {
      e.removal = undefined;
      if (!(err instanceof InstanceClosedError)) throw err;
    });
    e.removal = p;
    return p;
  }

  /** release — id 별 **관측만**(설계 §2-5 표). */
  async release(ids: readonly string[]): Promise<Record<string, ReleaseObservation>> {
    const observe = async (id: string): Promise<ReleaseObservation> => {
      const t = this.tombs.get(id);
      if (t !== undefined) return t.state;
      const e = this.open.get(id);
      if (e === undefined) return "unknown";
      if (e.state === "moving") return "busy";
      await this.#remove(e, "released");
      return this.tombs.get(id)?.state ?? "unknown";
    };
    const results = await Promise.all(ids.map(observe));
    const out: Record<string, ReleaseObservation> = {};
    ids.forEach((id, i) => { out[id] = results[i]!; });
    return out;
  }

  /** 확정 판정 + `moving` 표시 — **같은 동기 구간**(await 없음). */
  claim(ids: readonly string[], threadKey: string):
    | { ok: true; entries: OpenEntry[] }
    | { ok: false; status: number; code: string } {
    const v = commitVerdict(ids, (id) => this.view(id), threadKey);
    if (!v.ok) return v;
    const entries = ids.map((id) => this.open.get(id)!);
    for (const e of entries) e.state = "moving";
    return { ok: true, entries };
  }

  /**
   * 이동 — 인스턴스 폴더의 `<id>.part` → 첨부 폴더(같은 볼륨 rename). 하나라도 실패하면 옮긴 것을 되돌리고,
   *  복귀 상태는 **원본 유무**로 정한다(있으면 `ready`, 없으면 `broken` 묘비 — 설계 R7 결함 2).
   */
  async move(entries: readonly OpenEntry[]): Promise<{ ok: true; attachments: Attachment[] } | { ok: false }> {
    try {
      return await this.op(async (dir) => {
        const moved: Array<{ e: OpenEntry; src: string; dest: string }> = [];
        try {
          for (const [i, e] of entries.entries()) {
            const src = path.join(dir, `${e.id}.part`);
            const target = inboundAttachmentTarget(this.channel, e.filename, e.mimeType);
            await fs.mkdir(target.dir, { recursive: true });
            await renameFile(src, target.abs);
            moved.push({ e, src, dest: target.abs });
            await uploadTestHooks.afterMove?.(i);
          }
        } catch (err) {
          console.warn(`[http-bridge] uploads: 확정 이동 실패 ${moved.length}/${entries.length} (${errCode(err)}) — 되돌립니다`);
          for (const m of [...moved].reverse()) {
            await renameFile(m.dest, m.src).catch((re: unknown) => {
              console.warn(`[http-bridge] uploads: 되돌림 실패 ${m.e.id} — 첨부 폴더에 고아로 남음 ${m.dest} (${errCode(re)})`);
            });
          }
          for (const e of entries) {
            const exists = await fs.stat(path.join(dir, `${e.id}.part`)).then((s) => s.isFile(), () => false);
            if (exists) e.state = "ready";
            else this.#tomb(e.id, "broken");
          }
          return { ok: false as const };
        }
        return {
          ok: true as const,
          attachments: moved.map(({ e, dest }) => ({
            kind: attachmentKindOf(e.mimeType),
            mimeType: e.mimeType,
            path: dest,
            filename: e.filename,
            bytes: e.bytes,
          })),
        };
      });
    } catch (err) {
      if (!(err instanceof InstanceClosedError)) throw err;
      for (const e of entries) e.state = "ready";
      return { ok: false };
    }
  }

  /** 넘김 — 핸들러 호출과 **같은 동기 구간**에서. */
  consume(entries: readonly OpenEntry[]): void {
    for (const e of entries) this.#tomb(e.id, "consumed");
  }

  /**
   * 정리 한 주기 — ①자기 Map: TTL 지난 `open`/`ready`(쓰기 중이면 중단 후) ②24시간 지난 묘비
   *  ③스테이징 루트: 은퇴 목록의 폴더는 작업 수 0 일 때만, 남의 pid 폴더는 그 pid 가 `ESRCH` 일 때만.
   *  형식이 다른 항목·자기 폴더·같은 pid 의 목록 밖 폴더는 건드리지 않는다. 실패는 로그만.
   */
  async sweep(): Promise<void> {
    if (this.closed || this.#sweeping) return;
    this.#sweeping = true;
    this.sweeps++;
    try {
      const t = now();
      for (const e of [...this.open.values()]) {
        if ((e.state === "open" || e.state === "ready") && e.removal === undefined && stagingExpired(e.touchedAt, t)) {
          await this.#remove(e, "expired").catch((err: unknown) => {
            console.warn(`[http-bridge] uploads: TTL 정리 실패 ${e.id} (${errCode(err)})`);
          });
        }
      }
      for (const [id, tomb] of this.tombs) if (t - tomb.at > TOMBSTONE_TTL_MS) this.tombs.delete(id);
      await this.#sweepRoot();
    } catch (err) {
      console.warn(`[http-bridge] uploads: 정리 실패 (${errCode(err)}) — 다음 주기에 다시`);
    } finally {
      this.#sweeping = false;
    }
  }

  async #sweepRoot(): Promise<void> {
    const root = stagingRoot();
    let names: string[];
    try {
      names = await fs.readdir(root);
    } catch (e) {
      if (errCode(e) === "ENOENT") names = [];
      else throw e;
    }
    const present = new Set(names);
    for (let i = retired.length - 1; i >= 0; i--) {
      const r = retired[i]!;
      if (r.inst === this || r.inst.ops !== 0) continue;
      if (!present.has(r.name)) { retired.splice(i, 1); continue; }
      try {
        await removePath(path.join(root, r.name), { recursive: true, force: true });
        retired.splice(i, 1);
      } catch (e) {
        console.warn(`[http-bridge] uploads: 은퇴 폴더 삭제 실패 ${r.name} (${errCode(e)}) — 다음 주기에 다시`);
      }
    }
    const listed = new Set(retired.map((r) => r.name));
    for (const name of names) {
      if (!STAGING_DIR_RE.test(name) || name === this.dirName || listed.has(name)) continue;
      if (orphanDirVerdict(name, process.pid, uploadTestHooks.kill ?? process.kill.bind(process)) !== "delete") continue;
      try {
        await removePath(path.join(root, name), { recursive: true, force: true });
        console.log(`[http-bridge] uploads: 죽은 프로세스의 스테이징 폴더 회수 ${name}`);
      } catch (e) {
        console.warn(`[http-bridge] uploads: 고아 폴더 삭제 실패 ${name} (${errCode(e)})`);
      }
    }
  }
}

/** 브리지가 서버를 연 뒤 부른다 — 인스턴스 하나·타이머 하나. */
export const startUploads = (channel: string): UploadInstance => {
  const inst = new UploadInstance(channel);
  inst.start();
  return inst;
};

/** 검사용 — 살아 있는 정리 타이머 수 · 은퇴 목록. */
export const uploadsStateForTest = (): { liveTimers: number; retired: Array<{ name: string; ops: number }> } => ({
  liveTimers,
  retired: retired.map((r) => ({ name: r.name, ops: r.inst.ops })),
});

// ─── 라우트 ─────────────────────────────────────────────────────────────────

const UPLOAD_ID_RE = /^[0-9a-f]{32}$/;

const MESSAGES: Record<string, string> = {
  "invalid-bytes": "bytes must be a positive integer",
  "staging-cross-volume": "upload staging is on a different volume than the attachments folder",
  "too-many-uploads": "too many uploads in progress",
  "staging-quota": "upload staging quota exceeded",
  "disk-unknown": "could not measure free disk space",
  "disk-full": "not enough free disk space",
  "length-required": "Content-Length is required",
  "empty-chunk": "empty chunk",
  "chunk-too-large": "chunk too large",
  "invalid-offset": "invalid offset",
  "upload-gone": "upload not found",
  "chunk-busy": "another write is in progress for this upload",
  "offset-mismatch": "offset does not match the current size",
  "exceeds-declared": "chunk exceeds the declared size",
  "too-many-writes": "too many concurrent uploads",
  "upload-missing": "upload not found",
  "upload-busy": "upload is being attached",
  "upload-incomplete": "upload is not complete",
  "invalid-release": "bootId and ids are required",
  "uploads-unavailable": "uploads are not available",
};

/** 거절 응답 — `{error, code, ...extra}`. 기존 브리지 관례(`prompt-closed`)와 같은 `code` 필드. */
export const writeUploadRejection = (
  res: RouteCtx["res"],
  v: { status: number; code: string; extra?: Record<string, unknown> },
  error?: string,
): void => {
  writeJson(res, v.status, { error: error ?? MESSAGES[v.code] ?? v.code, code: v.code, ...(v.extra ?? {}) });
};

export const handleUploadCreate = async (ctx: RouteCtx): Promise<void> => {
  const { req, res } = ctx;
  const inst = ctx.uploads ?? null;
  if (inst === null) {
    writeUploadRejection(res, { status: 503, code: "uploads-unavailable" });
    return;
  }
  let body: Record<string, unknown>;
  try {
    body = await readJsonBody(req);
  } catch (e) {
    writeJson(res, bodyErrorStatus(e), { error: `invalid body: ${e instanceof Error ? e.message : String(e)}` });
    return;
  }
  const tk = typeof body.threadKey === "string" && body.threadKey.trim() !== "" ? body.threadKey.trim() : undefined;
  const filename = displayFilename(typeof body.filename === "string" ? body.filename : "file");
  const mimeType = typeof body.mimeType === "string" && body.mimeType !== "" ? body.mimeType : "application/octet-stream";
  let r: Awaited<ReturnType<UploadInstance["create"]>>;
  try {
    r = await inst.create({ threadKey: resolveSessionId(ctx.channelName, tk, tk), filename, mimeType, bytes: body.bytes });
  } catch (e) {
    if (e instanceof InstanceClosedError) {
      writeUploadRejection(res, { status: 503, code: "uploads-unavailable" });
      return;
    }
    throw e;
  }
  if (!r.ok) {
    writeUploadRejection(
      res,
      r,
      r.code === "file-too-large" ? translate("srv.attach.fileTooBig", { name: filename, mb: STAGED_FILE_MAX / 1024 / 1024 }) : undefined,
    );
    return;
  }
  writeJson(res, 200, { uploadId: r.uploadId, chunkBytes: CHUNK_BYTES, bootId: inst.bootId });
};

const parseNonNegInt = (raw: string | null | undefined): number | undefined =>
  raw !== null && raw !== undefined && /^\d+$/.test(raw) ? Number(raw) : undefined;

export const handleUploadChunk = async (ctx: RouteCtx): Promise<void> => {
  const { req, res, url } = ctx;
  const inst = ctx.uploads ?? null;
  const id = ctx.pathname.slice("/uploads/".length);
  // 거절은 본문을 받지 않는다 — 소켓에 남은 본문이 다음 요청을 깨지 않게 닫는다(http-body 관례).
  const reject = (v: { status: number; code: string; extra?: Record<string, unknown> }): void => {
    req.pause();
    res.setHeader("Connection", "close");
    writeUploadRejection(res, v);
  };
  if (inst === null || !UPLOAD_ID_RE.test(id)) {
    reject({ status: 404, code: "upload-gone" });
    return;
  }
  const r = await inst
    .chunk(id, parseNonNegInt(url.searchParams.get("offset")), parseNonNegInt(req.headers["content-length"]), req)
    .catch((e: unknown) => {
      if (e instanceof InstanceClosedError) return { ok: false as const, status: 404, code: "upload-gone" };
      throw e;
    });
  if (r.ok) {
    writeJson(res, 200, { size: r.size });
    return;
  }
  if ("failed" in r) {
    // 쓰는 도중 실패 — 롤백은 끝났다. 그사이 release·TTL·종료로 사라졌으면 «없음», 아니면 내부 오류(재시도 대상).
    if (res.destroyed) return;
    const cur = inst.view(id);
    const gone = inst.closed || cur === undefined || cur.state !== "open" || cur.removing === true;
    // 중단이면 요청은 이미 끊겼고, 그 밖이면 조각 쓰기가 남은 본문을 마저 받았다 — 멈추거나 닫지 않는다(응답이 닿게).
    if (gone) writeUploadRejection(res, { status: 404, code: "upload-gone" });
    else writeJson(res, 500, { error: "internal error" });
    return;
  }
  if ("drained" in r && r.drained === true) {
    writeUploadRejection(res, r);
    return;
  }
  reject(r);
};

export const handleUploadRelease = async (ctx: RouteCtx): Promise<void> => {
  const { req, res } = ctx;
  const inst = ctx.uploads ?? null;
  if (inst === null) {
    writeUploadRejection(res, { status: 503, code: "uploads-unavailable" });
    return;
  }
  let body: Record<string, unknown>;
  try {
    body = await readJsonBody(req);
  } catch (e) {
    writeJson(res, bodyErrorStatus(e), { error: `invalid body: ${e instanceof Error ? e.message : String(e)}` });
    return;
  }
  const ids = body.ids;
  if (
    typeof body.bootId !== "string" ||
    !Array.isArray(ids) ||
    ids.length > ATTACH_MAX_COUNT ||
    !ids.every((x) => typeof x === "string" && x !== "")
  ) {
    writeUploadRejection(res, { status: 400, code: "invalid-release" });
    return;
  }
  const results = await inst.release([...new Set(ids as string[])]);
  writeJson(res, 200, { boot: body.bootId === inst.bootId ? "same" : "changed", results });
};
