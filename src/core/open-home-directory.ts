import { execFile } from "node:child_process";
import { stat } from "node:fs/promises";
import path from "node:path";
import { getPaths } from "./paths.js";
import { systemOpener } from "./onboard-ready.js";

/** Fixed server home only; no browser-supplied path or shell. Success is a request, not a visible window. */
export const openHomeDirectory = async (
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  run: typeof execFile = execFile,
): Promise<void> => openDirectory(getPaths().home, platform, env, run);

/** Raised before any opener runs when the host has no desktop to show a window on. */
export class NoDisplayError extends Error {
  constructor() {
    super("No desktop display available");
  }
}

const requireDisplay = (platform: NodeJS.Platform, env: NodeJS.ProcessEnv): void => {
  if (platform !== "darwin" && platform !== "win32" && !env.DISPLAY && !env.WAYLAND_DISPLAY) throw new NoDisplayError();
};

/**
 * 파일·폴더 하나를 `systemOpener` 로 여는 인자. Windows 의 explorer 는 쉼표를 인자 구분으로 읽는데 Node 는 공백이 있을 때만 따옴표를 붙인다
 *  — 직접 감싸고 Node 의 따옴표 처리를 끈다(Windows 경로엔 `"` 가 들어갈 수 없다). `C:\` 처럼 `\` 로 끝나면 따옴표를 먹으므로 Node 에 그대로 맡긴다.
 */
export const openTarget = (target: string, platform: NodeJS.Platform): { args: string[]; windowsVerbatimArguments: boolean } => {
  const quoted = platform === "win32" && !target.endsWith("\\");
  return { args: [quoted ? `"${target}"` : target], windowsVerbatimArguments: quoted };
};

/**
 * Opens a server-chosen directory in the OS file browser on the daemon machine (2026-11-03: also the project menu's folder action).
 * Callers pass only paths they resolved themselves (fixed home, a linked project's registered path) — never text from a message.
 */
export const openDirectory = async (
  dir: string,
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  run: typeof execFile = execFile,
): Promise<void> => {
  if (!(await stat(dir)).isDirectory()) throw new Error("Not a directory");
  requireDisplay(platform, env);
  const target = openTarget(dir, platform);
  const args = platform === "darwin" ? ["-a", "Finder", dir] : target.args;
  await new Promise<void>((resolve, reject) => {
    const child = run(systemOpener(platform), args, { timeout: 5000, windowsHide: true, windowsVerbatimArguments: target.windowsVerbatimArguments }, (err) => {
      // Explorer may exit nonzero after forwarding to an existing instance. Only claim process start on Windows.
      if (platform !== "win32") err ? reject(err) : resolve();
    });
    child.once("error", reject);
    if (platform === "win32") child.once("spawn", () => resolve());
  });
};

/** 여는 명령을 기다리는 시간 — `open` 은 곧 끝나고, `xdg-open` 은 앱이 도는 동안 안 끝날 수 있다(그러면 열린 것으로 본다. 죽이지 않는다). */
const LAUNCH_SETTLE_MS = 3000;
const PACKAGE_CHECK_MS = 5000;

/**
 * 파일을 이 컴퓨터의 **기본 앱**으로 열거나(`open`) 파일 관리자에서 **보여 준다**(`reveal`) (2026-12-24, 파일 메뉴 설계 §14).
 *  부른 쪽이 판정한 진짜 경로만 받는다. 열 앱이 없는 등 명령이 실패하면 던진다 — 화면이 이유와 다음 길을 보여 줄 수 있게.
 *  Linux 의 파일 관리자는 «선택한 채 보기» 가 공통으로 없어 그 폴더를 연다.
 *  `folder` 는 폴더 안을 파일 관리자로 연다 — 앱 번들인지 가리지 않으므로 `openFolder` 를 거쳐서만 쓴다.
 */
export const launchFile = async (
  file: string,
  how: "open" | "reveal" | "folder",
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  run: typeof execFile = execFile,
): Promise<void> => {
  requireDisplay(platform, env);
  const target = openTarget(file, platform);
  const args =
    how === "open" ? target.args : how === "folder" ? (platform === "darwin" ? ["-a", "Finder", file] : target.args) : platform === "darwin" ? ["-R", file] : platform === "win32" ? [`/select,"${file}"`] : [path.dirname(file)];
  await new Promise<void>((resolve, reject) => {
    const settle = setTimeout(resolve, LAUNCH_SETTLE_MS);
    // `/select,"…"` 는 explorer 가 직접 읽는 모양이라 Node 의 따옴표 처리를 끈다. 셸은 거치지 않는다.
    const child = run(systemOpener(platform), args, { windowsVerbatimArguments: how === "reveal" ? platform === "win32" : target.windowsVerbatimArguments }, (err) => {
      if (platform === "win32") return; // explorer 는 성공해도 1 로 끝난다 — 시작했는지만 본다
      clearTimeout(settle);
      err ? reject(err) : resolve();
    });
    child.once("error", (e) => { clearTimeout(settle); reject(e); });
    if (platform === "win32") child.once("spawn", () => { clearTimeout(settle); resolve(); });
  });
};

/**
 * macOS 가 «한 덩어리» 로 다루는 폴더(앱 번들·`.prefPane`·`.workflow` …)인가 — Finder 로 열면 안이 보이는 대신 **실행·설치**될 수 있다.
 *  이름 목록이 아니라 macOS 에 묻는다: 깔린 앱마다 확장자를 더 등록하고, 이름 없이 번들 표시만 붙은 폴더도 있다. 확실히 «아니다» 일 때만 false.
 */
const isMacPackage = (dir: string, run: typeof execFile): Promise<boolean> =>
  new Promise((resolve) => {
    const script = 'function run(a) { ObjC.import("AppKit"); return $.NSWorkspace.sharedWorkspace.isFilePackageAtPath(a[0]); }';
    const child = run("osascript", ["-l", "JavaScript", "-e", script, dir], { timeout: PACKAGE_CHECK_MS }, (err, stdout) => {
      resolve(err !== null || String(stdout).trim() !== "false");
    });
    child.once("error", () => resolve(true));
  });

/**
 * 폴더 **안**을 Finder·탐색기로 연다(2026-12-29 설계 docs/decisions/2026-12-29-folder-link-open.md). 부른 쪽이 판정한 진짜 경로만 받는다.
 *  macOS 의 앱 번들 등은 열지 않고 들어 있는 폴더에서 선택만 한다 — 실제로 한 일을 돌려준다.
 */
export const openFolder = async (
  dir: string,
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  run: typeof execFile = execFile,
): Promise<"opened" | "selected"> => {
  const select = platform === "darwin" && (await isMacPackage(dir, run));
  await launchFile(dir, select ? "reveal" : "folder", platform, env, run);
  return select ? "selected" : "opened";
};

/** macOS 의 기본 웹 브라우저(`https` 주소를 여는 앱)의 경로 — 못 알아내면 null. HTML **파일**에 연결된 앱(편집기일 수 있다)이 아니다. */
export const defaultBrowserApp = (run: typeof execFile = execFile): Promise<string | null> =>
  new Promise((resolve) => {
    const script = 'function run() { ObjC.import("AppKit"); return $.NSWorkspace.sharedWorkspace.URLForApplicationToOpenURL($.NSURL.URLWithString("https://example.com")).path.js; }';
    run("osascript", ["-l", "JavaScript", "-e", script], { timeout: 2000 }, (err, stdout) => {
      const app = String(stdout ?? "").trim();
      resolve(err === null && /^\/.+\.app$/.test(app) ? app : null);
    });
  });

/**
 * 파일을 그 브라우저로 **한 번** 넘긴다. `no` = 명령을 시작하지 못했다 · `unknown` = 시작했는데 결과를 모른다(실패로 끝남·시한).
 *  ★`launchFile` 과 달리 시한을 «열렸다» 로 치지 않는다 — 부른 쪽이 새 탭을 또 열지 정하는 답이다.
 */
export const openInBrowser = (file: string, app: string, run: typeof execFile = execFile): Promise<"opened" | "no" | "unknown"> =>
  new Promise((resolve) => {
    const child = run("open", ["-a", app, file], { timeout: 5000 }, (err) => {
      resolve(err === null ? "opened" : child.pid === undefined ? "no" : "unknown");
    });
  });
