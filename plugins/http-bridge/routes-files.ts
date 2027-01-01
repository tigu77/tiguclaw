/**
 * **파일 라우트** — 첨부 서빙 · 전사 · 경로 열기.
 *
 * ★`/open-path` 가 크다(299줄) — 사용자 머신의 파일·폴더를 여는 자리라 **경로 검증**이
 *  대부분이다. 열어주는 것보다 안 열어주는 판정이 길다.
 * ★`/attachments/` 는 프리픽스 라우트다(그 아래 임의 경로).
 */
import * as nodeFs from "node:fs";
import { systemOpener } from "../../src/core/onboard-ready.js";
import { NoDisplayError, defaultBrowserApp, launchFile, openFolder, openHomeDirectory, openInBrowser, openTarget } from "../../src/core/open-home-directory.js";

import crypto from "node:crypto";
import { resolveTranscriptionProvider } from "../../src/core/llm-runtime/transcription/index.js";
import { translate } from "../../src/core/i18n.js";
import { writeJson } from "../../src/core/net/write-json.js";
import { getPaths } from "../../src/core/paths.js";
import { listProjects } from "../../src/store/projects.js";
import { ATTACH_MAX_FILE_BYTES, AUDIO_EXT_BY_MIME, CONTENT_TYPE_BY_EXT, TAB_TYPE_BY_EXT, contentDispositionFor } from "./attachments.js";
import { BODY_LIMIT_AUDIO, readJsonBody, bodyErrorStatus, writeInternalError } from "./http-body.js";
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import { pipeline } from "node:stream/promises";
import nodePath from "node:path";
import path from "node:path";
import type { RouteCtx } from "./route-ctx.js";

export const handleHomeDirectory = async (ctx: RouteCtx): Promise<void> => {
  writeJson(ctx.res, 200, { path: getPaths().home });
};

export const handleOpenHome = async (ctx: RouteCtx): Promise<void> => {
  try {
    await openHomeDirectory();
    writeJson(ctx.res, 200, { ok: true });
  } catch {
    writeJson(ctx.res, 500, { error: "Home folder open request failed" });
  }
};

/**
 * `GET /plugin-icon?name=<플러그인>` — 그 플러그인이 선언한 아이콘 파일.
 *
 * ★선언이 없거나 파일이 없으면 **404** 다. 화면은 그때 기본 아이콘을 그린다(사용자 지정:
 *  *"비어있으면 그냥 기본 아이콘으로"*). 여기서 기본 아이콘을 대신 내보내지 않는다 —
 *  그러면 «선언했는데 파일이 없다» 와 «선언을 안 했다» 가 화면에서 구분이 안 된다.
 *
 * ★안전은 셋으로 막는다:
 *  ① 매니페스트 파서가 `..`·절대경로·비래스터를 **애초에 안 담는다**
 *  ② 여기서 심링크를 풀고 **플러그인 폴더 안인지 다시 검사**한다(첨부 서빙이 심링크로
 *    한 번 뚫린 전례가 있다 — 같은 엄격도로 맞춘다)
 *  ③ 확장자에서 content-type 을 **고정 표**로 정한다(파일이 이름을 정하게 두지 않는다)
 */
export const handlePluginIcon = async (ctx: RouteCtx): Promise<void> => {
  const { res, url } = ctx;
  const name = (url.searchParams.get("name") ?? "").trim();
  // 자리는 둘(번들 + 홈) — `routes-inventory` 의 설정 쓰기가 쓰는 그 조회와 같은 모양이다.
  const { scanPluginManifests } = await import("../../src/core/plugins/loader.js");
  const { appRoot, getPaths } = await import("../../src/core/paths.js");
  const found = (
    await Promise.all(
      [path.join(appRoot(), "plugins"), getPaths().commonPlugins].map((root) =>
        scanPluginManifests(root),
      ),
    )
  )
    .flat()
    .find((x) => x.manifest.name === name);
  const icon = found?.manifest.meta?.icon;
  if (found === undefined || typeof icon !== "string" || icon === "") {
    writeJson(res, 404, { error: "no icon" });
    return;
  }
  const abs = path.resolve(found.pluginDir, icon);
  let real: string;
  let realDir: string;
  try {
    real = nodeFs.realpathSync(abs);
    realDir = nodeFs.realpathSync(found.pluginDir);
  } catch {
    writeJson(res, 404, { error: "not found" });
    return;
  }
  if (real !== realDir && !real.startsWith(realDir + path.sep)) {
    writeJson(res, 403, { error: "outside plugin dir" });
    return;
  }
  const type = real.toLowerCase().endsWith(".webp") ? "image/webp" : "image/png";
  let bytes: Buffer;
  try {
    bytes = nodeFs.readFileSync(real);
  } catch {
    writeJson(res, 404, { error: "not found" });
    return;
  }
  res.writeHead(200, {
    "Content-Type": type,
    "Content-Length": String(bytes.length),
    // 아이콘은 자주 안 바뀐다 — 매 렌더마다 다시 받지 않게. 바뀌면 새로고침으로 족하다.
    "Cache-Control": "private, max-age=300",
  });
  res.end(bytes);
};

/**
 * 첨부 상대 주소 → **첨부 폴더 안의 실제 파일 경로**. 서빙(`/attachments/`)과 파일 대상 해석(`resolveFileTarget`)이 같은 판정을 쓴다.
 *  폴더와 파일을 **같은 방법**(`realpath`)으로 풀어 견준다 — 한쪽만 다르게 풀면 대소문자·짧은 이름 별칭에서 정상 파일이 밖으로 보인다.
 */
const resolveAttachment = (
  rel: string,
  realpath: (p: string) => string,
): { abs: string; real: string } | { status: 403 | 404 } => {
  const dir = getPaths().attachmentsDir;
  const abs = path.resolve(dir, rel);
  // ★**심링크를 풀고 다시 검사한다** (2026-08-17, 전체검토 C-L1 실증).
  //  `path.resolve` + 접두 비교는 `..` 는 막지만 **심링크는 못 막는다** — 첨부
  //  디렉터리 안의 링크 하나로 홈 밖 파일이 200 으로 나갔다(실측:
  //  `GET /attachments/link.txt` → 홈 밖 파일 내용, 로그 0줄).
  //  ★같은 파일의 `/open-path` 는 이미 `realpathSync` 로 풀고 다시 검사하며 회귀가
  //   그걸 강제한다(`open-path-safety`). 두 경로가 같은 파일 안에서 비대칭이었고
  //   하필 **파일 내용을 밖으로 내보내는 쪽**이 약했다 — 엄격도를 맞춘다.
  //  ★없는 파일은 realpath 가 throw 한다 → 404 로.
  let real: string;
  try {
    real = realpath(abs);
  } catch {
    return { status: 404 };
  }
  const realDir = ((): string => {
    try {
      return realpath(dir);
    } catch {
      return dir;
    }
  })();
  if (!(real === realDir || real.startsWith(realDir + path.sep))) return { status: 403 };
  return { abs, real };
};

export const handleAttachmentServe = async (ctx: RouteCtx): Promise<void> => {
  const { res, pathname, url } = ctx;
  try {
    let rel: string;
    try {
      rel = decodeURIComponent(pathname.slice("/attachments/".length));
    } catch {
      // 잘못된 퍼센트 인코딩 — 기존 응답(500 «URI malformed»)을 고정 문구로 유지한다(2026-11-28, CodeQL #28).
      writeJson(res, 500, { error: "URI malformed" });
      return;
    }
    const found = resolveAttachment(rel, nodeFs.realpathSync);
    if ("status" in found) {
      writeJson(res, found.status, { error: found.status === 403 ? "forbidden" : "not found" });
      return;
    }
    const { abs, real } = found;
    // ★통째로 읽지 않는다(2026-12-12, 대용량 첨부 설계 §2-3) — 열린 핸들 하나로 크기를 재고 스트림으로 보낸다.
    //  열기·크기 재기에 실패하거나 파일이 아니면 종전 `readFile` 실패와 같은 404.
    const fh = await fs.open(real, "r").catch(() => null);
    const st = fh === null ? null : await fh.stat().catch(() => null);
    if (fh === null || st === null || !st.isFile()) {
      await fh?.close().catch(() => {});
      writeJson(res, 404, { error: "not found" });
      return;
    }
    const ext = path.extname(real).replace(/^\./, "").toLowerCase();
    const ctype = CONTENT_TYPE_BY_EXT[ext] ?? "application/octet-stream";
    // ★inline 실행 차단 3종 (2026-07-31 전체검토 P0):
    //  ①nosniff — 브라우저가 내용을 보고 타입을 추측(sniff)해 HTML/SVG 로 실행하는 것 차단.
    //  ②알려진 안전 타입이 아니면 `attachment` — 다운로드로만 열리고 렌더되지 않는다.
    //  ③CSP sandbox — 혹시 렌더돼도 스크립트·같은 오리진 권한이 없다.
    const inlineSafe = CONTENT_TYPE_BY_EXT[ext] !== undefined;
    // 받는 이름 — 화면이 원래 이름을 `?name=` 으로 싣는다(저장 이름은 해시라). `download=1` 이면 안전한 형식도 저장으로.
    const wanted = url.searchParams.get("name") ?? "";
    const asDownload = url.searchParams.get("download") === "1" || !inlineSafe;
    const disposition =
      asDownload || wanted !== ""
        ? contentDispositionFor(asDownload ? "attachment" : "inline", wanted, path.basename(abs))
        : undefined;
    try {
      res.writeHead(200, {
        "Content-Type": ctype,
        "X-Content-Type-Options": "nosniff",
        "Content-Security-Policy": "sandbox; default-src 'none'; img-src 'self' data:",
        ...(disposition !== undefined ? { "Content-Disposition": disposition } : {}),
        "Cache-Control": "private, max-age=86400",
        "Content-Length": st.size,
      });
    } catch (e) {
      await fh.close().catch(() => {});
      throw e;
    }
    // 헤더가 나간 뒤의 읽기 실패·연결 끊김은 500 을 다시 쓸 수 없다 — `pipeline` 이 양쪽 스트림을 파기해 응답이 끊기고
    //  핸들도 읽기 스트림이 닫는다. 여기서 더 할 일은 없다.
    await pipeline(fh.createReadStream(), res).catch(() => {});
  } catch (e) {
    writeInternalError(res, "/attachments", e);
  }
  return;
};

export const handleTranscribe = async (ctx: RouteCtx): Promise<void> => {
  const { req, res } = ctx;
  let tbody: Record<string, unknown>;
  try {
    // 오디오(base64)가 오는 경로 — 상한은 파일당 첨부 한도에서 유도된다.
    tbody = await readJsonBody(req, BODY_LIMIT_AUDIO);
  } catch (e) {
    const m = e instanceof Error ? e.message : String(e);
    writeJson(res, bodyErrorStatus(e), { error: `invalid body: ${m}` });
    return;
  }
  const dataBase64 = typeof tbody.dataBase64 === "string" ? tbody.dataBase64 : "";
  const mimeRaw =
    typeof tbody.mimeType === "string" && tbody.mimeType !== ""
      ? tbody.mimeType
      : "audio/webm";
  if (dataBase64 === "") {
    writeJson(res, 400, { error: "dataBase64 required" });
    return;
  }
  const buf = Buffer.from(dataBase64, "base64");
  if (buf.length === 0) {
    writeJson(res, 400, { error: translate("srv.transcribe.empty") });
    return;
  }
  if (buf.length > ATTACH_MAX_FILE_BYTES) {
    writeJson(res, 400, {
      error: translate("srv.transcribe.tooBig", { mb: ATTACH_MAX_FILE_BYTES / 1024 / 1024 }),
    });
    return;
  }
  // provider 해석은 저장 전에(미설정이면 파일 안 만들고 조기 종료). cwd = 데몬 루트(dev 홈은
  // TIGUCLAW_HOME 이 아닌 settings 레이어가 해석 — loadTranscriptionConfig 가 홈/프로젝트 병합).
  const resolved = resolveTranscriptionProvider(process.cwd());
  if (resolved === null) {
    writeJson(res, 200, {
      error: translate("srv.transcribe.notConfigured"),
    });
    return;
  }
  const mime = (mimeRaw.split(";")[0] ?? "audio/webm").trim();
  const ext = AUDIO_EXT_BY_MIME[mime] ?? "webm";
  const tmpDir = path.join(getPaths().attachmentsDir, "transcribe");
  let tmpPath = "";
  try {
    await fs.mkdir(tmpDir, { recursive: true });
    tmpPath = path.join(
      tmpDir,
      `${crypto.randomBytes(8).toString("hex")}.${ext}`,
    );
    await fs.writeFile(tmpPath, buf);
    const text = await resolved.provider.transcribe({
      filePath: tmpPath,
      mimeType: mime,
      language: resolved.language,
    });
    writeJson(res, 200, { text: text.trim() });
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    console.warn(`[transcribe] 실패 — ${msg}`);
    writeJson(res, 200, { error: translate("srv.transcribe.failed", { msg }) });
  } finally {
    if (tmpPath !== "") {
      try {
        await fs.unlink(tmpPath);
      } catch {
        /* 임시파일 정리 실패 무해(다음 부팅·OS 청소) */
      }
    }
  }
  return;
};

/**
 * 홈의 `workspace/` — 비서가 만든 문서도 기본 앱으로 연다(2026-12-24 정태님 «어 넓히는게 맞지 그건», 설계 §14.2). 홈의 다른 폴더는 아니다.
 *  ★`workspace` 자신은 **풀지 않는다** — 링크로 바뀌어 있으면 그 너머가 통째로 열리므로, 실제 경로가 이 자리 밑인 것만 맞게 둔다.
 */
const workspaceRoot = (): string => {
  const { home, workspace } = getPaths();
  try {
    return nodePath.join(nodeFs.realpathSync.native(home), nodePath.relative(home, workspace));
  } catch {
    return workspace;
  }
};

/**
 * 경로 → **이 컴퓨터의 앱으로 열어도 되는 자리의 실제 경로** — 등록 프로젝트 하위 또는 홈 `workspace/` 하위. 「↗ 열기」와 파일 메뉴·누르기의 «열기» 가 쓴다.
 *  ①심링크 탈출: realpath 로 실제 대상까지 풀고 **다시** 루트 하위인지 본다 ②루트도 실제 경로로 — 양쪽을 같은 기준에 놓는다.
 *  `name` = 디스크가 아는 진짜 이름(`.native`) — 비밀·실행 판정은 이것으로 한다. JS 판 `real` 은 Windows 의 8.3 짧은 이름·끝 점을 적힌 그대로 둔다.
 */
const resolveInOpenRoots = (
  pathIn: string,
): { real: string; name: string; st: import("node:fs").Stats; inProject: boolean } | { status: number; error: string } => {
  const abs = nodePath.resolve(pathIn);
  let real: string;
  try {
    real = nodeFs.realpathSync(abs);
  } catch {
    return { status: 404, error: translate("srv.openPath.notFound") };
  }
  const roots = listProjects().map((p) => {
    const r = nodePath.resolve(p.path);
    try {
      return nodeFs.realpathSync(r);
    } catch {
      return r; // 루트가 사라졌으면 원경로로 비교(어차피 하위도 존재 안 함).
    }
  });
  const under = (r: string): boolean => real === r || real.startsWith(r + nodePath.sep);
  const inProject = roots.some(under);
  if (!inProject && !under(workspaceRoot())) {
    return { status: 403, error: translate("srv.openPath.outside") };
  }
  let name = real;
  try {
    name = nodeFs.realpathSync.native(real);
  } catch {
    /* 최종 이름을 못 주는 드라이브(일부 RAM 디스크) — 폴더 열기까지 막지 않게 `real` 로 판정한다 */
  }
  try {
    return { real, name, st: nodeFs.statSync(real), inProject };
  } catch {
    return { status: 404, error: translate("srv.openPath.notFound") };
  }
};

/** «지금 파일에서 보기» 가 읽을 수 있는 크기 — 관측의 시작 줄 계산과 같은 상한(최악 ~9ms). */
export const FILE_VIEW_MAX_BYTES = 2 * 1024 * 1024;
/** 나눠 줄 때 한 부분의 줄 수 상한 — 거의 빈 줄뿐인 글은 2MB 에 200만 줄이라 브라우저가 놓을 수 있는 높이(약 3,355만 px)를 넘어 뒤쪽 줄이 안 보였다(두 엔진 실측 2026-12-29).
 *  Chrome 은 그 높이를 화면 배율·확대까지 곱한 픽셀로 센다 — 한 줄 18px(`app.css` `.fv-file`) × 18만 줄이면 배율 2 에서 가장 큰 확대(500%)까지 든다. 멈춤과 메모리도 줄 수를 따라간다. */
const FILE_VIEW_MAX_LINES = 180_000;

/**
 * 비밀 파일인가 — 이름이 `.env`·`.env.*` 이거나 경로 조각에 `.git`·`.ssh`·`.aws` 가 있다(2026-10-21 설계 §2.2 · `.ssh`·`.aws` 는 범위를 연 날 더했다).
 *  ★읽기는 내용이 HTTP 로 나간다 — tiguclaw 레포 자신이 프로젝트로 등록돼 있어 `.env`(봇 토큰)가 범위 안이다. 손 목록을 키우지 않는다.
 *  ★**대소문자를 가리지 않는다**(10-21 적대 검토 — macOS·Windows 기본 파일시스템은 `.ENV` 로 `.env` 가 열린다, 실측 200 · 비밀 내용).
 *  이름은 끝의 `/`·`/.` 와 `..` 를 줄여서 본다 — `.env/` 의 마지막 조각은 빈 글자라 폴더 링크가 빠져나갔다(2026-12-29).
 */
export const isSecretPath = (p: string): boolean => {
  const parts = p.toLowerCase().split(/[\\/]+/);
  const at: string[] = [];
  for (const s of parts) {
    if (s === "..") at.pop();
    else if (s !== "" && s !== ".") at.push(s);
  }
  const name = at.pop() ?? "";
  return name === ".env" || name.startsWith(".env.") || parts.includes(".git") || parts.includes(".ssh") || parts.includes(".aws");
};

/** `folder` = 폴더라서 거절했다 — 같은 컴퓨터의 화면이 이것을 보고 폴더 열기로 바꾼다. */
type FileTargetError = { status: number; error: string; folder?: true };
type FileTarget = { entry: string; real: string; st: import("node:fs").Stats };

/**
 * 파일 대상 → 있는 것이고 비밀이 아닌 **진짜 경로**. 종류(파일·폴더)는 가리지 않는다 — 읽는 길은 `resolveFileTarget` 을 쓴다.
 *  대상은 둘뿐이다 — `path`(이 컴퓨터의 절대 경로) · `rel`(대화 첨부 사본). `entry` 는 **여는 이름**(링크를 풀기 전), `real` 은 링크를 푼 진짜 경로다.
 *  비밀 파일은 링크 **전후** 둘 다 본다. 크기·바이너리는 내용을 읽는 쪽(`/file-view`)의 규칙이라 여기 없다.
 */
const resolveTarget = (query: URLSearchParams): FileTargetError | FileTarget => {
  const pathIn = (query.get("path") ?? "").trim();
  const rel = query.get("rel") ?? "";
  if (pathIn !== "" && rel !== "") return { status: 400, error: "path and rel are mutually exclusive" };
  if (rel === "" && !nodePath.isAbsolute(pathIn)) return { status: 400, error: translate("srv.fileView.needAbsolute") };
  if (isSecretPath(rel !== "" ? rel : pathIn)) return { status: 403, error: translate("srv.fileView.secret") };
  // ★`path` 의 범위는 **어떤 경로든**(2026-10-21 정태님 «유저가 풀권한이라 큰 문제가 아니다» — 대시보드에 닿는 사람은 이미 비서에게 아무 파일이나
  //  읽게 할 수 있다). 자리 제한(등록 프로젝트·작업 폴더)은 OS 앱으로 여는 길(`resolveInOpenRoots`)에만 남긴다. 비밀 파일 거절은 유지 — 토큰이 화면에 뜨지 않게.
  //  ★전제: 대시보드에 닿는 사람 = 비서를 마음대로 쓰는 주인. **사용자별 권한이 생기면 이 범위를 그 권한에 묶는다**(정태님 같은 날).
  let found: FileTarget;
  try {
    // ★`.native` — 디스크가 아는 **진짜 이름**을 돌려준다. JS 판은 입력한 대소문자를 그대로 둬(`.ENV` → `.ENV`) 판정이 별칭을 봤다.
    //  Windows 에선 8.3 짧은 이름·끝 점/공백 같은 별칭도 진짜 이름으로 펴진다(최종 경로 이름).
    let entry = pathIn;
    let real: string;
    if (rel !== "") {
      const att = resolveAttachment(rel, nodeFs.realpathSync.native);
      if ("status" in att) {
        return { status: att.status, error: translate(att.status === 403 ? "srv.fileView.outsideAttachments" : "srv.fileView.notFound") };
      }
      entry = att.abs;
      real = att.real;
    } else {
      real = nodeFs.realpathSync.native(pathIn);
    }
    found = { entry, real, st: nodeFs.statSync(real) };
  } catch {
    return { status: 404, error: translate("srv.fileView.notFound") };
  }
  if (isSecretPath(found.real)) return { status: 403, error: translate("srv.fileView.secret") };
  return found;
};

/** 파일 대상 → **읽어도 되는 일반 파일**(2026-12-22) — `/file-view`·`/file-target`·`/file-download`·`/file-open` 이 같은 판정을 쓴다. */
export const resolveFileTarget = (query: URLSearchParams): FileTargetError | FileTarget => {
  const found = resolveTarget(query);
  if ("status" in found || found.st.isFile()) return found;
  if (found.st.isDirectory() && (query.get("rel") ?? "") === "") return { status: 403, error: translate("srv.fileView.folder"), folder: true };
  return { status: 403, error: translate("srv.fileView.notFile") };
};

/**
 * `GET /file-target?path=|rel=` — 파일 메뉴가 비서에게 보내기 **직전**에 묻는 확인(2026-12-22). 진짜 경로와 이름만 주고 **내용은 주지 않는다**.
 *  폴더면 거절에 `folder: true` 만 붙는다(경로·목록 없음).
 */
export const handleFileTarget = async (ctx: RouteCtx): Promise<void> => {
  const found = resolveFileTarget(ctx.url.searchParams);
  if ("status" in found) {
    writeJson(ctx.res, found.status, { error: found.error, ...(found.folder ? { folder: true } : {}) });
    return;
  }
  writeJson(ctx.res, 200, { path: found.real, name: nodePath.basename(found.real) });
};

/**
 * 판정한 파일을 **연다** — 연 파일 = 연 뒤 다시 판정한 그 경로의 파일. `/file-view` 와 `/file-download` 가 같이 쓴다(2026-12-23).
 *  성공하면 핸들은 부른 쪽이 닫는다. 실패면 여기서 닫고 이유만 돌려준다. `version` = 읽기 전에 잰 그 파일의 표식(나눠 읽는 화면이 같은 파일인지 견준다).
 */
const openFileTarget = async (
  judge: () => FileTargetError | FileTarget,
): Promise<FileTargetError | { fh: import("node:fs/promises").FileHandle; real: string; size: number; version: string }> => {
  // ① 열기 전 — 빨리 거절한다(비밀·특수 파일은 열지도 않는다: FIFO 를 열면 요청이 매달린다).
  const before = judge();
  if ("status" in before) return before;
  // ② ★**연 다음에 다시 본다**(아스트라 10-21 경합 — 검사 뒤 읽기 전에 파일이 바뀌면 검사가 읽은 내용에 안 닿았다:
  //  밖을 가리키는 심링크로 교체 → 밖 내용 200 · 5B → 2MB+1 → 200). 계약: **연 파일 = 연 뒤 다시 판정한 그 경로의 파일**
  //  (장치·파일 번호, bigint — Windows 파일 id 가 커서 number 로는 뭉개진다). 크기·종류는 연 파일에서 잰다.
  //  O_NONBLOCK: 그 사이 FIFO 로 바뀌어도 열기가 매달리지 않게(일반 파일엔 효과 없음 · Windows 엔 없다 — 그쪽은 "r").
  const flags = typeof nodeFs.constants.O_NONBLOCK === "number" ? nodeFs.constants.O_RDONLY | nodeFs.constants.O_NONBLOCK : "r";
  let fh: import("node:fs/promises").FileHandle;
  try {
    fh = await fs.open(before.entry, flags);
  } catch {
    return { status: 404, error: translate("srv.fileView.cantOpen") };
  }
  const refuse = async (e: FileTargetError): Promise<FileTargetError> => {
    await fh.close().catch(() => {});
    return e;
  };
  try {
    const opened = await fh.stat({ bigint: true });
    const after = judge();
    if ("status" in after) return await refuse(after);
    // ★그 경로의 파일도 **연 파일과 같은 방법(열린 핸들의 stat)**으로 잰다(2026-12-09 집 Windows 실측 — Node 22.14/libuv 1.49.2 에서
    //  같은 일반 파일이 핸들 stat `dev=2025080768`, 경로 stat `dev=0` · `ino` 같음 → 정상 파일까지 409). 확인 못 하면 409 그대로.
    let atPath: import("node:fs").BigIntStats;
    try {
      const fd = nodeFs.openSync(after.real, flags);
      try {
        atPath = nodeFs.fstatSync(fd, { bigint: true });
      } finally {
        nodeFs.closeSync(fd);
      }
    } catch {
      return await refuse({ status: 409, error: translate("srv.fileView.changing") });
    }
    if (atPath.dev !== opened.dev || atPath.ino !== opened.ino) return await refuse({ status: 409, error: translate("srv.fileView.changing") });
    if (!opened.isFile()) return await refuse({ status: 403, error: translate("srv.fileView.notFile") });
    return { fh, real: after.real, size: Number(opened.size), version: [opened.dev, opened.ino, opened.size, opened.mtimeNs].join(".") };
  } catch {
    return await refuse({ status: 404, error: translate("srv.fileView.cantRead") });
  }
};

/**
 * `GET /file-view?path=<절대경로>` — Edit·Write 카드의 «지금 파일에서 보기»(2026-10-21 설계 v2)와 파일 보기 창. 지금 디스크의 내용을 **읽기만** 한다.
 *  `?rel=<첨부 주소>` 면 대화에 주고받은 첨부 사본을 읽는다(2026-12-22).
 *  `?offset=<바이트>` 면 그 자리부터 한 부분만 준다(2026-12-29) — `{ content, size, version, next }`, 뒤가 없으면 `next` 가 없다. **없으면 언제나 전체**이고
 *  2MB 를 넘으면 거절한다 — 나눠 읽을 줄 모르는 호출자가 앞부분을 전체로 오해하지 않게.
 *  판정 = 대상 규칙(`resolveFileTarget`) + 2MB(한 번에 읽는 양) · NUL 이면 바이너리. 범위는 어떤 경로든(10-21 정태님 — 처음엔 「↗ 열기」와 같은 «등록 프로젝트 하위» 였다).
 *  ★판정은 **열기 전과 연 뒤 두 번**(`openFileTarget`). 아무것도 저장하지 않는다.
 */
export const handleFileView = async (ctx: RouteCtx): Promise<void> => {
  const { res, url } = ctx;
  const asked = url.searchParams.get("offset");
  if (asked !== null && !/^\d{1,15}$/.test(asked)) {
    writeJson(res, 400, { error: "offset must be a non-negative integer" });
    return;
  }
  const offset = Number(asked ?? 0);
  const opened = await openFileTarget(() => {
    const found = resolveFileTarget(url.searchParams);
    if (asked === null && !("status" in found) && found.st.size > FILE_VIEW_MAX_BYTES) return { status: 413, error: translate("srv.fileView.tooBig") };
    return found;
  });
  if ("status" in opened) {
    writeJson(res, opened.status, { error: opened.error });
    return;
  }
  const { fh, size, version } = opened;
  try {
    // 상한+1 바이트까지만 읽는다 — 연 뒤에 커져도 무제한으로 읽지 않는다(크기는 열기 전 판정이 이미 봤고, 그 뒤 커진 것은 여기서 걸린다).
    const buf = Buffer.alloc(FILE_VIEW_MAX_BYTES + 1);
    let n = 0;
    for (;;) {
      const { bytesRead } = await fh.read(buf, n, buf.length - n, offset + n);
      if (bytesRead === 0) break;
      n += bytesRead;
      if (n >= buf.length) break;
    }
    const more = n > FILE_VIEW_MAX_BYTES;
    if (more && asked === null) {
      writeJson(res, 413, { error: translate("srv.fileView.tooBig") });
      return;
    }
    if (n === 0 && offset > 0) { // 앞 부분을 읽은 뒤 파일이 줄었다
      writeJson(res, 409, { error: translate("srv.fileView.changing") });
      return;
    }
    let end = n;
    if (more) {
      // 줄 끝에서 자른다. 줄바꿈이 없으면 상한에서 — 글자(UTF-8, 최대 4바이트) 가운데면 그 글자 앞으로. 깨진 글에서도 3바이트까지만 물러나 언제나 나아간다.
      end = buf.lastIndexOf(10, FILE_VIEW_MAX_BYTES - 1) + 1;
      if (end === 0) {
        end = FILE_VIEW_MAX_BYTES;
        while (end > FILE_VIEW_MAX_BYTES - 3 && (buf[end]! & 0xc0) === 0x80) end -= 1;
      }
    }
    if (asked !== null) {
      for (let i = 0, lines = 0; i < end; i += 1) if (buf[i] === 10 && (lines += 1) === FILE_VIEW_MAX_LINES) end = i + 1;
    }
    const data = buf.subarray(0, end);
    if (data.includes(0)) {
      writeJson(res, 415, { error: translate("srv.fileView.binary") });
      return;
    }
    const content = data.toString("utf8");
    writeJson(res, 200, asked === null ? { content } : { content, size, version, ...(end < n ? { next: offset + end } : {}) });
  } catch {
    writeJson(res, 404, { error: translate("srv.fileView.cantRead") });
  } finally {
    await fh.close().catch(() => {});
  }
};

/**
 * `GET /file-download?path=` — 파일 메뉴의 «다운로드»(2026-12-23 정태님 «응, 그 방식으로 넣어줘»). 지금 디스크의 파일을 **저장용으로만** 내려보낸다.
 *  대상 규칙과 연 뒤 재판정은 `/file-view` 와 같다(크기·바이너리 제한만 없다). 형식을 고르지 않고 언제나 `attachment` — 브라우저 안에서 열리지 않는다.
 *  `check=1` 이면 **열어 보기까지** 하고 내용 없이 답한다 — 화면이 거절 이유를 먼저 보여 주고, 오류 응답이 파일로 저장되지 않게.
 */
export const handleFileDownload = async (ctx: RouteCtx): Promise<void> => {
  const { res, url } = ctx;
  // 거절 응답도 저장하지 않는다 — 대시보드 프록시는 이 헤더가 없으면 하루 캐시를 붙여, 파일이 생긴 뒤에도 옛 거절이 나온다.
  res.setHeader("Cache-Control", "no-store");
  const opened = await openFileTarget(() => resolveFileTarget(url.searchParams));
  if ("status" in opened) {
    writeJson(res, opened.status, { error: opened.error });
    return;
  }
  const { fh, real, size } = opened;
  const name = nodePath.basename(real);
  if (url.searchParams.get("check") === "1") {
    await fh.close().catch(() => {});
    writeJson(res, 200, { name });
    return;
  }
  await sendOpenedFile(res, fh, 200, {
    "Content-Type": "application/octet-stream",
    "X-Content-Type-Options": "nosniff",
    "Content-Security-Policy": "sandbox; default-src 'none'",
    "Content-Disposition": contentDispositionFor("attachment", name, name),
  }, 0, size);
};

/** 연 파일의 `[start, end)` 를 보내고 핸들을 닫는다. */
const sendOpenedFile = async (
  res: import("node:http").ServerResponse,
  fh: import("node:fs/promises").FileHandle,
  status: number,
  headers: Record<string, string>,
  start: number,
  end: number,
): Promise<void> => {
  const length = end - start;
  try {
    res.writeHead(status, { ...headers, "Content-Length": length });
    if (length > 0) {
      // 살아 있는 파일이라 보내는 동안 바뀔 수 있다 — 커진 만큼은 보내지 않고, 줄어 모자라면 아래에서 끊는다(잘린 파일이 «다 받음» 으로 보이지 않게).
      const body = fh.createReadStream({ start, end: end - 1 });
      await pipeline(body, res, { end: false });
      if (body.bytesRead !== length) throw new Error("file shrank while sending");
    }
    res.end();
  } catch {
    res.destroy(); // 헤더가 나간 뒤라 이유를 쓸 수 없다
  } finally {
    await fh.close().catch(() => {});
  }
};

/** `Range: bytes=…` 한 구간 → `[start, end)`. 없거나 여러 구간·모르는 모양이면 null(전체를 보낸다) · 범위 밖이면 "outside". */
export const parseRange = (header: string | undefined, size: number): [number, number] | null | "outside" => {
  const m = /^bytes=(\d*)-(\d*)$/.exec((header ?? "").trim());
  if (m === null || (m[1] === "" && m[2] === "")) return null;
  if (m[1] === "") return size === 0 || Number(m[2]) === 0 ? "outside" : [Math.max(0, size - Number(m[2])), size];
  const start = Number(m[1]);
  if (m[2] !== "" && Number(m[2]) < start) return null;
  return start >= size ? "outside" : [start, m[2] === "" ? size : Math.min(size, Number(m[2]) + 1)];
};

/** 새 탭에서 바로 보여 주는 형식 — 실제 파일의 확장자로 정한다. 없으면 보여 주지 않는다. */
const tabTypeOf = (real: string): string | undefined => {
  const ext = path.extname(real).slice(1).toLowerCase();
  return ext === "html" || ext === "htm" ? "text/html" : TAB_TYPE_BY_EXT[ext];
};
/**
 * HTML 원본의 머리말(2026-12-30 설계 docs/decisions/2026-12-30-html-direct-open.md) — 스크립트와 외부 자원은 브라우저에 맡긴다.
 * ★`allow-same-origin` 을 **넣지 않는다** — 문서가 고유한 출처로 돌아 대시보드의 저장소·화면·API 답에 닿지 못한다. 이 한 줄이 원본 실행의 유일한 울타리다.
 */
const HTML_HEADERS = {
  "Content-Security-Policy": "sandbox allow-scripts allow-forms allow-modals allow-popups allow-popups-to-escape-sandbox allow-downloads allow-pointer-lock allow-orientation-lock allow-presentation allow-top-navigation-by-user-activation",
  "Referrer-Policy": "no-referrer",
};
const HTML_HEAD_BYTES = 64 * 1024;
/**
 * 문자 집합을 선언했나 — `<meta charset>`·`<meta http-equiv="Content-Type" content="…charset=…">`·XML 선언.
 *  주석과 `<meta>` 를 앞에서부터 차례로 읽어, 주석 속이나 다른 속성의 값에 있는 «charset=» 은 선언으로 보지 않는다.
 */
const declaresCharset = (head: string): boolean => {
  if (/^\s*(?:\xef\xbb\xbf)?<\?xml\b[^>]{0,1024}\bencoding\s*=/i.test(head)) return true;
  for (const [tag] of head.matchAll(/<!--[\s\S]*?(?:-->|$)|<meta\b(?:"[^"]*"|'[^']*'|[^"'>])*/gi)) {
    if (tag.startsWith("<!--")) continue;
    const attrs = new Map([...tag.matchAll(/(?<![\w-])([a-z-]+)\s*=\s*("[^"]*"|'[^']*'|[^\s"']+)/gi)].map((m) => [m[1]!.toLowerCase(), m[2]!]));
    if (attrs.has("charset") || (/content-type/i.test(attrs.get("http-equiv") ?? "") && /\bcharset\s*=/i.test(attrs.get("content") ?? ""))) return true;
  }
  return false;
};
/**
 * HTML 의 `Content-Type` — 문자 집합을 적지 않은 UTF-8 에만 적어 준다. 안 적으면 한국어 브라우저가 EUC-KR 로 읽어 한글이 깨지고(실측),
 *  선언이 있는데 적으면 머리말이 이겨 EUC-KR 파일이 깨진다. 앞부분만 보며, 그 끝에서 잘린 글자는 틀린 것으로 치지 않는다.
 */
const htmlTypeOf = async (fh: import("node:fs/promises").FileHandle): Promise<string> => {
  const buf = Buffer.alloc(HTML_HEAD_BYTES);
  const { bytesRead } = await fh.read(buf, 0, buf.length, 0);
  const head = buf.subarray(0, bytesRead);
  if (declaresCharset(head.toString("latin1"))) return "text/html";
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(head, { stream: true });
    return "text/html; charset=utf-8";
  } catch {
    return "text/html";
  }
};

/**
 * `GET /file-open?path=|rel=` — HTML·PDF·이미지·영상·음악의 원본을 **브라우저 새 탭에서 바로** 보여 준다(2026-12-24 설계 §14, HTML 은 2026-12-30). `name=` 은 저장할 때의 이름(첨부 사본은 저장 이름이 해시라).
 *  대상 규칙과 연 뒤 재판정은 `/file-view` 와 같다. 형식은 허용 목록(`tabTypeOf`)만 — 실제 파일의 확장자로 정하고 브라우저가 추측하지 못하게 한다.
 *  거절은 이유를 **글로** 답한다 — 이미 열린 탭에 그대로 보인다.
 */
export const handleFileOpen = async (ctx: RouteCtx): Promise<void> => {
  const { req, res, url } = ctx;
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("X-Content-Type-Options", "nosniff");
  // 주소에 토큰을 실어 브리지를 바로 부른 요청 — HTML 의 스크립트가 자기 주소에서 그 토큰을 읽을 수 있다. 대시보드는 머리말로만 싣는다.
  const tokenInUrl = url.searchParams.has("token");
  const opened = await openFileTarget(() => {
    const found = resolveFileTarget(url.searchParams);
    if ("status" in found) return found;
    const type = tabTypeOf(found.real);
    return type === undefined || (type === "text/html" && tokenInUrl) ? { status: 415, error: translate("srv.fileOpen.type") } : found;
  });
  if ("status" in opened) {
    res.writeHead(opened.status, { "Content-Type": "text/plain; charset=utf-8" });
    res.end(opened.error);
    return;
  }
  const { fh, real, size } = opened;
  const range = parseRange(req.headers.range, size);
  if (range === "outside") {
    await fh.close().catch(() => {});
    res.writeHead(416, { "Content-Range": `bytes */${size}` });
    res.end();
    return;
  }
  const type = tabTypeOf(real) as string;
  const html = type === "text/html";
  const [start, end] = range ?? [0, size];
  const stored = nodePath.basename(real);
  await sendOpenedFile(res, fh, range === null ? 200 : 206, {
    "Content-Type": html ? await htmlTypeOf(fh).catch(() => type) : type,
    // ★HTML 밖에는 `sandbox` 를 걸지 않는다 — 문서 출처가 null 이 되어 브라우저 재생기가 자기 주소의 영상·음악을 다시 못 받고(실측 2026-12-24) PDF 뷰어도 안 뜬다.
    //  스크립트가 돌 수 있는 형식은 허용 목록(`TAB_TYPE_BY_EXT`)에 없고, `nosniff`·`default-src 'none'` 이 그 밖을 막는다.
    "Content-Security-Policy": "default-src 'none'; img-src 'self' data:; media-src 'self'; style-src 'unsafe-inline'",
    ...(html ? HTML_HEADERS : {}),
    "Content-Disposition": contentDispositionFor("inline", url.searchParams.get("name") ?? stored, stored),
    "Accept-Ranges": "bytes",
    ...(range === null ? {} : { "Content-Range": `bytes ${start}-${end - 1}/${size}` }),
  }, start, end);
};

/**
 * 기본 앱으로 여는 것이 곧 **실행**이 되는 확장자 — 실행 권한이 없어도 돈다(설치·바로 가기·스크립트). 글로 보려면 새 탭이 있다.
 *  이름을 다 알 수는 없으므로 «누르기» 는 여기 기대지 않는다 — 화면이 문서 형식만 기본 앱으로 보낸다(`file-kinds.js FILE_DOC_EXTS`). 이 목록은 메뉴에서 직접 고른 «열기» 의 거절이다.
 */
const RUNS_WHEN_OPENED = new Set([
  "app", "command", "tool", "terminal", "pkg", "mpkg", "action", "workflow", "scptd", "webloc", "inetloc", "fileloc", "desktop", "appimage", "jar", "jnlp", "py", "pyw", "pyz",
  "exe", "com", "bat", "cmd", "msi", "msix", "appx", "scr", "pif", "cpl", "hta", "lnk", "url", "ps1", "psm1", "reg", "msc", "vbs", "vbe", "wsf", "wsh", "jse",
]);
/** Windows 에서만 더 거절하는 것(2026-12-25) — 스크립트(`.js` 는 Windows Script Host, 나머지는 그 언어를 깔면 연결된다) · 설치·패치 · 바로 가기·설정 · 디스크 이미지 · Office 추가 기능.
 *  `key` 는 옛 Windows 가 레지스트리 파일로 연결했다(지금 버전은 미확인) — Windows 엔 Keynote 앱이 없어 막아도 잃는 것이 없다. */
const RUNS_ON_WINDOWS = new Set([
  "js", "ws", "wsc", "sct", "sh", "bash", "rb", "rbw", "pl", "tcl", "ahk", "au3", "pyc", "pyo", "pyzw", "psc1", "chm", "hlp", "xbap", "gadget",
  "msp", "msu", "msixbundle", "appxbundle", "appinstaller", "application", "vsto", "vsix", "ppkg", "wsl", "wsb", "diagcab", "diagcfg", "diagpkg",
  "appref-ms", "settingcontent-ms", "appcontent-ms", "library-ms", "searchconnector-ms", "search-ms", "scf", "shb", "shs", "website", "rdp", "theme", "themepack", "deskthemepack", "key",
  "iso", "img", "vhd", "vhdx", "xll", "wll",
]);
/**
 * 열면 실행되나 — 실행 권한이 있는 파일이거나 위 확장자(`.app` 번들은 폴더다). `real` 은 링크를 푼 진짜 이름이어야 한다.
 *  Windows: 폴더는 실행되지 않는다(`example.com` 폴더). 이름 끝의 점·공백은 무시되므로 떼고 보고, `:`(대체 스트림)이 든 이름은 무엇이 열릴지 몰라 거절한다.
 */
const runsWhenOpened = (real: string, st: import("node:fs").Stats): boolean => {
  if (st.isFile() && (st.mode & 0o111) !== 0) return true;
  const windows = process.platform === "win32";
  if (windows && st.isDirectory()) return false;
  const base = nodePath.basename(real);
  if (windows && base.includes(":")) return true;
  // Windows 는 마지막 점 뒤가 언제나 확장자다 — 이름이 확장자뿐인 `.bat` 도 배치 파일이다(`extname` 은 빈 글자를 준다).
  const ext = (windows ? (/\.([^.]*)$/.exec(base.replace(/[. ]+$/, ""))?.[1] ?? "") : nodePath.extname(base).slice(1)).toLowerCase();
  return RUNS_WHEN_OPENED.has(ext) || (windows && RUNS_ON_WINDOWS.has(ext));
};

/**
 * `POST /file-launch {path, reveal?}` — 파일을 이 컴퓨터의 기본 앱으로 열거나(`reveal: true` 면) Finder·탐색기에서 보여 준다(2026-12-24 설계 §14).
 *  누가 보고 있는 컴퓨터인지는 대시보드가 판정한다. 여기는 **무엇을** 여는지만 본다:
 *  - 보여 주기 = `/file-view` 와 같은 대상 규칙(비밀·일반 파일). 파일을 실행하지 않으므로 **자리를 가리지 않는다**(§14 표에 위치 제한 없음).
 *  - 열기 = 앱이 파일을 받아 돈다. 그래서 자리(`resolveInOpenRoots` — 등록 프로젝트·작업 폴더)와 실행 여부(`runsWhenOpened`)를 더 본다.
 *  - 폴더 = 어느 쪽으로 왔든 그 안을 파일 관리자로 연다(2026-12-29). 앱에 넘기지 않으므로 «보여 주기» 처럼 자리를 가리지 않는다. 답의 `folder` 가 한 일이다.
 *  명령이 실패하면(열 앱 없음 등) 이유를 답한다 — 화면이 다운로드로 이어 준다.
 */
export const handleFileLaunch = async (ctx: RouteCtx): Promise<void> => {
  const { req, res } = ctx;
  let body: Record<string, unknown>;
  try {
    body = await readJsonBody(req);
  } catch (e) {
    writeJson(res, bodyErrorStatus(e), { error: `invalid body: ${e instanceof Error ? e.message : String(e)}` });
    return;
  }
  const reveal = body.reveal === true;
  const found = resolveTarget(new URLSearchParams({ path: typeof body.path === "string" ? body.path : "" }));
  if ("status" in found) {
    writeJson(res, found.status, { error: found.error });
    return;
  }
  if (found.st.isDirectory()) {
    try {
      writeJson(res, 200, { ok: true, folder: await openFolder(found.real) });
    } catch (e) {
      console.warn(`http-bridge: file-launch 실패(folder) — ${e instanceof Error ? e.message : String(e)}`);
      writeJson(res, 502, { error: translate(e instanceof NoDisplayError ? "srv.fileLaunch.noDisplay" : "srv.fileLaunch.folderFailed"), folder: true });
    }
    return;
  }
  if (!found.st.isFile()) {
    writeJson(res, 403, { error: translate("srv.fileView.notFile") });
    return;
  }
  if (!reveal) {
    const inside = resolveInOpenRoots(found.real);
    if ("status" in inside) {
      writeJson(res, inside.status, { error: inside.error });
      return;
    }
    if (runsWhenOpened(found.real, found.st)) {
      writeJson(res, 403, { error: translate("srv.fileLaunch.executable") });
      return;
    }
  }
  try {
    await launchFile(found.real, reveal ? "reveal" : "open");
  } catch (e) {
    console.warn(`http-bridge: file-launch 실패(${reveal ? "reveal" : "open"}) — ${e instanceof Error ? e.message : String(e)}`);
    writeJson(res, 502, { error: translate(e instanceof NoDisplayError ? "srv.fileLaunch.noDisplay" : reveal ? "srv.fileLaunch.revealFailed" : "srv.fileLaunch.noApp") });
    return;
  }
  writeJson(res, 200, { ok: true });
};

/**
 * `POST /file-browser {path}` — HTML 원본을 이 컴퓨터의 **기본 웹 브라우저**로 한 번 넘긴다(2026-12-30 설계 §9). 답은 `{result}` 하나다:
 *  `opened` · `no`(여는 명령을 시작하지 않았다 — 화면이 새 탭으로 연다) · `unknown`(시작했는데 결과를 모른다 — 화면이 또 열지 않는다).
 *  이 컴퓨터의 브라우저에서 누른 것인지는 대시보드가 판정한다. 여기는 «열기» 와 같은 조건(자리·비밀·실행 여부)과 실제 형식을 본다.
 */
export const handleFileBrowser = async (ctx: RouteCtx): Promise<void> => {
  const { req, res } = ctx;
  let target = "";
  try {
    const body = await readJsonBody(req);
    if (typeof body.path === "string") target = body.path;
  } catch {
    /* 못 읽은 요청 — 아래에서 대상이 없어 `no` 다 */
  }
  const app = process.platform === "darwin" ? await defaultBrowserApp() : null;
  // 파일은 앱을 알아낸 **뒤에** 본다 — 판정과 여는 명령 사이를 비우지 않는다.
  const found = resolveFileTarget(new URLSearchParams({ path: target }));
  const allowed = app !== null && !("status" in found) && tabTypeOf(found.real) === "text/html" && !("status" in resolveInOpenRoots(found.real)) && !runsWhenOpened(found.real, found.st);
  const result = allowed ? await openInBrowser(found.real, app) : "no";
  if (result === "unknown") console.warn("http-bridge: file-browser — 여는 명령이 실패했거나 시한을 넘겼다. 열렸는지 모른다");
  writeJson(res, 200, { result });
};

export const handleOpenPath = async (ctx: RouteCtx): Promise<void> => {
  const { req, res } = ctx;
  let obody: Record<string, unknown>;
  try {
    obody = await readJsonBody(req);
  } catch (e) {
    const m = e instanceof Error ? e.message : String(e);
    writeJson(res, bodyErrorStatus(e), { error: `invalid body: ${m}` });
    return;
  }
  const pathIn =
    typeof obody.path === "string" ? obody.path.trim() : "";
  if (pathIn === "") {
    writeJson(res, 400, { error: "path required" });
    return;
  }
  // ★파일 열기 확장 (2026-08-02) — 종전엔 **정확일치(등록 프로젝트 폴더)** 만 허용했다.
  //  편집 카드의 파일도 열려면 "등록 프로젝트 **루트 하위**" 로 넓혀야 한다. 넓히는
  //  만큼 두 가지를 닫는다:
  //   ①**심링크 탈출** — resolve 만으론 `<proj>/link → /etc` 를 못 막는다. realpath 로
  //     실제 대상까지 풀고 **다시** 루트 하위인지 본다(존재하지 않으면 애초에 못 연다).
  //   ②**실행** — macOS `open` 은 `.app`·실행권한 파일을 **실행**한다. 우리는 소스를
  //     *보려는* 것이지 실행하려는 게 아니므로 실행권한이 있으면 거부한다. 디렉터리는
  //     종전대로 허용(폴더 열기가 원래 용도).
  const found = resolveInOpenRoots(pathIn);
  if ("status" in found) {
    writeJson(res, found.status, { error: found.error });
    return;
  }
  const { real, name, st, inProject } = found;
  // ★작업 폴더(프로젝트 밖)는 파일 메뉴의 «열기» 와 같은 거절을 받는다 — 비밀 파일, 열면 실행되는 것(`.app` 번들 폴더 포함).
  //  프로젝트 안은 macOS·Linux 에서 종전 그대로다(소스 `.py`·`.env` 를 편집기로 여는 길).
  //  ★Windows 는 프로젝트 안도 실행 확장자를 거절한다(2026-12-25) — 실행 권한 비트가 없어 아래 `0o111` 이 `.bat`·`.exe`·`.lnk` 를 못 거르고 그대로 실행됐다.
  if (!inProject && (isSecretPath(pathIn) || isSecretPath(name))) {
    writeJson(res, 403, { error: translate("srv.fileView.secret") });
    return;
  }
  if ((!inProject || process.platform === "win32") && runsWhenOpened(name, st)) {
    writeJson(res, 403, { error: translate("srv.fileLaunch.executable") });
    return;
  }
  if (st.isFile() && (st.mode & 0o111) !== 0) {
    writeJson(res, 403, {
      error: translate("srv.openPath.executable"),
    });
    return;
  }
  if (!st.isFile() && !st.isDirectory()) {
    writeJson(res, 403, { error: translate("srv.openPath.notRegular") });
    return;
  }
  const match = { path: real };
  // OS 기본 앱으로 연다(판정은 코어 한 곳 — 온보딩의 브라우저 열기와 같다). 폴더 열기는 fire-and-forget(즉시 200).
  // Windows explorer 는 성공해도 exit 1 을 내는 알려진 quirk → win32 는 에러를 무시한다.
  const opener = systemOpener(process.platform);
  const { args, windowsVerbatimArguments } = openTarget(match.path, process.platform);
  execFile(opener, args, { windowsVerbatimArguments }, (err) => {
    if (err !== null && process.platform !== "win32") {
      console.warn(
        `http-bridge: open-path 실패(${opener} ${match.path}) — ${err.message}`,
      );
    }
  });
  writeJson(res, 200, { ok: true, path: match.path });
  return;
};
