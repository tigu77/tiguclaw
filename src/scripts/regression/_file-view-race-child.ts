/**
 * `file-view-current-file` 의 자식 프로세스 — **검사와 읽기 사이 경합**을 진짜 라우트 함수에 주입한다(아스트라 10-21 재현 그대로).
 *
 * ★자식으로 도는 이유: 내장 `fs/promises.open` 을 잠시 갈아 끼운다 — 같은 프로세스의 다른 검사에 새면 안 된다.
 * 주입 순서(`open` 을 감싼다):
 *   · `swapBefore` — 열기 **직전** 대상을 비밀 파일(밖의 `.env`)을 가리키는 심링크로 바꾼다
 *   · `swapAfter`  — 연 **직후** 같은 교체(연 것은 원래 파일, 경로는 밖)
 *   · `replaceAfter` — 연 직후 같은 이름의 **다른 파일**로 바꾼다(경로 판정은 통과 · 파일이 다르다)
 *   · `growOnRead` — 첫 읽기 직전 같은 파일을 2MB+1 로 키운다(연 뒤 커짐 — 상한+1 까지만 읽어야 한다)
 *   · `growPart` — 같은 성장인데 `offset=0` 으로 나눠 읽는다(2026-12-29) — 한 부분만 준다
 *   · `none` — 정상
 *   · `pathDevDiffers` — 정상 파일인데 **경로 stat** 이 장치 번호를 다르게 낸다(2026-12-09 집 Windows Node 22.14 실측: 경로 `dev=0`, 핸들은 실제 값).
 *     파일 신원은 연 파일과 같은 방법(핸들)으로 재야 한다 — 200
 *   · `identityUnavailable` — 연 뒤 그 경로의 파일 신원을 잴 수 없다(다시 열기 실패) — 확인 못 하면 409
 *   · `otherDevice` — 그 경로의 파일이 파일 번호는 같고 장치 번호만 다르다(다른 볼륨의 같은 번호) — 409
 * 결과를 마지막 줄 JSON 으로 낸다. 교체용 **파일** symlink 를 이 환경이 거부하면(무권한 Windows) 그 모드만 `{ skipped: 사유 }` —
 * 판정은 `_test-links.mjs` 의 `linkFile` 하나(같은 조건을 여기 복사하지 않는다).
 */
import fs from "node:fs";
import fsp from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";

const MODES = ["none", "swapBefore", "swapAfter", "replaceAfter", "growOnRead", "growPart", "pathDevDiffers", "identityUnavailable", "otherDevice"] as const;
const { initStore } = await import("../../store/sessions.js");
const { upsertProject } = await import("../../store/projects.js");
initStore();
const root = fs.realpathSync(fs.mkdtempSync(path.join(tmpdir(), "tiguclaw-regression-fvrace-")));
const outsideDir = fs.realpathSync(fs.mkdtempSync(path.join(tmpdir(), "tiguclaw-regression-fvrace-out-")));
upsertProject({ path: root, name: "regr-fvrace", status: "active" } as never);
const target = path.join(root, "a.txt");
// 범위가 «어떤 경로든» 이 된 뒤(10-21) 경합이 지킬 것은 **비밀 파일**이다 — 교체 대상은 밖의 `.env`.
const outside = path.join(outsideDir, ".env");
fs.writeFileSync(outside, "SYNTHETIC_OUTSIDE");
const links = (await import(new URL("./_test-links.mjs", import.meta.url).href)) as {
  FILE_LINK_NOT_RUN: string;
  linkFile: (target: string, at: string) => true | string;
};
let refused: string | undefined; // 이번 모드에서 파일 symlink 가 거부된 사유
const swapToOutside = (): void => {
  fs.unlinkSync(target);
  const r = links.linkFile(outside, target);
  if (r === true) return;
  refused = `${links.FILE_LINK_NOT_RUN} · ${r}`;
  fs.writeFileSync(target, "small"); // 교체를 못 했다 — 이 모드 결과는 버리고, 라우트는 원래 파일로 끝까지 돌게 둔다
};
const originalOpen = fsp.open;
let mode: (typeof MODES)[number] = "none";
let openHandles = 0; // 라우트가 연 대상 핸들 중 아직 안 닫은 수 — 연 뒤 거절해도 닫아야 한다
let readBytes = 0; // 라우트가 실제로 읽은 양 — «상한+1 까지만» 을 응답 코드가 아니라 읽은 양으로 잰다
fs.writeFileSync(target, "small");
const targetNative = fs.realpathSync.native(target); // 라우트는 디스크의 진짜 이름으로 다시 잰다(Windows 8.3 이름 등)
const isTarget = (p: fs.PathLike | number): boolean => typeof p !== "number" && (String(p) === target || String(p) === targetNative);
(fsp as { open: typeof fsp.open }).open = (async (p: fs.PathLike, ...rest: unknown[]) => {
  if (!isTarget(p)) return (originalOpen as (...a: unknown[]) => Promise<fsp.FileHandle>)(p, ...rest);
  if (mode === "swapBefore") swapToOutside();
  const fh = await (originalOpen as (...a: unknown[]) => Promise<fsp.FileHandle>)(p, ...rest);
  openHandles += 1;
  const close = fh.close.bind(fh);
  (fh as { close: unknown }).close = (() => { openHandles -= 1; return close(); }) as never;
  if (mode === "swapAfter") swapToOutside();
  if (mode === "replaceAfter") { fs.unlinkSync(target); fs.writeFileSync(target, "OTHER_FILE"); }
  if (mode === "growOnRead" || mode === "growPart") {
    const read = fh.read.bind(fh);
    let first = true;
    (fh as { read: unknown }).read = (async (...a: unknown[]) => {
      if (first) { first = false; fs.writeFileSync(target, "x".repeat(3 * 1024 * 1024)); } // 같은 파일(inode)을 상한보다 훨씬 크게 — 읽은 양이 상한+1 에서 멈추는지 보이게
      const r = (await (read as (...x: unknown[]) => Promise<{ bytesRead: number }>)(...a));
      readBytes += r.bytesRead;
      return r;
    }) as never;
  }
  return fh;
}) as typeof fsp.open;
// 경로 기준 동기·비동기 stat 과 다시 열기 — 해당 모드에서만 이 대상에 개입한다. 라우트는 `node:fs` 를 이름공간으로 가져오므로
//  갈아 끼운 뒤 `syncBuiltinESMExports` 로 이름공간에 반영한다(되돌릴 때도).
const originalStatSync = fs.statSync;
const originalStat = fsp.stat;
const originalOpenSync = fs.openSync;
const originalFstatSync = fs.fstatSync;
const originalCloseSync = fs.closeSync;
const devZero = <T>(s: T): T => {
  if (mode === "pathDevDiffers" && s !== undefined && typeof (s as { dev?: unknown }).dev === "bigint") (s as { dev: bigint }).dev = 0n;
  return s;
};
(fs as { statSync: unknown }).statSync = ((p: fs.PathLike, o?: unknown) => {
  const s = (originalStatSync as (...a: unknown[]) => unknown)(p, o);
  return isTarget(p) ? devZero(s) : s;
}) as never;
(fsp as { stat: unknown }).stat = (async (p: fs.PathLike, o?: unknown) => {
  const s = await (originalStat as (...a: unknown[]) => Promise<unknown>)(p, o);
  return isTarget(p) ? devZero(s) : s;
}) as never;
const targetFds = new Set<number>();
let reopenFlags: unknown[] = []; // 대상 경로를 다시 연 플래그 — 다시 열기도 FIFO 에 매달리지 않아야 한다(O_NONBLOCK 이 있는 플랫폼)
(fs as { openSync: unknown }).openSync = ((p: fs.PathLike, ...rest: unknown[]) => {
  if (isTarget(p)) reopenFlags.push(rest[0]);
  if (mode === "identityUnavailable" && isTarget(p)) throw Object.assign(new Error("EACCES: synthetic identity probe refusal"), { code: "EACCES" });
  const fd = (originalOpenSync as (...a: unknown[]) => number)(p, ...rest);
  if (isTarget(p)) targetFds.add(fd);
  return fd;
}) as never;
(fs as { fstatSync: unknown }).fstatSync = ((fd: number, o?: unknown) => {
  const s = (originalFstatSync as (...a: unknown[]) => unknown)(fd, o);
  if (mode === "otherDevice" && targetFds.has(fd) && typeof (s as { dev?: unknown }).dev === "bigint") (s as { dev: bigint }).dev += 1n;
  return s;
}) as never;
(fs as { closeSync: unknown }).closeSync = ((fd: number) => {
  targetFds.delete(fd);
  return originalCloseSync(fd);
}) as never;
syncBuiltinESMExports();
// plugins/ 를 문자 그대로 import 하지 않는다(build 경계 — `src-stays-inside-src`). 다른 회귀의 `loadPluginModule` 과 같은 방식.
const { handleFileView, handleFileDownload } = (await import(new URL("../../../plugins/http-bridge/routes-files.ts", import.meta.url).href)) as {
  handleFileView: (c: unknown) => Promise<void>;
  handleFileDownload: (c: unknown) => Promise<void>;
};
const out: Record<string, { status: number; bytes?: number; outside: boolean; other: boolean; leftOpen?: number; download?: number; readBytes?: number; next?: number; reopens?: number; reopenNonBlocking?: boolean } | { skipped: string }> = {};
const NONBLOCK = fs.constants.O_NONBLOCK;
try {
  for (const m of MODES) {
    fs.rmSync(target, { force: true });
    fs.writeFileSync(target, "small");
    mode = m;
    readBytes = 0;
    refused = undefined;
    openHandles = 0;
    reopenFlags = [];
    const res = { status: 0, body: "", writeHead(s: number) { res.status = s; return res; }, setHeader() {}, end(b?: string) { res.body = b ?? ""; } };
    await handleFileView({ res, url: new URL("http://x/file-view?path=" + encodeURIComponent(target) + (m === "growPart" ? "&offset=0" : "")) } as never);
    const d = JSON.parse(res.body || "{}") as { content?: string; next?: number };
    // 같은 교체를 받기(`/file-download`)에도 — 거절돼야 하는 모드만(정상 받기는 `file-actions-server` 가 진짜 HTTP 로 본다).
    let download: number | undefined;
    if (refused === undefined && (m === "swapBefore" || m === "swapAfter" || m === "replaceAfter")) {
      fs.rmSync(target, { force: true });
      fs.writeFileSync(target, "small");
      const dres = { status: 0, writeHead(s: number) { dres.status = s; return dres; }, setHeader() {}, end() {}, destroy() {} };
      await handleFileDownload({ res: dres, url: new URL("http://x/file-download?path=" + encodeURIComponent(target)) } as never);
      download = dres.status;
    }
    out[m] = refused !== undefined ? { skipped: refused } : { status: res.status, bytes: d.content?.length, outside: d.content === "SYNTHETIC_OUTSIDE", other: d.content === "OTHER_FILE", leftOpen: openHandles, download, ...(m === "growOnRead" || m === "growPart" ? { readBytes, next: d.next } : {}),
      ...(m === "none" ? { reopens: reopenFlags.length, reopenNonBlocking: reopenFlags.every((f) => typeof NONBLOCK !== "number" || (typeof f === "number" && (f & NONBLOCK) !== 0)) } : {}) };
  }
} finally {
  (fsp as { open: typeof fsp.open }).open = originalOpen;
  (fsp as { stat: unknown }).stat = originalStat;
  (fs as { statSync: unknown }).statSync = originalStatSync;
  (fs as { openSync: unknown }).openSync = originalOpenSync;
  (fs as { fstatSync: unknown }).fstatSync = originalFstatSync;
  (fs as { closeSync: unknown }).closeSync = originalCloseSync;
  syncBuiltinESMExports();
  fs.rmSync(root, { recursive: true, force: true });
  fs.rmSync(outsideDir, { recursive: true, force: true });
}
console.log(JSON.stringify(out));
