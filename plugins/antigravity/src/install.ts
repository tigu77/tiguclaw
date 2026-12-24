/**
 * 구글 공식 배포본의 `agy` 를 받아 사용자 폴더에 둔다 — 사용자가 연결을 누른 뒤에만(2026-12-23,
 * `docs/decisions/2026-12-23-gemini-connect-from-dashboard.md` 3절).
 *
 * 공식 설치 스크립트와 같은 매니페스트·자리를 쓰되, 셸 설정을 고치는 마지막 단계(`agy install`)는 하지 않는다. 이미 있는 파일은 덮지 않는다.
 */
import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { chmodSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync } from "node:fs";
import { open } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

const execFileP = promisify(execFile);
const MANIFESTS = "https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests/";
const FILES = "https://storage.googleapis.com/antigravity-public/";
/** 구글의 Apple 개발자 팀 — 공식 배포본에서 확인(1.6.3). */
const SIGNED_BY = '=anchor apple generic and certificate leaf[subject.OU] = "EQHXZ8M8AV"';
const TMP_PREFIX = ".tiguclaw-agy-";
const MAX_BYTES = 1024 ** 3;
const IDLE_MS = 60_000;

/** 사용자에게 보일 문장(카탈로그 키)을 든 실패. */
export class Problem extends Error {
  constructor(readonly key: string, readonly vars: Record<string, string> = {}, readonly command?: string, readonly said?: string) {
    super(key);
  }
}

export interface Machine {
  platform: NodeJS.Platform;
  arch: string;
  /** 정적 libc(Alpine 등) — 공식 배포본이 없다. */
  musl: boolean;
  codesign: string;
}
export const thisMachine = (): Machine => ({
  platform: process.platform,
  arch: process.arch,
  musl: process.platform === "linux" && (process.report.getReport() as { header?: { glibcVersionRuntime?: string } }).header?.glibcVersionRuntime === undefined,
  codesign: "/usr/bin/codesign",
});

export const installDir = (m: Pick<Machine, "platform">): string =>
  m.platform === "win32"
    ? path.join(process.env.LOCALAPPDATA ?? path.join(os.homedir(), "AppData", "Local"), "agy", "bin")
    : path.join(os.homedir(), ".local", "bin");

/** 공식 매니페스트의 이름 — 배포본이 없는 조합이면 undefined. */
export const releaseName = (m: Machine): string | undefined => {
  const osName = ({ darwin: "darwin", linux: "linux", win32: "windows" } as Record<string, string>)[m.platform];
  const arch = ({ arm64: "arm64", x64: "amd64" } as Record<string, string>)[m.arch];
  return osName === undefined || arch === undefined || m.musl ? undefined : `${osName}_${arch}`;
};

const download = async (fetchFn: typeof fetch, url: string, file: string, signal: AbortSignal, onPercent: (n: number) => void): Promise<string> => {
  const idle = new AbortController();
  let timer = setTimeout(() => idle.abort(), IDLE_MS);
  const out = await open(file, "wx", 0o600);
  try {
    const res = await fetchFn(url, { signal: AbortSignal.any([signal, idle.signal]) });
    if (!res.ok || res.body === null) throw new Problem("srv.agy.downloadFailed");
    const total = Number(res.headers.get("content-length"));
    const hash = createHash("sha512");
    let size = 0;
    for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
      clearTimeout(timer);
      timer = setTimeout(() => idle.abort(), IDLE_MS);
      size += chunk.byteLength;
      if (size > MAX_BYTES) throw new Problem("srv.agy.downloadFailed");
      hash.update(chunk);
      await out.writeFile(chunk);
      if (total > 0) onPercent(Math.min(100, Math.floor((size / total) * 100)));
    }
    return hash.digest("hex");
  } finally {
    clearTimeout(timer);
    await out.close();
  }
};

/** 받아서 확인하고 놓는다. 실패하면 남기는 것이 없다. 돌려주는 값은 실행 파일의 절대 경로. */
export const installAgy = async (o: {
  fetch: typeof fetch; machine: Machine; signal: AbortSignal; onStep: (key: "srv.agy.step.download" | "srv.agy.step.verify", percent?: number) => void;
}): Promise<string> => {
  const { machine: m } = o;
  const dir = installDir(m);
  const target = path.join(dir, m.platform === "win32" ? "agy.exe" : "agy");
  const name = releaseName(m);
  if (name === undefined) throw new Problem("srv.agy.noRelease");
  // 여기까지 왔으면 쓸 수 있는 agy 를 못 찾은 것이다 — 그 자리에 무언가(끊어진 링크 포함) 있으면 사용자의 것이라 손대지 않는다.
  if (lstatSync(target, { throwIfNoEntry: false }) !== undefined) throw new Problem("srv.agy.occupied", { file: target });

  let tmp: string | undefined;
  try {
    mkdirSync(dir, { recursive: true });
    // 데몬이 죽어 남은 임시 폴더 — 지금 도는 다른 설치의 것은 아닌 오래된 것만.
    for (const n of readdirSync(dir)) {
      const old = path.join(dir, n);
      if (n.startsWith(TMP_PREFIX) && Date.now() - (lstatSync(old, { throwIfNoEntry: false })?.mtimeMs ?? Date.now()) > 3_600_000) rmSync(old, { recursive: true, force: true });
    }
    tmp = mkdtempSync(path.join(dir, TMP_PREFIX));
    o.onStep("srv.agy.step.download", 0);
    const res = await o.fetch(`${MANIFESTS}${name}.json`, { signal: AbortSignal.any([o.signal, AbortSignal.timeout(30_000)]) });
    const manifest = (res.ok ? await res.json() : {}) as { url?: unknown; sha512?: unknown };
    const { url, sha512 } = manifest;
    if (typeof url !== "string" || !new URL(url).href.startsWith(FILES) || typeof sha512 !== "string" || !/^[0-9a-f]{128}$/i.test(sha512)) throw new Problem("srv.agy.downloadFailed");
    const got = path.join(tmp, `download-${randomUUID()}`);
    const sum = await download(o.fetch, url, got, o.signal, (n) => o.onStep("srv.agy.step.download", n));
    o.onStep("srv.agy.step.verify");
    if (sum !== sha512.toLowerCase()) throw new Problem("srv.agy.verifyFailed");
    let ready = got;
    if (m.platform !== "win32") {
      await execFileP("tar", ["-xzf", got, "-C", tmp, "antigravity"], { signal: o.signal, timeout: 120_000 }).catch(() => { throw new Problem("srv.agy.verifyFailed"); });
      ready = path.join(tmp, "antigravity");
      if (!lstatSync(ready).isFile()) throw new Problem("srv.agy.verifyFailed");
      if (m.platform === "darwin") await execFileP(m.codesign, ["--verify", "--strict", "-R", SIGNED_BY, ready], { signal: o.signal, timeout: 120_000 }).catch(() => { throw new Problem("srv.agy.verifyFailed"); });
      chmodSync(ready, 0o755);
    }
    o.signal.throwIfAborted();
    linkSync(ready, target); // 그사이 생긴 파일이 있으면 실패한다 — 덮지 않는다.
    if (!statSync(target).isFile()) throw new Problem("srv.agy.verifyFailed");
    return target;
  } catch (e) {
    if (o.signal.aborted || e instanceof Problem) throw e;
    const code = (e as NodeJS.ErrnoException).code;
    if (code === "EEXIST") throw new Problem("srv.agy.occupied", { file: target });
    if (code === "ENOSPC" || code === "EDQUOT") throw new Problem("srv.agy.noSpace", { dir });
    if (code === "EACCES" || code === "EPERM" || code === "EROFS" || code === "ENOTDIR" || code === "ENOTSUP") throw new Problem("srv.agy.noWrite", { dir });
    throw new Problem("srv.agy.downloadFailed");
  } finally {
    if (tmp !== undefined) rmSync(tmp, { recursive: true, force: true });
  }
};
